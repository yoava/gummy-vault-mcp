import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { Audit, AuditRecord } from "../contracts.js";
import { appendFlags, createFlags, privateReadFlags } from "../fs/flags.js";
import { requireOwner } from "../fs/owner.js";
import { type FolderStat, folderStat, walkTrusted } from "../fs/trusted-path.js";

const KEY_BYTES = 32;
const MAX_KEY_BYTES = 4096;
const FILE_MODE = 0o600;
const GROUP_OTHER_BITS = 0o077;

/** Audit log (R19, R20): one JSON line per record, appended to a 0600 file. */
export interface FileAudit extends Audit {
  close(): Promise<void>;
}

export interface FileAuditOptions {
  /** Absolute path of the JSONL log. */
  readonly file: string;
  /** Absolute path of the HMAC key, kept outside the root. */
  readonly keyFile: string;
  /** Absolute, realpath'd vault root; its hash is the root id. */
  readonly root: string;
  /** Lstats each folder on the key's path; a test injects one to give a folder another owner. */
  readonly folderStat?: FolderStat;
}

export async function openFileAudit(options: FileAuditOptions): Promise<FileAudit> {
  const statOf = options.folderStat ?? folderStat;
  // Both folders are judged before either file is created.
  const keyAt = await trustedFile(options.keyFile, `audit key ${options.keyFile}`, "the key", statOf);
  const logAt = await trustedFile(options.file, `audit log ${options.file}`, "the log", statOf);
  const { key, stat: keyStat } = await loadOrCreateKey(keyAt).catch(linkRefusal(`audit key ${options.keyFile}`));
  const rootId = createHash("sha256").update(options.root).digest("hex");
  const log = await open(logAt, appendFlags(), FILE_MODE).catch(linkRefusal(`audit log ${options.file}`));
  try {
    const logStat = await log.stat();
    requirePrivateFile(logStat, "audit log");
    if (logStat.dev === keyStat.dev && logStat.ino === keyStat.ino) {
      throw new Error("audit log and audit key are the same file");
    }
    await requireWholeLines(log, logStat.size);
  } catch (error) {
    await log.close();
    throw error;
  }
  return new JsonlAudit(log, key, rootId);
}

/** The part of a FileHandle the log writes through. */
export type LogHandle = Pick<FileHandle, "write" | "close">;

export class JsonlAudit implements FileAudit {
  /** Serializes writes so concurrent records never interleave. */
  #tail: Promise<unknown> = Promise.resolve();
  /** Set by a failed or short write; every later append fails, so no call returns a result. */
  #broken = false;

  constructor(
    private readonly log: LogHandle,
    private readonly key: Buffer,
    private readonly rootId: string,
  ) {}

  get failed(): boolean {
    return this.#broken;
  }

  append(record: AuditRecord): Promise<void> {
    const line = Buffer.from(`${JSON.stringify(auditLine(record))}\n`, "utf8");
    const written = this.#tail.then(async () => {
      if (this.#broken) throw new Error("audit log failed earlier; restart after checking it");
      try {
        const { bytesWritten } = await this.log.write(line);
        if (bytesWritten !== line.length) throw new Error("short audit write");
      } catch (error) {
        this.#broken = true;
        throw error;
      }
    });
    this.#tail = written.catch(() => undefined);
    return written;
  }

  hashPath(rel: string): string {
    return createHmac("sha256", this.key).update(`${this.rootId}\0${rel}`).digest("hex");
  }

  async close(): Promise<void> {
    await this.#tail;
    await this.log.close();
  }
}

/** Copies only the contract fields, in a fixed order, so no extra data reaches the log. */
function auditLine(record: AuditRecord): AuditRecord {
  return {
    time: record.time,
    ...(record.identity === undefined ? {} : { identity: record.identity }),
    event: record.event,
    ...(record.path === undefined ? {} : { path: record.path }),
    ...(record.pathHash === undefined ? {} : { pathHash: record.pathHash }),
    ...(record.to === undefined ? {} : { to: record.to }),
    ...(record.toHash === undefined ? {} : { toHash: record.toHash }),
    ...(record.rule === undefined ? {} : { rule: record.rule }),
    ...(record.rules === undefined ? {} : { rules: [...record.rules] }),
    bytes: record.bytes,
    ...(record.mediaType === undefined ? {} : { mediaType: record.mediaType }),
    outcome: record.outcome,
    reason: record.reason,
  };
}

interface Key {
  readonly key: Buffer;
  readonly stat: Stats;
}

/**
 * A file's path in its real folder, every folder and symbolic link on its
 * path judged (`walkTrusted`, PRD-001 R9), so another user cannot swap in
 * their own key or log; the open takes this path. `noun` names what to move.
 */
async function trustedFile(file: string, what: string, noun: string, statOf: FolderStat): Promise<string> {
  const walk = await walkTrusted(dirname(file), what, noun, statOf, (cause) => new Error(`${what}: cannot look up its folder`, { cause }));
  if ("missing" in walk) throw new Error(`${what}: folder ${walk.next} does not exist; create it`, { cause: walk.missing });
  return join(walk.real, basename(file));
}

/** Turns the no-follow open's refusal of a symbolic link last component into one line naming the fix; other errors pass. */
function linkRefusal(what: string): (error: unknown) => never {
  return (error) => {
    if (isCode(error, "ELOOP") || isCode(error, "EMLINK")) throw new Error(`${what} is a symbolic link; give the path of the file itself`, { cause: error });
    throw error;
  };
}

async function loadOrCreateKey(keyFile: string): Promise<Key> {
  try {
    return await readKey(keyFile);
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
  }
  try {
    const handle = await open(keyFile, createFlags(), FILE_MODE);
    try {
      await handle.writeFile(randomBytes(KEY_BYTES));
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Another process created it first: read theirs.
    if (!isCode(error, "EEXIST")) throw error;
  }
  return readKey(keyFile);
}

async function readKey(keyFile: string): Promise<Key> {
  const handle = await open(keyFile, privateReadFlags());
  try {
    const stat = await handle.stat();
    requirePrivateFile(stat, "audit key");
    const buffer = Buffer.alloc(MAX_KEY_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead < KEY_BYTES || bytesRead > MAX_KEY_BYTES) {
      throw new Error(`audit key must hold ${String(KEY_BYTES)} to ${String(MAX_KEY_BYTES)} bytes`);
    }
    return { key: buffer.subarray(0, bytesRead), stat };
  } finally {
    await handle.close();
  }
}

/** Refuses a non-empty log whose last byte is not a newline: a damaged tail a new line would merge into. */
async function requireWholeLines(log: FileHandle, size: number): Promise<void> {
  if (size === 0) return;
  const last = Buffer.alloc(1);
  const { bytesRead } = await log.read(last, 0, 1, size - 1);
  if (bytesRead !== 1 || last[0] !== 0x0a) {
    throw new Error("audit log does not end with a newline (damaged tail); repair or move it, then restart");
  }
}

/** A regular file with one link, owned by this process's user, that group and other cannot reach. */
function requirePrivateFile(stat: Stats, what: string): void {
  if (!stat.isFile()) throw new Error(`${what} is not a regular file`);
  if (stat.nlink !== 1) throw new Error(`${what} has more than one link`);
  requireOwner(stat, what, GROUP_OTHER_BITS, "accessible to group or other; set mode 0600");
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
