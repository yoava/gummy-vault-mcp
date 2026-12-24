import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readlink, rename, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { extname } from "node:path";
import { promisify } from "node:util";
import {
  closeQuietly,
  errorCode,
  heldEntries,
  mountId,
  openFolder,
  openRoot,
  procPath,
  segmentsOf,
} from "../resolver/fd.js";
import { createFlags, dirFlags, fileFlags } from "../fs/flags.js";
import { hostRootType, type RootType } from "../fs/root-type.js";
import type { FileFacts } from "../contracts.js";
import { readChecked, type OpenStatus } from "../resolver/resolver.js";
import { parsePath, parseRel } from "../view/path.js";
import { revisionOf } from "./revision.js";

/** Why a write did not happen; the vault is unchanged in every case. */
export type WriteFailure = "missing" | "special" | "too-large" | "outside-root" | "exists" | "conflict";

/**
 * A write's result. `cleanupFailed` marks a committed change whose cleanup
 * (temporary name removal, folder sync or close) failed afterwards: the
 * change stands and is reported, never as a failure.
 */
export type Written<T> =
  | ({ readonly ok: true; readonly cleanupFailed?: true } & T)
  | { readonly ok: false; readonly reason: WriteFailure }
  | { readonly ok: false; readonly reason: "refused"; readonly refusal: string };

/** What a move or delete would touch: the source's kind and, for a folder, every entry beneath it. */
export interface Touched {
  readonly kind: "file" | "folder";
  /** Relative to the source, in path order; folders included. */
  readonly entries: readonly { readonly rel: string; readonly kind: "file" | "folder" }[];
  /** Folders the call would make, relative to the root, outermost first. */
  readonly made: readonly string[];
  /** For a delete: the path, relative to the root, the source is about to be moved to. */
  readonly trash?: string;
  /**
   * When the call was asked to hold files: each file it would move, by its
   * path relative to the root, read through the descriptor the inspection
   * held, so a policy judges these bytes and not a path reopened by name.
   */
  readonly held?: ReadonlyMap<string, OpenStatus>;
  /** With `Inspection.judge`, in place of `held`: each file's judgment, made as it was read; its bytes are not kept. */
  readonly judged?: ReadonlyMap<string, Judgment>;
}

/** What a policy keeps of a held file: whether it is servable and, if so, its facts (coverage may be left unknown). */
export type Judgment = { readonly servable: false } | { readonly servable: true; readonly facts: FileFacts };

/** Most file bytes a move or delete holds for its policy at once (64 MiB) without `judge`; past it the call fails "too-large". */
export const MAX_HELD_BYTES = 64 * 1024 * 1024;

/** What a move or delete inspects before `approve`, and its bounds. */
export interface Inspection {
  /** Read every source file for `approve`, at most this many bytes each. */
  readonly hold?: number;
  /** Judges each held file as it is read; only the judgment is kept, so no held-bytes bound applies. */
  readonly judge?: (status: OpenStatus) => Judgment;
  /** Most entries beneath a folder source; past it the call fails "too-large". */
  readonly maxEntries?: number;
  /** Most bytes held at once without `judge`; defaults to MAX_HELD_BYTES. */
  readonly maxHeldBytes?: number;
  /** Called before each entry is inspected; throws to stop the call (a deadline). */
  readonly checkpoint?: () => void;
  /** Judges the source once its kind is known, before anything beneath it is read: a string refuses with that code. */
  readonly source?: (kind: "file" | "folder") => string | undefined;
}

/** The writer as the caller view uses it. */
export type Writer = Pick<LinuxWriter, "create" | "update" | "move" | "trash">;

/** Policy decision on what a move or delete touches: undefined allows, a string refuses with that code. */
export type Approve = (touched: Touched) => Promise<string | undefined>;

/**
 * Policy decision on the folders a create would make (relative to the root,
 * outermost first) and on `temp`, the path its content is first written at.
 */
export type ApproveFolders = (made: readonly string[], temp: string) => Promise<string | undefined>;

/** Policy decision on the path an update's new content is first written at. */
export type ApproveTemp = (temp: string) => Promise<string | undefined>;

/** Test-only interleaving and injection points. */
export interface WriterHooks {
  /** Called after a create links the new name, before the temporary name is removed. */
  afterLink?: () => Promise<void>;
  /** Called after an update writes its temporary file, before the revision re-check. */
  beforeRecheck?: () => Promise<void>;
  /** Called right before the held folders and the source are re-verified for the commit. */
  beforeCommit?: () => Promise<void>;
  /** Runs as a cleanup step after every commit. */
  afterCommit?: () => Promise<void>;
  /** Called with a temporary file's path once its content is written, before it gets its final mode. */
  tempWritten?: (path: string) => Promise<void>;
  /** Removes a temporary name after a create committed; defaults to unlink. */
  unlink?: (path: string) => Promise<void>;
  /** Mount id of an open fd; defaults to /proc/self/fdinfo. */
  mountOf?: (handle: FileHandle) => Promise<string>;
}

export interface WriterOptions {
  readonly hooks?: WriterHooks;
  /** mv candidates, first that supports --update=none-fail and --no-copy wins. */
  readonly mv?: readonly string[];
  /** The filesystem check on the held root; the running host's when absent. */
  readonly rootType?: RootType;
}

const DEFAULT_MV = ["/usr/bin/mv", "/bin/mv"];
/**
 * Most bytes of the absolute path of anything a write makes or moves, with
 * room for a `.gitattributes` beneath it: PATH_MAX less its NUL, so every
 * path the git-crypt probes stat stays openable by name (TASK-026).
 */
const MAX_ABSOLUTE_BYTES = 4095;
const ATTRIBUTES = "/.gitattributes";
/** Bytes a delete puts before a path: `.trash/` (7), a `trashStamp` (25), `/` (1). */
const TRASH_PREFIX_BYTES = 33;
/** Never replace, never fall back to copying across file systems, the target is never a folder to move into. */
const MV_FLAGS = ["--update=none-fail", "--no-copy", "-T"];
const run = promisify(execFile);
const allowAll = (): Promise<undefined> => Promise.resolve(undefined);

/** A mount other than the root's at some segment or target. */
class OtherMount extends Error {
  readonly code = "EXDEV";
}

/** A policy refusal raised inside an inspection, with the policy's code. */
class Refused extends Error {
  constructor(readonly refusal: string) {
    super(refusal);
  }
}

/** A typed write refusal raised inside a held-folder operation. */
class Refusal extends Error {
  constructor(readonly reason: WriteFailure) {
    super(reason);
  }
}

/** A folder this call made: where (base fd and segments beneath it) and which inode, so only it is ever removed. */
interface Made {
  readonly base: FileHandle;
  readonly segments: readonly string[];
  readonly ino: bigint;
}

/** What a move or delete inspected, re-checked right before the rename. */
interface Inspected {
  readonly touched: Omit<Touched, "made">;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly folder: boolean;
}

/**
 * Changes the vault through held folder descriptors (ADR-002). Every folder
 * is opened from the pinned root, segment by segment, with O_NOFOLLOW and the
 * root's mount; targets are named as /proc/self/fd/<dirfd>/<name>. Right
 * before each commit every held folder must still resolve to its path under
 * the root, and a move's source must still be the inspected inode. Create
 * links a synced temporary file (never overwrites); update re-checks the
 * revision before renaming over the target; move and delete run
 * `mv --update=none-fail --no-copy -T` on inherited folder descriptors, so
 * the rename never replaces or copies anything. A call that fails removes
 * the folders it made. Linux only.
 */
export class LinuxWriter {
  /** The path under the root each held folder fd was opened at ("" is the root). */
  readonly #where = new WeakMap<FileHandle, string>();

  private constructor(
    private readonly root: string,
    private readonly rootHandle: FileHandle,
    private readonly rootMount: string,
    private readonly mv: string,
    private readonly newMode: number,
    private readonly hooks: WriterHooks,
  ) {
    this.#where.set(rootHandle, "");
  }

  /** Pins `root` and finds an mv that refuses to replace or copy; throws when none does, or when the root type is refused. */
  static async create(root: string, options: WriterOptions = {}): Promise<LinuxWriter> {
    if (process.platform !== "linux") throw new Error("unsupported platform");
    // Checked here, so a missing flag stops the start by name instead of failing each write.
    fileFlags();
    createFlags();
    const mv = await findMv(options.mv);
    const newMode = 0o666 & ~(await processUmask());
    const hooks = options.hooks ?? {};
    const { real, handle } = await openRoot(root, options.rootType ?? hostRootType);
    try {
      const rootMount = await (hooks.mountOf ?? mountId)(handle);
      return new LinuxWriter(real, handle, rootMount, mv, newMode, hooks);
    } catch (error) {
      await closeQuietly(handle);
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.rootHandle.close();
  }

  /**
   * Writes a new file; refuses when anything exists at `rel`. Missing parent
   * folders are made once `approve` allows them.
   */
  async create(rel: string, bytes: Uint8Array, approve: ApproveFolders = allowAll): Promise<Written<{ revision: string }>> {
    return this.#attempt<{ revision: string }>(async () => {
      const { folders, name } = split(rel);
      this.#bounded([rel]);
      const from = await this.#firstMissing(this.rootHandle, folders);
      // Named before the policy decides, so it judges every path the content is written at (TASK-034).
      const temp = tempName(name);
      const refusal = await approve(prefixes(folders, from), [...folders, temp].join("/"));
      if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
      const made: Made[] = [];
      try {
        const parent = await this.#openFolders(this.rootHandle, folders, from, made);
        try {
          await writeTemp(parent, temp, bytes, this.newMode, this.hooks.tempWritten);
          let linked = false;
          try {
            await this.hooks.beforeCommit?.();
            await this.#stillHeld(parent);
            await link(procPath(parent, temp), procPath(parent, name)).catch((error: unknown) => {
              throw errorCode(error) === "EEXIST" ? new Refusal("exists") : error;
            });
            linked = true;
            await this.hooks.afterLink?.();
          } catch (error) {
            await unlinkQuietly(procPath(parent, temp));
            if (!linked) await unmake(made);
            throw error;
          }
          const clean = await this.#settle([
            () => this.#removeTemp(procPath(parent, temp)),
            () => parent.sync(),
            () => parent.close(),
          ]);
          return { ok: true, revision: revisionOf(bytes), ...flag(clean) };
        } finally {
          await closeQuietly(parent);
        }
      } catch (error) {
        await unmake(made);
        throw error;
      }
    });
  }

  /**
   * Replaces a file's bytes with `change(current)` when its revision is
   * `revision`, re-checked immediately before the rename; a string from
   * `judge` or `change` refuses with that code. `judge` sees the current
   * bytes before the revision is compared, so a file it refuses answers
   * the same whatever revision is given. `approve` decides last, on the
   * temporary path the new bytes are about to be written at.
   */
  async update(
    rel: string,
    revision: string,
    maxBytes: number,
    change: (current: Uint8Array) => Uint8Array | string,
    judge: (current: Uint8Array) => string | undefined = () => undefined,
    approve: ApproveTemp = allowAll,
  ): Promise<Written<{ revision: string }>> {
    return this.#attempt<{ revision: string }>(async () => {
      const { folders, name } = split(rel);
      const parent = await this.#openFolders(this.rootHandle, folders);
      try {
        const current = await this.#readFile(parent, name, rel, maxBytes);
        const refusal = judge(current.bytes);
        if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
        if (revisionOf(current.bytes) !== revision) throw new Refusal("conflict");
        const next = change(current.bytes);
        if (typeof next === "string") return { ok: false, reason: "refused", refusal: next };
        if (next.length > maxBytes) throw new Refusal("too-large");
        const temp = tempName(name);
        const barred = await approve([...folders, temp].join("/"));
        if (barred !== undefined) return { ok: false, reason: "refused", refusal: barred };
        await writeTemp(parent, temp, next, current.mode, this.hooks.tempWritten);
        let renamed = false;
        try {
          await this.hooks.beforeRecheck?.();
          const again = await this.#readFile(parent, name, rel, maxBytes);
          if (revisionOf(again.bytes) !== revision) throw new Refusal("conflict");
          await this.hooks.beforeCommit?.();
          await this.#stillHeld(parent);
          await rename(procPath(parent, temp), procPath(parent, name));
          renamed = true;
        } finally {
          if (!renamed) await unlinkQuietly(procPath(parent, temp));
        }
        const clean = await this.#settle([() => parent.sync(), () => parent.close()]);
        return { ok: true, revision: revisionOf(next), ...flag(clean) };
      } finally {
        await closeQuietly(parent);
      }
    });
  }

  /**
   * Moves a file or folder to `to`, where nothing may exist, after
   * `approve`; missing target parents are made once approved. With
   * `inspection.hold`, every source file is read for `approve`.
   */
  async move(from: string, to: string, approve: Approve, inspection: Inspection = {}): Promise<Written<object>> {
    return this.#attempt<object>(async () => {
      const source = split(from);
      const target = split(to);
      const sourceParent = await this.#openFolders(this.rootHandle, source.folders);
      try {
        const inspected = await this.#inspect(sourceParent, source.name, from, inspection);
        this.#bounded(beneath(to, inspected.touched));
        const firstMissing = await this.#firstMissing(this.rootHandle, target.folders);
        const refusal = await approve({ ...inspected.touched, made: prefixes(target.folders, firstMissing) });
        if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
        const made: Made[] = [];
        let targetParent: FileHandle | undefined;
        try {
          targetParent = await this.#openFolders(this.rootHandle, target.folders, firstMissing, made);
          await this.#rename(sourceParent, source.name, inspected, targetParent, target.name);
        } catch (error) {
          await closeQuietly(targetParent);
          await unmake(made);
          throw error;
        }
        const held = targetParent;
        const clean = await this.#settle([
          () => held.sync(),
          () => held.close(),
          () => sourceParent.sync(),
          () => sourceParent.close(),
        ]);
        return { ok: true, ...flag(clean) };
      } finally {
        await closeQuietly(sourceParent);
      }
    });
  }

  /** Moves a file or folder into `.trash/<UTC time>-<random>/<rel>`, a folder made for this call. */
  async trash(
    rel: string,
    approve: Approve,
    now: Date = new Date(),
    inspection: Inspection = {},
  ): Promise<Written<{ trash: string }>> {
    return this.#attempt<{ trash: string }>(async () => {
      const source = split(rel);
      const sourceParent = await this.#openFolders(this.rootHandle, source.folders);
      try {
        const inspected = await this.#inspect(sourceParent, source.name, rel, inspection);
        // Named before the policy decides, so it judges the path the rename will use (TASK-022).
        const stamp = trashStamp(now);
        // Two segments deeper than the source: never served, so only the byte bound applies.
        this.#bounded(beneath(`.trash/${stamp}/${rel}`, inspected.touched), false);
        const refusal = await approve({ ...inspected.touched, made: [], trash: `.trash/${stamp}/${rel}` });
        if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
        const made: Made[] = [];
        let trash: FileHandle | undefined;
        let call: FileHandle | undefined;
        try {
          trash = await this.#openFolders(this.rootHandle, [".trash"], 0, made);
          await this.#mkdir(trash, [], stamp, made);
          call = await this.#openFolders(trash, [stamp, ...source.folders], 1, made);
          await this.#rename(sourceParent, source.name, inspected, call, source.name);
        } catch (error) {
          // Before closing: the folders made beneath .trash are found through its fd.
          await unmake(made);
          await closeQuietly(call);
          await closeQuietly(trash);
          throw error;
        }
        const [into, under] = [call, trash];
        const clean = await this.#settle([
          () => into.sync(),
          () => into.close(),
          () => under.sync(),
          () => under.close(),
          () => sourceParent.sync(),
          () => sourceParent.close(),
        ]);
        return { ok: true, trash: `.trash/${stamp}/${rel}`, ...flag(clean) };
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
      if (error instanceof Refused) return { ok: false, reason: "refused", refusal: error.refusal };
      const reason = failureOf(error);
      if (reason === undefined) throw error;
      return { ok: false, reason };
    }
  }

  /** Runs every post-commit step; false when any failed. */
  async #settle(steps: readonly (() => Promise<void>)[]): Promise<boolean> {
    let clean = true;
    for (const step of [...steps, this.hooks.afterCommit ?? (() => Promise.resolve())]) {
      try {
        await step();
      } catch {
        clean = false;
      }
    }
    return clean;
  }

  /** Removes a committed create's temporary name, retrying once. */
  async #removeTemp(path: string): Promise<void> {
    const remove = this.hooks.unlink ?? unlink;
    try {
      await remove(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      await remove(path);
    }
  }

  /**
   * Refuses, like a path `parseRel` refuses, unless each of `rels` is one
   * (any depth unless `served`) and its absolute path with
   * `/.gitattributes` appended fits MAX_ABSOLUTE_BYTES. A served path also
   * keeps room for a delete's `.trash/<stamp>/` prefix, so every path a
   * write makes stays deletable.
   */
  #bounded(rels: readonly string[], served = true): void {
    const room = MAX_ABSOLUTE_BYTES - Buffer.byteLength(this.root, "utf8") - 1 - ATTRIBUTES.length - (served ? TRASH_PREFIX_BYTES : 0);
    for (const rel of rels) {
      if ((served ? parseRel(rel) : parsePath(rel)) !== rel || Buffer.byteLength(rel, "utf8") > room) throw new Refusal("outside-root");
    }
  }

  async #sameMount(handle: FileHandle): Promise<void> {
    if ((await (this.hooks.mountOf ?? mountId)(handle)) !== this.rootMount) throw new OtherMount("other mount");
  }

  /** Refuses unless a held folder still resolves to the path under the root it was opened at, on the root's mount. */
  async #stillHeld(handle: FileHandle): Promise<void> {
    const rel = this.#where.get(handle);
    if (rel === undefined) throw new Error("folder not held");
    const expected = rel === "" ? this.root : `${this.root}/${rel}`;
    if ((await readlink(procPath(handle))) !== expected) throw new Refusal("missing");
    await this.#sameMount(handle);
  }

  /** Index of the first of `folders` beneath `base` that does not exist, or its length when all do. */
  async #firstMissing(base: FileHandle, folders: readonly string[]): Promise<number> {
    let current = await open(procPath(base, "."), dirFlags());
    try {
      for (const [index, segment] of folders.entries()) {
        let next: FileHandle;
        try {
          next = await openFolder(current, segment);
        } catch (error) {
          if (errorCode(error) === "ENOENT") return index;
          throw error;
        }
        await closeQuietly(current);
        current = next;
      }
      return folders.length;
    } finally {
      await closeQuietly(current);
    }
  }

  /**
   * Opens `folders` beneath `base` (a fresh fd, the caller closes it), each
   * on the root's mount. Folders from index `makeFrom` on are made when
   * missing and recorded in `made`; a missing one before it refuses.
   */
  async #openFolders(
    base: FileHandle,
    folders: readonly string[],
    makeFrom = Infinity,
    made: Made[] = [],
  ): Promise<FileHandle> {
    let current = await open(procPath(base, "."), dirFlags());
    try {
      await this.#sameMount(current);
      for (const [index, segment] of folders.entries()) {
        let next: FileHandle;
        try {
          next = await openFolder(current, segment);
        } catch (error) {
          if (index < makeFrom || errorCode(error) !== "ENOENT") throw error;
          await this.#mkdir(current, folders.slice(0, index), segment, made, base).catch((raced: unknown) => {
            // Made by someone else meanwhile: used, never recorded as this call's.
            if (errorCode(raced) !== "EEXIST") throw raced;
          });
          next = await openFolder(current, segment);
        }
        await closeQuietly(current);
        current = next;
        await this.#sameMount(current);
      }
      this.#where.set(current, joinRel(this.#where.get(base), folders));
      return current;
    } catch (error) {
      await closeQuietly(current);
      throw error;
    }
  }

  /** Makes folder `name` in `parent` (at `segments` beneath `base`) exclusively and records it as made. */
  async #mkdir(parent: FileHandle, segments: readonly string[], name: string, made: Made[], base = parent): Promise<void> {
    await mkdir(procPath(parent, name), 0o777);
    const { ino } = await lstat(procPath(parent, name), { bigint: true });
    made.push({ base, segments: [...segments, name], ino });
  }

  /** Reads a regular single-link file on the root's mount through its held parent. */
  async #readFile(
    parent: FileHandle,
    name: string,
    rel: string,
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array; mode: number }> {
    const handle = await open(procPath(parent, name), fileFlags());
    try {
      await this.#sameMount(handle);
      const status = await readChecked(handle, `${this.root}/${rel}`, rel, maxBytes);
      if (!status.ok) throw new Refusal(status.reason === "unparseable" ? "special" : status.reason);
      return { bytes: status.file.bytes, mode: (await handle.stat()).mode & 0o777 };
    } finally {
      await closeQuietly(handle);
    }
  }

  /**
   * The source's kind, identity and, for a folder, every entry beneath it;
   * refuses anything not a regular single-link file or a folder on the
   * root's mount. `source` judges the source's kind before anything is
   * read; the walk fails "too-large" past `maxEntries` entries or, without
   * `judge`, `maxHeldBytes` held bytes, and runs `checkpoint` before each entry.
   */
  async #inspect(parent: FileHandle, name: string, rel: string, inspection: Inspection): Promise<Inspected> {
    const { hold, judge, maxEntries = Infinity, maxHeldBytes = MAX_HELD_BYTES, checkpoint, source } = inspection;
    checkpoint?.();
    const handle = await open(procPath(parent, name), fileFlags());
    try {
      await this.#sameMount(handle);
      const { dev, ino } = await handle.stat({ bigint: true });
      const held = hold === undefined || judge !== undefined ? undefined : new Map<string, OpenStatus>();
      const judged = hold === undefined || judge === undefined ? undefined : new Map<string, Judgment>();
      let heldBytes = 0;
      const keep = async (file: FileHandle, path: string): Promise<void> => {
        if (hold === undefined) return;
        const status = await readChecked(file, `${this.root}/${path}`, path, hold);
        if (judge !== undefined) {
          judged?.set(path, judge(status));
          return;
        }
        if (status.ok) heldBytes += status.file.bytes.length;
        if (heldBytes > maxHeldBytes) throw new Refusal("too-large");
        held?.set(path, status);
      };
      const touched = held !== undefined ? { held } : judged !== undefined ? { judged } : {};
      const regular = await this.#isFile(handle);
      const refusal = source?.(regular ? "file" : "folder");
      if (refusal !== undefined) throw new Refused(refusal);
      if (regular) {
        await keep(handle, rel);
        return { touched: { kind: "file", entries: [], ...touched }, dev, ino, folder: false };
      }
      const entries: { rel: string; kind: "file" | "folder" }[] = [];
      for await (const entry of heldEntries(handle, "", () => true, rel)) {
        checkpoint?.();
        if (entries.length >= maxEntries) throw new Refusal("too-large");
        if (entry.kind === "special") throw new Refusal("special");
        if (entry.kind === "folder" && entry.handle !== undefined) {
          await this.#sameMount(entry.handle);
        } else {
          const file = await open(procPath(entry.parent, entry.name), fileFlags());
          try {
            await this.#sameMount(file);
            if (!(await this.#isFile(file))) throw new Refusal("special");
            await keep(file, `${rel}/${entry.rel}`);
          } finally {
            await closeQuietly(file);
          }
        }
        entries.push({ rel: entry.rel, kind: entry.kind === "folder" ? "folder" : "file" });
      }
      return { touched: { kind: "folder", entries, ...touched }, dev, ino, folder: true };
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

  /**
   * Renames without replacing or copying: mv on the two folders as fds 3 and
   * 4, after re-verifying both folders and that the source is still the
   * inspected inode; "exists" when the target exists. The caller syncs both folders.
   */
  async #rename(from: FileHandle, a: string, source: Inspected, to: FileHandle, b: string): Promise<void> {
    await this.hooks.beforeCommit?.();
    await this.#stillHeld(from);
    await this.#stillHeld(to);
    const now = await lstat(procPath(from, a), { bigint: true });
    if (now.dev !== source.dev || now.ino !== source.ino || now.isDirectory() !== source.folder) throw new Refusal("missing");
    if (!now.isDirectory() && !now.isFile()) throw new Refusal("special");
    if (await exists(procPath(to, b))) throw new Refusal("exists");
    const child = spawn(this.mv, [...MV_FLAGS, "--", `/proc/self/fd/3/${a}`, `/proc/self/fd/4/${b}`], {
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
    if (code === 0) return;
    const reason = code === 1 ? mvFailure(stderr) : undefined;
    if (reason !== undefined) throw new Refusal(reason);
    // Anything else, a cross-device move included (never copied), fails closed.
    throw new Error("mv failed");
  }
}

/** The `.trash/` folder name of a delete: UTC time to the second, then 8 random hex digits, 25 bytes. */
export function trashStamp(now: Date): string {
  return `${now.toISOString().replace(/[-:]|\.\d+/gu, "")}-${randomBytes(4).toString("hex")}`;
}

/**
 * What a failed mv's message (`LC_ALL=C`) says, read only where no file name
 * can reach: the message after the program name, for "not replacing", and the
 * error text after the last quoted name, for "No such file or directory". A
 * name is always quoted, in `'` (any `'` in it escaped) or, when it holds a
 * `'` and no `"`, in `"`, and the error text comes last, so a name holding
 * either phrase changes nothing. Undefined for any other failure.
 */
export function mvFailure(stderr: string): "exists" | "missing" | undefined {
  const line = stderr.trimEnd();
  // The program name is the mv path this server passed, which holds no ": ".
  const colon = line.indexOf(": ");
  if (colon === -1) return undefined;
  const message = line.slice(colon + 2);
  if (message.startsWith("not replacing ")) return "exists";
  // A message ending in a name ends in a quote character, never in this text.
  return /['"]: No such file or directory$/u.test(message) ? "missing" : undefined;
}

/** The first candidate whose mv accepts --update=none-fail and --no-copy (GNU coreutils 9.5 or later). */
export async function findMv(candidates: readonly string[] = DEFAULT_MV): Promise<string> {
  for (const candidate of candidates) {
    try {
      // GNU mv parses options in order, so one it lacks fails before --version exits 0.
      let gnu = true;
      for (const flag of ["--update=none-fail", "--no-copy"]) {
        const { stdout } = await run(candidate, [flag, "--version"], { env: { LC_ALL: "C" } });
        gnu &&= stdout.startsWith("mv (GNU coreutils)");
      }
      if (gnu) return candidate;
    } catch {
      // Missing, or too old to refuse a replace or a copy: try the next.
    }
  }
  throw new Error("writes need GNU coreutils mv with --update=none-fail and --no-copy (9.5 or later)");
}

/** The process umask, from /proc (process.umask() without an argument is deprecated). */
async function processUmask(): Promise<number> {
  const status = await readFile("/proc/self/status", "utf8");
  const match = /^Umask:\s*([0-7]+)$/mu.exec(status);
  if (match?.[1] === undefined) throw new Error("cannot read the process umask");
  return Number.parseInt(match[1], 8);
}

/** Removes the folders a failed call made, deepest first, each only while it is the same inode and empty. */
async function unmake(made: Made[]): Promise<void> {
  for (const folder of made.splice(0).reverse()) {
    const parentSegments = folder.segments.slice(0, -1);
    const name = folder.segments.at(-1);
    if (name === undefined) continue;
    let parent: FileHandle | undefined;
    try {
      parent = await open(procPath(folder.base, "."), dirFlags());
      for (const segment of parentSegments) {
        const next = await openFolder(parent, segment);
        await closeQuietly(parent);
        parent = next;
      }
      const { ino } = await lstat(procPath(parent, name), { bigint: true });
      // rmdir refuses a folder that is not empty.
      if (ino === folder.ino) await rmdir(procPath(parent, name));
    } catch {
      // Gone, replaced or no longer empty: leave it.
    } finally {
      await closeQuietly(parent);
    }
  }
}

/** Relative paths (from the root) of `folders[from..]`, each with its parents. */
function prefixes(folders: readonly string[], from: number): string[] {
  return folders.slice(from).map((_, index) => folders.slice(0, from + index + 1).join("/"));
}

/** `top` and, beneath it, every entry a move or delete takes there. */
function beneath(top: string, touched: Omit<Touched, "made">): string[] {
  return [top, ...touched.entries.map((entry) => `${top}/${entry.rel}`)];
}

function joinRel(base: string | undefined, folders: readonly string[]): string {
  if (base === undefined) throw new Error("folder not held");
  return [base, ...folders].filter((part) => part !== "").join("/");
}

function flag(clean: boolean): { cleanupFailed?: true } {
  return clean ? {} : { cleanupFailed: true };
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
 * A new hidden temporary name for content bound for `name`, with its
 * extension, so a `*.md`-style git attribute covering the target covers it
 * too (TASK-034).
 */
export function tempName(name: string): string {
  return `.gvm-${randomBytes(8).toString("hex")}${extname(name)}`;
}

/**
 * Writes `bytes` to a new temporary file `name` in `parent` and syncs it.
 * The file is private (0600) until its content is written, then gets `mode`.
 */
export async function writeTemp(
  parent: FileHandle,
  name: string,
  bytes: Uint8Array,
  mode: number,
  written?: (path: string) => Promise<void>,
): Promise<void> {
  const handle = await open(procPath(parent, name), createFlags(), 0o600);
  try {
    await handle.writeFile(bytes);
    await written?.(procPath(parent, name));
    await handle.chmod(mode);
    await handle.sync();
    await handle.close();
  } catch (error) {
    await closeQuietly(handle);
    await unlinkQuietly(procPath(parent, name));
    throw error;
  }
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
