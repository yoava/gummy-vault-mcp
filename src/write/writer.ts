import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import {
  closeQuietly,
  DIR_FLAGS,
  errorCode,
  FILE_FLAGS,
  heldEntries,
  mountId,
  openFolder,
  openRoot,
  procPath,
  segmentsOf,
} from "../resolver/fd.js";
import { readChecked } from "../resolver/resolver.js";
import { revisionOf } from "./revision.js";

/** Why a write did not happen; the vault is unchanged in every case. */
export type WriteFailure = "missing" | "special" | "too-large" | "outside-root" | "exists" | "conflict";

export type Written<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly reason: WriteFailure }
  | { readonly ok: false; readonly reason: "refused"; readonly refusal: string };

/** What a move or delete would touch: the source's kind and, for a folder, every entry beneath it. */
export interface Touched {
  readonly kind: "file" | "folder";
  /** Relative to the source, in path order; folders included. */
  readonly entries: readonly { readonly rel: string; readonly kind: "file" | "folder" }[];
}

/** The writer as the caller view uses it. */
export type Writer = Pick<LinuxWriter, "create" | "update" | "move" | "trash">;

/** Policy decision on what a move or delete touches: undefined allows, a string refuses with that code. */
export type Approve = (touched: Touched) => Promise<string | undefined>;

/** Test-only interleaving and injection points. */
export interface WriterHooks {
  /** Called after a create links the new name, before the temporary name is removed. */
  afterLink?: () => Promise<void>;
  /** Called after an update writes its temporary file, before the revision re-check. */
  beforeRecheck?: () => Promise<void>;
  /** Mount id of an open fd; defaults to /proc/self/fdinfo. */
  mountOf?: (handle: FileHandle) => Promise<string>;
}

export interface WriterOptions {
  readonly hooks?: WriterHooks;
  /** mv candidates, first that supports --update=none-fail wins. */
  readonly mv?: readonly string[];
}

const DEFAULT_MV = ["/usr/bin/mv", "/bin/mv"];
const TEMP_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const run = promisify(execFile);

/** A mount other than the root's at some segment or target. */
class OtherMount extends Error {
  readonly code = "EXDEV";
}

/** A typed write refusal raised inside a held-folder operation. */
class Refusal extends Error {
  constructor(readonly reason: WriteFailure) {
    super(reason);
  }
}

/**
 * Changes the vault through held folder descriptors (ADR-002). Every folder
 * is opened from the pinned root, segment by segment, with O_NOFOLLOW and the
 * root's mount; targets are named as /proc/self/fd/<dirfd>/<name>. Create
 * links a synced temporary file (never overwrites); update re-checks the
 * revision before renaming over the target; move and delete run
 * `mv --update=none-fail -T` on inherited folder descriptors, so the rename
 * never replaces anything. Linux only.
 */
export class LinuxWriter {
  private constructor(
    private readonly root: string,
    private readonly rootHandle: FileHandle,
    private readonly rootMount: string,
    private readonly mv: string,
    private readonly hooks: WriterHooks,
  ) {}

  /** Pins `root` and finds an mv that refuses to replace; throws when none does. */
  static async create(root: string, options: WriterOptions = {}): Promise<LinuxWriter> {
    if (process.platform !== "linux") throw new Error("unsupported platform");
    const mv = await findMv(options.mv ?? DEFAULT_MV);
    const hooks = options.hooks ?? {};
    const { real, handle } = await openRoot(root);
    try {
      const rootMount = await (hooks.mountOf ?? mountId)(handle);
      return new LinuxWriter(real, handle, rootMount, mv, hooks);
    } catch (error) {
      await closeQuietly(handle);
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.rootHandle.close();
  }

  /** Writes a new file; refuses when anything exists at `rel`. Missing parent folders are made. */
  async create(rel: string, bytes: Uint8Array): Promise<Written<{ revision: string }>> {
    return this.#attempt<{ revision: string }>(async () => {
      const { folders, name } = split(rel);
      const parent = await this.#openFolders(this.rootHandle, folders, true);
      try {
        const temp = await writeTemp(parent, bytes);
        try {
          await link(procPath(parent, temp), procPath(parent, name)).catch((error: unknown) => {
            throw errorCode(error) === "EEXIST" ? new Refusal("exists") : error;
          });
          await this.hooks.afterLink?.();
        } finally {
          await unlinkQuietly(procPath(parent, temp));
        }
        await parent.sync();
        return { ok: true, revision: revisionOf(bytes) };
      } finally {
        await closeQuietly(parent);
      }
    });
  }

  /**
   * Replaces a file's bytes with `change(current)` when its revision is
   * `revision`, re-checked immediately before the rename; a string from
   * `change` refuses with that code.
   */
  async update(
    rel: string,
    revision: string,
    maxBytes: number,
    change: (current: Uint8Array) => Uint8Array | string,
  ): Promise<Written<{ revision: string }>> {
    return this.#attempt<{ revision: string }>(async () => {
      const { folders, name } = split(rel);
      const parent = await this.#openFolders(this.rootHandle, folders, false);
      try {
        const current = await this.#readFile(parent, name, rel, maxBytes);
        if (revisionOf(current.bytes) !== revision) throw new Refusal("conflict");
        const next = change(current.bytes);
        if (typeof next === "string") return { ok: false, reason: "refused", refusal: next };
        if (next.length > maxBytes) throw new Refusal("too-large");
        const temp = await writeTemp(parent, next, current.mode);
        let renamed = false;
        try {
          await this.hooks.beforeRecheck?.();
          const again = await this.#readFile(parent, name, rel, maxBytes);
          if (revisionOf(again.bytes) !== revision) throw new Refusal("conflict");
          await rename(procPath(parent, temp), procPath(parent, name));
          renamed = true;
        } finally {
          if (!renamed) await unlinkQuietly(procPath(parent, temp));
        }
        await parent.sync();
        return { ok: true, revision: revisionOf(next) };
      } finally {
        await closeQuietly(parent);
      }
    });
  }

  /** Moves a file or folder to `to`, where nothing may exist; missing target parents are made. */
  async move(from: string, to: string, approve: Approve): Promise<Written<object>> {
    return this.#attempt<object>(async () => {
      const source = split(from);
      const target = split(to);
      const sourceParent = await this.#openFolders(this.rootHandle, source.folders, false);
      try {
        const refusal = await approve(await this.#inspect(sourceParent, source.name));
        if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
        const targetParent = await this.#openFolders(this.rootHandle, target.folders, true);
        try {
          await this.#rename(sourceParent, source.name, targetParent, target.name);
        } finally {
          await closeQuietly(targetParent);
        }
        return { ok: true };
      } finally {
        await closeQuietly(sourceParent);
      }
    });
  }

  /** Moves a file or folder into `.trash/<UTC time>-<random>/<rel>`, a folder made for this call. */
  async trash(rel: string, approve: Approve, now: Date = new Date()): Promise<Written<{ trash: string }>> {
    return this.#attempt<{ trash: string }>(async () => {
      const source = split(rel);
      const sourceParent = await this.#openFolders(this.rootHandle, source.folders, false);
      try {
        const refusal = await approve(await this.#inspect(sourceParent, source.name));
        if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
        const stamp = `${now.toISOString().replace(/[-:]|\.\d+/gu, "")}-${randomBytes(4).toString("hex")}`;
        const trash = await this.#openFolders(this.rootHandle, [".trash"], true);
        let call: FileHandle | undefined;
        try {
          await mkdir(procPath(trash, stamp), 0o777);
          call = await this.#openFolders(trash, [stamp, ...source.folders], true);
          await this.#rename(sourceParent, source.name, call, source.name);
        } finally {
          await closeQuietly(call);
          await closeQuietly(trash);
        }
        return { ok: true, trash: `.trash/${stamp}/${rel}` };
      } finally {
        await closeQuietly(sourceParent);
      }
    });
  }

  /** Runs one operation; a refusal or a refused path becomes a failure, anything else is thrown. */
  async #attempt<T>(operation: () => Promise<Written<T>>): Promise<Written<T>> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof Refusal) return { ok: false, reason: error.reason };
      const reason = failureOf(error);
      if (reason === undefined) throw error;
      return { ok: false, reason };
    }
  }

  async #sameMount(handle: FileHandle): Promise<void> {
    if ((await (this.hooks.mountOf ?? mountId)(handle)) !== this.rootMount) throw new OtherMount("other mount");
  }

  /** Opens `folders` beneath `base` (a fresh fd, the caller closes it), each on the root's mount; `make` creates missing ones. */
  async #openFolders(base: FileHandle, folders: readonly string[], make: boolean): Promise<FileHandle> {
    let current = await open(procPath(base, "."), DIR_FLAGS);
    try {
      await this.#sameMount(current);
      for (const segment of folders) {
        let next: FileHandle;
        try {
          next = await openFolder(current, segment);
        } catch (error) {
          if (!make || errorCode(error) !== "ENOENT") throw error;
          await mkdir(procPath(current, segment), 0o777).catch((made: unknown) => {
            if (errorCode(made) !== "EEXIST") throw made;
          });
          next = await openFolder(current, segment);
        }
        await closeQuietly(current);
        current = next;
        await this.#sameMount(current);
      }
      return current;
    } catch (error) {
      await closeQuietly(current);
      throw error;
    }
  }

  /** Reads a regular single-link file on the root's mount through its held parent. */
  async #readFile(
    parent: FileHandle,
    name: string,
    rel: string,
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array; mode: number }> {
    const handle = await open(procPath(parent, name), FILE_FLAGS);
    try {
      await this.#sameMount(handle);
      const status = await readChecked(handle, `${this.root}/${rel}`, rel, maxBytes);
      if (!status.ok) throw new Refusal(status.reason === "unparseable" ? "special" : status.reason);
      return { bytes: status.file.bytes, mode: (await handle.stat()).mode & 0o777 };
    } finally {
      await closeQuietly(handle);
    }
  }

  /** The source's kind and, for a folder, every entry beneath it; refuses anything not a regular single-link file or a folder on the root's mount. */
  async #inspect(parent: FileHandle, name: string): Promise<Touched> {
    const handle = await open(procPath(parent, name), FILE_FLAGS);
    try {
      await this.#sameMount(handle);
      if (await this.#isFile(handle)) return { kind: "file", entries: [] };
      const entries: { rel: string; kind: "file" | "folder" }[] = [];
      for await (const entry of heldEntries(handle, "", () => true)) {
        if (entry.kind === "special") throw new Refusal("special");
        if (entry.kind === "folder" && entry.handle !== undefined) {
          await this.#sameMount(entry.handle);
        } else {
          const file = await open(procPath(entry.parent, entry.name), FILE_FLAGS);
          try {
            await this.#sameMount(file);
            if (!(await this.#isFile(file))) throw new Refusal("special");
          } finally {
            await closeQuietly(file);
          }
        }
        entries.push({ rel: entry.rel, kind: entry.kind === "folder" ? "folder" : "file" });
      }
      return { kind: "folder", entries };
    } finally {
      await closeQuietly(handle);
    }
  }

  /** True for a regular single-link file, false for a folder; refuses anything else. */
  async #isFile(handle: FileHandle): Promise<boolean> {
    const stat = await handle.stat();
    if (stat.isDirectory()) return false;
    if (!stat.isFile() || stat.nlink !== 1) throw new Refusal("special");
    return true;
  }

  /** Renames without replacing: mv on the two folders as fds 3 and 4; "exists" when the target exists. */
  async #rename(from: FileHandle, a: string, to: FileHandle, b: string): Promise<void> {
    if (await exists(procPath(to, b))) throw new Refusal("exists");
    const child = spawn(this.mv, ["--update=none-fail", "-T", "--", `/proc/self/fd/3/${a}`, `/proc/self/fd/4/${b}`], {
      stdio: ["ignore", "ignore", "pipe", from.fd, to.fd],
      env: { LC_ALL: "C" },
    });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (code === 0) {
      await from.sync();
      await to.sync();
      return;
    }
    if (code === 1 && stderr.includes("not replacing")) throw new Refusal("exists");
    throw new Error("mv failed");
  }
}

/** The first candidate whose mv accepts --update=none-fail (GNU coreutils 9.5 or later). */
async function findMv(candidates: readonly string[]): Promise<string> {
  for (const candidate of candidates) {
    try {
      // GNU mv parses --update before --version, so an mv without none-fail exits non-zero.
      const { stdout } = await run(candidate, ["--update=none-fail", "--version"], { env: { LC_ALL: "C" } });
      if (stdout.startsWith("mv (GNU coreutils)")) return candidate;
    } catch {
      // Missing, or too old to refuse a replace: try the next.
    }
  }
  throw new Error("writes need GNU coreutils mv with --update=none-fail (9.5 or later)");
}

function split(rel: string): { folders: string[]; name: string } {
  const segments = segmentsOf(rel);
  const name = segments?.pop();
  if (segments === undefined || name === undefined) throw new Refusal("outside-root");
  return { folders: segments, name };
}

function failureOf(error: unknown): WriteFailure | undefined {
  switch (errorCode(error)) {
    case "ENOENT":
    case "ENOTDIR":
      return "missing";
    case "ELOOP":
    case "ENXIO":
    case "EXDEV":
      return "special";
    default:
      return undefined;
  }
}

/**
 * Writes `bytes` to a new hidden temporary file in `parent` and syncs it;
 * returns its name. `mode` keeps a replaced file's permissions; a new file
 * gets the process umask.
 */
async function writeTemp(parent: FileHandle, bytes: Uint8Array, mode?: number): Promise<string> {
  const name = `.gvm-${randomBytes(8).toString("hex")}`;
  const handle = await open(procPath(parent, name), TEMP_FLAGS, 0o666);
  try {
    await handle.writeFile(bytes);
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    await closeQuietly(handle);
    await unlinkQuietly(procPath(parent, name));
    throw error;
  }
  await handle.close();
  return name;
}

async function unlinkQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Already gone; a leftover hidden temporary name is never served.
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}
