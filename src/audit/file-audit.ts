import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

import type { Audit, AuditRecord } from "../contracts.js";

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
}

export async function openFileAudit(options: FileAuditOptions): Promise<FileAudit> {
  const key = await loadOrCreateKey(options.keyFile);
  const rootId = createHash("sha256").update(options.root).digest("hex");
  const log = await open(
    options.file,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    FILE_MODE,
  );
  try {
    requirePrivateFile(await log.stat(), "audit log");
  } catch (error) {
    await log.close();
    throw error;
  }
  return new JsonlAudit(log, key, rootId);
}

class JsonlAudit implements FileAudit {
  /** Serializes writes so concurrent records never interleave. */
  #tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly log: FileHandle,
    private readonly key: Buffer,
    private readonly rootId: string,
  ) {}

  append(record: AuditRecord): Promise<void> {
    const line = Buffer.from(`${JSON.stringify(auditLine(record))}\n`, "utf8");
    const written = this.#tail.then(async () => {
      const { bytesWritten } = await this.log.write(line);
      if (bytesWritten !== line.length) {
        throw new Error("short audit write");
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
    ...(record.rule === undefined ? {} : { rule: record.rule }),
    bytes: record.bytes,
    outcome: record.outcome,
    reason: record.reason,
  };
}

async function loadOrCreateKey(keyFile: string): Promise<Buffer> {
  try {
    return await readKey(keyFile);
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
  }
  try {
    const handle = await open(
      keyFile,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      FILE_MODE,
    );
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

async function readKey(keyFile: string): Promise<Buffer> {
  const handle = await open(
    keyFile,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    requirePrivateFile(await handle.stat(), "audit key");
    const buffer = Buffer.alloc(MAX_KEY_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead < KEY_BYTES || bytesRead > MAX_KEY_BYTES) {
      throw new Error(`audit key must hold ${String(KEY_BYTES)} to ${String(MAX_KEY_BYTES)} bytes`);
    }
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** A regular file owned by this process's user that group and other cannot reach. */
function requirePrivateFile(stat: Stats, what: string): void {
  if (!stat.isFile()) throw new Error(`${what} is not a regular file`);
  if (stat.uid !== process.getuid?.()) {
    throw new Error(`${what} is not owned by the server's user`);
  }
  if ((stat.mode & GROUP_OTHER_BITS) !== 0) {
    throw new Error(`${what} is accessible to group or other; set mode 0600`);
  }
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
