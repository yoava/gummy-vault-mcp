import { open, readlink, type FileHandle } from "node:fs/promises";
import type { OpenedFile, Resolver, RuleType } from "../contracts.js";
import {
  closeQuietly,
  errorCode,
  heldEntries,
  openFolder,
  openRoot,
  procPath,
  readBounded,
  segmentsOf,
} from "./fd.js";
import { fileFlags } from "../fs/flags.js";
import { hostRootType, type RootType } from "../fs/root-type.js";
import { MAX_DEPTH } from "../view/path.js";

export { segmentsOf, validSegment } from "./fd.js";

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

export function failureOf(error: unknown): OpenFailure {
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

  /**
   * Pins `root` (realpath'd); throws on any platform but Linux, naming an
   * open flag the platform lacks, or when `rootType` refuses the held root.
   */
  static async create(root: string, hooks: ResolverHooks = {}, rootType: RootType = hostRootType): Promise<LinuxResolver> {
    if (process.platform !== "linux") throw new Error("unsupported platform");
    // Checked here, so a missing flag stops the start by name instead of turning every read into "unparseable".
    fileFlags();
    const { real, handle } = await openRoot(root, rootType);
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
    // Deeper than any path a caller may name or the walk serves (TASK-026).
    if (segments === undefined || segments.length > MAX_DEPTH || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      return { ok: false, reason: "outside-root" };
    }
    const flags = fileFlags();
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
      handle = await open(procPath(parent, segments[segments.length - 1]), flags);
      return await readChecked(handle, `${this.root}/${rel}`, rel, maxBytes);
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    } finally {
      if (parent !== this.rootHandle) await closeQuietly(parent);
      await closeQuietly(handle);
    }
  }

  async *walk(includeDot: (rel: string) => boolean): AsyncIterable<string> {
    for await (const entry of this.entries(includeDot)) {
      if (entry.kind === "file") yield entry.rel;
    }
  }

  /** Every entry beneath the root in path order; never follows a symlink. */
  async *entries(includeDot: (rel: string) => boolean): AsyncIterable<WalkEntry> {
    for await (const entry of heldEntries(this.rootHandle, "", includeDot)) {
      if (entry.kind !== "folder") yield { rel: entry.rel, kind: entry.kind };
    }
  }
}

/** Reads of a file that changed in place while being read, before it is refused (ADR-003 cache: facts are keyed by stat). */
const READ_ATTEMPTS = 2;

/**
 * Reads an opened entry when it is a regular file with one link, at most
 * `maxBytes`, whose kernel path is `path`; otherwise the denial reason. The
 * stat comes from the same descriptor the bytes are read through, taken
 * before and after the read: a file whose device, inode, size, mtime or
 * ctime changed meanwhile, or that reads past its stat's size, is read once
 * more, then refused as "unparseable", so the bytes returned are the bytes
 * the stat describes.
 */
export async function readChecked(
  handle: FileHandle,
  path: string,
  rel: string,
  maxBytes: number,
): Promise<OpenStatus> {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
    const stat = await handle.stat({ bigint: true });
    if (stat.isDirectory()) return { ok: false, reason: "missing" };
    if (!stat.isFile() || stat.nlink !== 1n) return { ok: false, reason: "special" };
    if (stat.size > BigInt(maxBytes)) return { ok: false, reason: "too-large" };
    if ((await readlink(procPath(handle))) !== path) return { ok: false, reason: "outside-root" };
    const read = await readBounded(handle, Number(stat.size), maxBytes);
    if (read === undefined) return { ok: false, reason: "too-large" };
    // Bytes past the stat's size: the file grew, or its size is not what it reads.
    if (read.more) continue;
    const { bytes } = read;
    const { dev, ino, size, mtimeNs, ctimeNs } = stat;
    const after = await handle.stat({ bigint: true });
    if (after.dev === dev && after.ino === ino && after.size === size && after.mtimeNs === mtimeNs && after.ctimeNs === ctimeNs) {
      return { ok: true, file: { rel, bytes, stat: { dev, ino, size, mtimeNs, ctimeNs } } };
    }
  }
  return { ok: false, reason: "unparseable" };
}
