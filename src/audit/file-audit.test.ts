import { createHash, createHmac } from "node:crypto";
import { access, chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AuditRecord } from "../contracts.js";
import type { FolderStat } from "../fs/trusted-path.js";
import { JsonlAudit, openFileAudit, type LogHandle } from "./file-audit.js";

const ROOT = "/srv/example-vault";

let dir: string;
let file: string;
let keyFile: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gvm-audit-"));
  file = join(dir, "audit.jsonl");
  keyFile = join(dir, "audit.key");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const record: AuditRecord = {
  time: "2026-01-01T00:00:00.000Z",
  identity: "https://example.cloudflareaccess.com#user-1",
  event: "read",
  path: "notes/a.md",
  bytes: 12,
  outcome: "ok",
  reason: "ok",
};

async function lines(): Promise<unknown[]> {
  const text = await readFile(file, "utf8");
  expect(text.endsWith("\n")).toBe(true);
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

describe("PRD-001.R19: audit log", () => {
  it("PRD-001.R19: refuses to start on a log whose last line is cut off, leaving it unchanged", async () => {
    await writeFile(file, '{"time":"2026-01-01T00:00:00.000Z"}\n{"time":', { mode: 0o600 });
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow("audit log does not end with a newline");
    expect(await readFile(file, "utf8")).toBe('{"time":"2026-01-01T00:00:00.000Z"}\n{"time":');
    await writeFile(file, '{"time":"2026-01-01T00:00:00.000Z"}\n', { mode: 0o600 });
    const audit = await openFileAudit({ file, keyFile, root: ROOT });
    await audit.append(record);
    await audit.close();
    expect(await lines()).toHaveLength(2);
  });

  it("PRD-001.R19: appends one JSON line per record with the contract fields only", async () => {
    const audit = await openFileAudit({ file, keyFile, root: ROOT });
    const extra = { ...record, query: "secret words" } as AuditRecord;
    await audit.append(extra);
    await audit.append({
      time: record.time,
      identity: "https://example.cloudflareaccess.com#user-1",
      event: "read",
      bytes: 12,
      pathHash: "ab", rule: "tag", outcome: "unavailable", reason: "denied" });
    await audit.close();
    expect(await lines()).toEqual([
      record,
      {
        time: record.time,
        identity: record.identity,
        event: "read",
        pathHash: "ab",
        rule: "tag",
        bytes: 12,
        outcome: "unavailable",
        reason: "denied",
      },
    ]);
  });

  it("ADR-003 AC-14: a denial keeps the ids of the rules that decided it", async () => {
    const audit = await openFileAudit({ file, keyFile, root: ROOT });
    const denied: AuditRecord = {
      time: record.time,
      identity: "https://example.cloudflareaccess.com#user-1",
      event: "read",
      pathHash: "ab",
      bytes: 12,
      outcome: "unavailable",
      reason: "limit",
      rules: ["a", "b"],
    };
    await audit.append(denied);
    await audit.append({ ...denied, reason: "no-allow", rules: [] });
    await audit.close();
    expect(await lines()).toEqual([
      { time: record.time, identity: record.identity, event: "read", pathHash: "ab", bytes: 12, outcome: "unavailable", reason: "limit", rules: ["a", "b"] },
      { time: record.time, identity: record.identity, event: "read", pathHash: "ab", bytes: 12, outcome: "unavailable", reason: "no-allow", rules: [] },
    ]);
  });

  it("PRD-001.R19: concurrent appends never interleave", async () => {
    const audit = await openFileAudit({ file, keyFile, root: ROOT });
    await Promise.all(
      Array.from({ length: 200 }, (_, i) => audit.append({ ...record, bytes: i })),
    );
    await audit.close();
    const got = (await lines()) as AuditRecord[];
    expect(got.map((r) => r.bytes)).toEqual(Array.from({ length: 200 }, (_, i) => i));
  });

  it("PRD-001.R19: appends to an existing log and creates both files with mode 0600", async () => {
    const first = await openFileAudit({ file, keyFile, root: ROOT });
    await first.append(record);
    await first.close();
    const second = await openFileAudit({ file, keyFile, root: ROOT });
    await second.append(record);
    await second.close();
    expect(await lines()).toHaveLength(2);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
  });

  it("PRD-001.R19: refuses an existing log readable or writable by group or other", async () => {
    await writeFile(file, "", { mode: 0o600 });
    await chmod(file, 0o644);
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow(/audit log.*mode 0600/);
    await chmod(file, 0o620);
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow(/audit log.*mode 0600/);
    await chmod(file, 0o600);
    const audit = await openFileAudit({ file, keyFile, root: ROOT });
    await audit.close();
  });

  it("PRD-001.R19: append rejects when the write fails", async () => {
    const audit = await openFileAudit({ file, keyFile, root: ROOT });
    await audit.close();
    await expect(audit.append(record)).rejects.toThrow();
  });

  it("PRD-001.R19: fails every later append after a short write, without writing again", async () => {
    let writes = 0;
    const handle = {
      write: (buffer: Buffer) => {
        writes += 1;
        return Promise.resolve({ bytesWritten: buffer.length - 1, buffer });
      },
      close: () => Promise.resolve(),
    } as unknown as LogHandle;
    const audit = new JsonlAudit(handle, Buffer.alloc(32), "root");
    await expect(audit.append(record)).rejects.toThrow("short audit write");
    await expect(audit.append(record)).rejects.toThrow("failed earlier");
    expect(writes).toBe(1);
  });

  it("PRD-001.R19: refuses a log or key with a second hard link", async () => {
    await writeFile(file, "", { mode: 0o600 });
    await link(file, join(dir, "alias.jsonl"));
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow("more than one link");
    const other = join(dir, "other.jsonl");
    await writeFile(join(dir, "linked.key"), Buffer.alloc(32, 1), { mode: 0o600 });
    await link(join(dir, "linked.key"), join(dir, "alias.key"));
    await expect(openFileAudit({ file: other, keyFile: join(dir, "linked.key"), root: ROOT })).rejects.toThrow(
      "more than one link",
    );
  });

  it("PRD-001.R19: refuses a log that is the key file", async () => {
    await writeFile(keyFile, Buffer.alloc(32, 1), { mode: 0o600 });
    await expect(openFileAudit({ file: keyFile, keyFile, root: ROOT })).rejects.toThrow("same file");
  });

  it("PRD-001.R19: refuses a symlinked log or key", async () => {
    await writeFile(join(dir, "target"), "");
    await symlink(join(dir, "target"), file);
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow(`audit log ${file} is a symbolic link; give the path of the file itself`);
    const other = join(dir, "other.jsonl");
    const linkedKey = join(dir, "linked.key");
    await writeFile(join(dir, "key-target"), Buffer.alloc(32, 1), { mode: 0o600 });
    await symlink(join(dir, "key-target"), linkedKey);
    await expect(openFileAudit({ file: other, keyFile: linkedKey, root: ROOT })).rejects.toThrow(`audit key ${linkedKey} is a symbolic link; give the path of the file itself`);
  });

  it("PRD-001.R19: refuses a dangling symlinked log or key and never creates its target", async () => {
    const logTarget = join(dir, "missing-log");
    await symlink(logTarget, file);
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow(`audit log ${file} is a symbolic link; give the path of the file itself`);
    await expect(access(logTarget)).rejects.toMatchObject({ code: "ENOENT" });
    const other = join(dir, "other.jsonl");
    const linkedKey = join(dir, "linked.key");
    const keyTarget = join(dir, "missing-key");
    await symlink(keyTarget, linkedKey);
    await expect(openFileAudit({ file: other, keyFile: linkedKey, root: ROOT })).rejects.toThrow(`audit key ${linkedKey} is a symbolic link; give the path of the file itself`);
    await expect(access(keyTarget)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("PRD-001.R19: path hash key", () => {
  it("PRD-001.R19: creates a 32-byte key and keeps it across restarts", async () => {
    const a = await openFileAudit({ file, keyFile, root: ROOT });
    const hash = a.hashPath("private/x.md");
    await a.close();
    expect(await readFile(keyFile)).toHaveLength(32);
    const b = await openFileAudit({ file, keyFile, root: ROOT });
    expect(b.hashPath("private/x.md")).toBe(hash);
    await b.close();
  });

  it("PRD-001.R19: hashes the root id and the rel path with HMAC-SHA256", async () => {
    const key = Buffer.alloc(32, 7);
    await writeFile(keyFile, key, { mode: 0o600 });
    const audit = await openFileAudit({ file, keyFile, root: ROOT });
    const rootId = createHash("sha256").update(ROOT).digest("hex");
    const expected = createHmac("sha256", key).update(`${rootId}\0private/x.md`).digest("hex");
    expect(audit.hashPath("private/x.md")).toBe(expected);
    expect(audit.hashPath("private/y.md")).not.toBe(expected);
    await audit.close();
    const other = await openFileAudit({ file, keyFile, root: "/srv/other" });
    expect(other.hashPath("private/x.md")).not.toBe(expected);
    await other.close();
  });

  it("PRD-001.R19: refuses a key readable by group or other", async () => {
    await writeFile(keyFile, Buffer.alloc(32, 7), { mode: 0o600 });
    await chmod(keyFile, 0o640);
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow(/mode 0600/);
    await chmod(keyFile, 0o604);
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow(/mode 0600/);
  });

  it("PRD-001.R19: refuses a key shorter than 32 bytes", async () => {
    await writeFile(keyFile, Buffer.alloc(16, 7), { mode: 0o600 });
    await expect(openFileAudit({ file, keyFile, root: ROOT })).rejects.toThrow(/32/);
  });
});

describe("TASK-015 (PRD-001.R9, R47): every folder on the audit key's path is judged", () => {
  /** A folder `name` in `parent`, with `mode` whatever the umask. */
  const folder = async (parent: string, name: string, mode: number): Promise<string> => {
    const made = join(parent, name);
    await mkdir(made);
    await chmod(made, mode);
    return made;
  };
  const ABOVE_EXPOSED = "is writable by group or other without the sticky bit; remove that access (chmod go-w) or move the key";

  it("TASK-015 AC-2, AC-3: a key folder under a folder others may write is refused at creation and at load", async () => {
    const open = await folder(await realpath(dir), "open", 0o777);
    const key = join(await folder(open, "keys", 0o700), "audit.key");
    const refusal = `audit key ${key}: folder ${open} on its path ${ABOVE_EXPOSED}`;
    await expect(openFileAudit({ file, keyFile: key, root: ROOT })).rejects.toThrow(refusal);
    await expect(access(key)).rejects.toThrow();
    await writeFile(key, Buffer.alloc(32, 1), { mode: 0o600 });
    await expect(openFileAudit({ file, keyFile: key, root: ROOT })).rejects.toThrow(refusal);
  });

  it("TASK-015 AC-2, AC-3: a key folder others may write is refused, naming the folder and the fix", async () => {
    const keys = await folder(await realpath(dir), "keys", 0o777);
    const key = join(keys, "audit.key");
    await expect(openFileAudit({ file, keyFile: key, root: ROOT })).rejects.toThrow(
      `audit key ${key}: its folder ${keys} is writable by group or other; move the key to a folder only its owner may write`,
    );
    await expect(access(key)).rejects.toThrow();
  });

  it("TASK-015 AC-2: a key folder reached through a folder symlink in an exposed folder is refused at that folder", async () => {
    const base = await realpath(dir);
    const keys = await folder(base, "keys", 0o700);
    await writeFile(join(keys, "audit.key"), Buffer.alloc(32, 1), { mode: 0o600 });
    const exposed = await folder(base, "exposed", 0o777);
    await symlink(keys, join(exposed, "keys"));
    const key = join(exposed, "keys", "audit.key");
    await expect(openFileAudit({ file, keyFile: key, root: ROOT })).rejects.toThrow(`audit key ${key}: folder ${exposed} on its path ${ABOVE_EXPOSED}`);
  });

  it("TASK-015 AC-2: a key under a sticky folder such as /tmp loads; a folder on its path another user owns is refused", async () => {
    const tmp = await mkdtemp("/tmp/audit-sticky-");
    try {
      await chmod(tmp, 0o700);
      const audit = await openFileAudit({ file, keyFile: join(tmp, "audit.key"), root: ROOT });
      await audit.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    const keys = await folder(await realpath(dir), "keys", 0o700);
    const key = join(keys, "audit.key");
    const me = process.getuid?.() ?? 0;
    const ownedBy =
      (uid: number): FolderStat =>
      async (path) =>
        Object.assign(await lstat(path), path === keys ? { uid } : {});
    await expect(openFileAudit({ file, keyFile: key, root: ROOT, folderStat: ownedBy(me === 0 ? 1 : me + 1) })).rejects.toThrow(
      `audit key ${key}: its folder ${keys} is not owned by the server's user or root; chown it to that user, but never a system folder such as /home`,
    );
    const audit = await openFileAudit({ file, keyFile: key, root: ROOT, folderStat: ownedBy(0) });
    await audit.close();
  });

  it("0.4.0 release pass: a root-owned folder above the log that others may write is not advised a chmod", async () => {
    const base = await realpath(dir);
    const exposed = await folder(base, "exposed", 0o777);
    const logs = await folder(exposed, "logs", 0o700);
    const log = join(logs, "audit.jsonl");
    const rootOwns: FolderStat = async (path) => Object.assign(await lstat(path), path === exposed ? { uid: 0 } : {});
    await expect(openFileAudit({ file: log, keyFile, root: ROOT, folderStat: rootOwns })).rejects.toThrow(
      `audit log ${log}: folder ${exposed} on its path is writable by group or other without the sticky bit; move the log to a folder only its owner may write, and never chmod a system folder such as /var/log`,
    );
  });

  it("0.4.0 release pass: a log or key folder that does not exist is named, with the fix", async () => {
    const base = await realpath(dir);
    const missing = join(base, "absent");
    const log = join(missing, "audit.jsonl");
    await expect(openFileAudit({ file: log, keyFile, root: ROOT })).rejects.toThrow(`audit log ${log}: folder ${missing} does not exist; create it`);
    const key = join(missing, "audit.key");
    await expect(openFileAudit({ file: join(base, "audit.jsonl"), keyFile: key, root: ROOT })).rejects.toThrow(`audit key ${key}: folder ${missing} does not exist; create it`);
  });

  it("TASK-015 AC-2: the key is created and read in the real folder that was judged, not the path resolved again", async () => {
    const base = await realpath(dir);
    const good = await folder(base, "good", 0o700);
    const bad = await folder(base, "bad", 0o700);
    const link = join(base, "keys");
    await symlink(good, link);
    const retarget: FolderStat = async (path) => {
      const info = await lstat(path);
      if (path === good) {
        await rm(link);
        await symlink(bad, link);
      }
      return info;
    };
    const audit = await openFileAudit({ file, keyFile: join(link, "audit.key"), root: ROOT, folderStat: retarget });
    await audit.close();
    expect(await readFile(join(good, "audit.key"))).toHaveLength(32);
    await expect(access(join(bad, "audit.key"))).rejects.toThrow();
  });
});

describe("TASK-016 AC-2 (PRD-001.R9, R47): every folder on the audit log's path is judged", () => {
  const folder = async (parent: string, name: string, mode: number): Promise<string> => {
    const made = join(parent, name);
    await mkdir(made);
    await chmod(made, mode);
    return made;
  };

  it("TASK-016 AC-2: a log folder others may write is refused, naming the folder and the fix, before the key or log exists", async () => {
    const logs = await folder(await realpath(dir), "logs", 0o777);
    const log = join(logs, "audit.jsonl");
    await expect(openFileAudit({ file: log, keyFile, root: ROOT })).rejects.toThrow(
      `audit log ${log}: its folder ${logs} is writable by group or other; move the log to a folder only its owner may write`,
    );
    await expect(access(log)).rejects.toThrow();
    await expect(access(keyFile)).rejects.toThrow();
  });

  it("TASK-016 AC-2: a log under a folder others may write, or through a link in one, is refused at that folder", async () => {
    const base = await realpath(dir);
    const exposed = await folder(base, "exposed", 0o777);
    const logs = await folder(exposed, "logs", 0o700);
    const above = (log: string): string =>
      `audit log ${log}: folder ${exposed} on its path is writable by group or other without the sticky bit; remove that access (chmod go-w) or move the log`;
    await expect(openFileAudit({ file: join(logs, "audit.jsonl"), keyFile, root: ROOT })).rejects.toThrow(above(join(logs, "audit.jsonl")));
    const mine = await folder(base, "mine", 0o700);
    await symlink(mine, join(exposed, "link"));
    const linked = join(exposed, "link", "audit.jsonl");
    await expect(openFileAudit({ file: linked, keyFile, root: ROOT })).rejects.toThrow(above(linked));
    await expect(access(join(mine, "audit.jsonl"))).rejects.toThrow();
  });

  it("TASK-016 AC-2: a log folder owned by another user is refused; root's is allowed", async () => {
    const logs = await folder(await realpath(dir), "logs", 0o700);
    const log = join(logs, "audit.jsonl");
    const me = process.getuid?.() ?? 0;
    const ownedBy =
      (uid: number): FolderStat =>
      async (path) =>
        Object.assign(await lstat(path), path === logs ? { uid } : {});
    await expect(openFileAudit({ file: log, keyFile, root: ROOT, folderStat: ownedBy(me === 0 ? 1 : me + 1) })).rejects.toThrow(
      `audit log ${log}: its folder ${logs} is not owned by the server's user or root; chown it to that user, but never a system folder such as /home`,
    );
    const audit = await openFileAudit({ file: log, keyFile, root: ROOT, folderStat: ownedBy(0) });
    await audit.close();
  });

  it("TASK-016 AC-2: the log is opened in the real folder that was judged, not the path resolved again", async () => {
    const base = await realpath(dir);
    const good = await folder(base, "good", 0o700);
    const bad = await folder(base, "bad", 0o700);
    const link = join(base, "logs");
    await symlink(good, link);
    const retarget: FolderStat = async (path) => {
      const info = await lstat(path);
      if (path === good) {
        await rm(link);
        await symlink(bad, link);
      }
      return info;
    };
    const audit = await openFileAudit({ file: join(link, "audit.jsonl"), keyFile, root: ROOT, folderStat: retarget });
    await audit.close();
    await access(join(good, "audit.jsonl"));
    await expect(access(join(bad, "audit.jsonl"))).rejects.toThrow();
  });
});
