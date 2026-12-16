import { constants } from "node:fs";
import { lstat, open, opendir, readlink, realpath, type FileHandle } from "node:fs/promises";
import type { OpenedFile, Resolver, RuleType } from "../contracts.js";

/** Why an open did not yield a file; "missing" covers absent paths and non-files. */
export type OpenFailure = Extract<RuleType, "outside-root" | "special" | "too-large" | "unparseable"> | "missing";

export type OpenStatus =
  | { readonly ok: true; readonly file: OpenedFile }
  | { readonly ok: false; readonly reason: OpenFailure };

/** A walked entry: a regular file, or anything else that can never be served. */
export interface WalkEntry {
  readonly rel: string;
  readonly kind: "file" | "special";
}

/** Test-only interleaving point, called after each intermediate folder is opened. */
export interface ResolverHooks {
  afterSegment?: (rel: string, depth: number) => Promise<void>;
}

/** Resolver with the denial reason the dry run and audit need. */
export interface StatusResolver extends Resolver {
  openStatus(rel: string, maxBytes: number): Promise<OpenStatus>;
  entries(includeDot: (rel: string) => boolean): AsyncIterable<WalkEntry>;
}

const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK, O_NOCTTY } = constants;
const DIR_FLAGS = O_RDONLY | O_NOFOLLOW | O_DIRECTORY;
const FILE_FLAGS = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY;

/** True for a name the resolver can serve: NFC, no NUL, slash, backslash or replacement character, not "." or "..". */
export function validSegment(segment: string): boolean {
  return (
    segment !== "" &&
    segment !== "." &&
    segment !== ".." &&
    !/[\0/\\�]/u.test(segment) &&
    segment === segment.normalize("NFC")
  );
}

/** Splits a root-relative path into valid segments, or undefined when it is not one. */
export function segmentsOf(rel: string): string[] | undefined {
  if (typeof rel !== "string" || rel === "") return undefined;
  const segments = rel.split("/");
  return segments.every(validSegment) ? segments : undefined;
}

function procPath(handle: FileHandle, name?: string): string {
  return name === undefined ? `/proc/self/fd/${String(handle.fd)}` : `/proc/self/fd/${String(handle.fd)}/${name}`;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function failureOf(error: unknown): OpenFailure {
  switch (errorCode(error)) {
    case "ENOENT":
    case "ENOTDIR":
      return "missing";
    case "ELOOP":
    case "ENXIO":
      return "special";
    default:
      return "unparseable";
  }
}

async function closeQuietly(handle: FileHandle | undefined): Promise<void> {
  if (handle === undefined) return;
  try {
    await handle.close();
  } catch {
    // The fd is released either way; nothing was read through it.
  }
}

/**
 * Linux resolver (R1-R4): walks each component from a pinned root fd through
 * /proc/self/fd with O_NOFOLLOW, so no symlink in any component is followed,
 * then checks the opened fd's type, link count, size and kernel path.
 */
export class LinuxResolver implements StatusResolver {
  private constructor(
    private readonly root: string,
    private readonly rootHandle: FileHandle,
    private readonly hooks: ResolverHooks,
  ) {}

  /** Pins `root` (realpath'd); throws on any platform but Linux. */
  static async create(root: string, hooks: ResolverHooks = {}): Promise<LinuxResolver> {
    if (process.platform !== "linux") throw new Error("unsupported platform");
    const real = await realpath(root);
    const handle = await open(real, DIR_FLAGS);
    try {
      if ((await readlink(procPath(handle))) !== real) throw new Error("root moved while opening");
    } catch (error) {
      await closeQuietly(handle);
      throw error;
    }
    return new LinuxResolver(real, handle, hooks);
  }

  async close(): Promise<void> {
    await this.rootHandle.close();
  }

  async open(rel: string, maxBytes: number): Promise<OpenedFile | undefined> {
    const status = await this.openStatus(rel, maxBytes);
    return status.ok ? status.file : undefined;
  }

  async openStatus(rel: string, maxBytes: number): Promise<OpenStatus> {
    const segments = segmentsOf(rel);
    if (segments === undefined || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      return { ok: false, reason: "outside-root" };
    }
    let parent: FileHandle | undefined;
    let handle: FileHandle | undefined;
    try {
      parent = this.rootHandle;
      for (let depth = 0; depth < segments.length - 1; depth += 1) {
        const next = await openFolder(parent, segments[depth] ?? "");
        if (parent !== this.rootHandle) await closeQuietly(parent);
        parent = next;
        await this.hooks.afterSegment?.(rel, depth);
      }
      handle = await open(procPath(parent, segments[segments.length - 1]), FILE_FLAGS);
      return await this.check(handle, rel, maxBytes);
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    } finally {
      if (parent !== this.rootHandle) await closeQuietly(parent);
      await closeQuietly(handle);
    }
  }

  private async check(handle: FileHandle, rel: string, maxBytes: number): Promise<OpenStatus> {
    const stat = await handle.stat();
    if (stat.isDirectory()) return { ok: false, reason: "missing" };
    if (!stat.isFile() || stat.nlink !== 1) return { ok: false, reason: "special" };
    if (stat.size > maxBytes) return { ok: false, reason: "too-large" };
    if ((await readlink(procPath(handle))) !== `${this.root}/${rel}`) {
      return { ok: false, reason: "outside-root" };
    }
    const bytes = await readBounded(handle, stat.size, maxBytes);
    if (bytes === undefined) return { ok: false, reason: "too-large" };
    return { ok: true, file: { rel, bytes } };
  }

  async *walk(includeDot: (rel: string) => boolean): AsyncIterable<string> {
    for await (const entry of this.entries(includeDot)) {
      if (entry.kind === "file") yield entry.rel;
    }
  }

  /** Every entry beneath the root in path order; never follows a symlink. */
  async *entries(includeDot: (rel: string) => boolean): AsyncIterable<WalkEntry> {
    yield* this.visit(this.rootHandle, "", includeDot);
  }

  private async *visit(
    dir: FileHandle,
    prefix: string,
    includeDot: (rel: string) => boolean,
  ): AsyncIterable<WalkEntry> {
    const children: { name: string; key: string; kind: "dir" | "file" | "special" }[] = [];
    const listing = await opendir(procPath(dir));
    for await (const dirent of listing) {
      const kind = dirent.isDirectory() ? "dir" : dirent.isFile() ? "file" : "special";
      children.push({ name: dirent.name, key: kind === "dir" ? `${dirent.name}/` : dirent.name, kind });
    }
    children.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const child of children) {
      const rel = prefix === "" ? child.name : `${prefix}/${child.name}`;
      if (child.name.startsWith(".") && !includeDot(rel)) continue;
      if (!validSegment(child.name) || child.kind === "special") {
        yield { rel, kind: "special" };
        continue;
      }
      if (child.kind === "file") {
        yield { rel, kind: "file" };
        continue;
      }
      let sub: FileHandle | undefined;
      try {
        sub = await openFolder(dir, child.name);
      } catch (error) {
        if (failureOf(error) !== "missing") yield { rel, kind: "special" };
        continue;
      }
      try {
        yield* this.visit(sub, rel, includeDot);
      } finally {
        await closeQuietly(sub);
      }
    }
  }
}

/**
 * Opens a child folder without following a symlink. O_DIRECTORY reports a
 * symlink as ENOTDIR, so lstat (read-only, never used for access) tells a
 * symlink, which is "special", from a file, which makes the path missing.
 */
async function openFolder(parent: FileHandle, name: string): Promise<FileHandle> {
  try {
    return await open(procPath(parent, name), DIR_FLAGS);
  } catch (error) {
    if (errorCode(error) === "ENOTDIR" && (await lstat(procPath(parent, name))).isSymbolicLink()) {
      throw Object.assign(new Error("symlink in path"), { code: "ELOOP" });
    }
    throw error;
  }
}

/** Reads at most `maxBytes` from the fd; undefined when the file holds more (it grew after fstat). */
async function readBounded(
  handle: FileHandle,
  size: number,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  const buffer = new Uint8Array(Math.min(size, maxBytes) + 1);
  let length = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
    if (length > maxBytes) return undefined;
    if (length === buffer.length) return undefined;
  }
  return buffer.subarray(0, length);
}
