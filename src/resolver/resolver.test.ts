import { execFileSync } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, symlink, utimes, writeFile, type FileHandle } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REFUSED_SEGMENT_RULES } from "./fd.js";
import { LinuxResolver, readChecked, segmentsOf, validSegment, type WalkEntry } from "./resolver.js";
import { fsCallsDuring } from "./testing.js";
import { EXT4, heldPaths, V9FS, wsl2RootType } from "../fs/testing.js";

vi.mock("node:fs/promises", async (actual) => (await import("./testing.js")).recordingFsPromises(await actual()));

const linux = process.platform === "linux";

describe.skipIf(linux)("resolver off Linux", () => {
  it("PRD-001.R1: refuses to start on an unsupported platform", async () => {
    await expect(LinuxResolver.create(tmpdir())).rejects.toThrow("unsupported platform");
  });
});

/** Per rule: names it refuses, and near misses every rule accepts (ADR-004 Breaks 5). */
const SEGMENT_CASES: [keyof typeof REFUSED_SEGMENT_RULES, string[], string[]][] = [
  ["dotDotPrefix", ["..namedfork", "..x.md", "..."], [".hidden", "a..b.md"]],
  ["stream", ["a:b.md", "note.md:Zone.Identifier", ":"], ["a-b.md"]],
  ["trailingDotOrSpace", ["note.", "note ", "note.md.", "x.md "], ["note.md", " lead.md"]],
  [
    "reservedDevice",
    ["CON", "con", "Nul.md", "nul.tar.gz", "PRN", "AUX.txt", "COM0", "com9.md", "LPT0", "lpt9.log", "COM¹", "LPT².md", "com³", "NUL.a\u2028b", "CON.\u2029md"],
    ["CONTACTS.md", "console.md", "nul-notes.md", "COM10.md", "LPT.md", "NULL", "aux-notes.md"],
  ],
  ["shortName", ["PROGRA~1", "NOTES~1.MD", "ab~12.txt", "~1", "A~1.B", "x1~"], ["~tmp.md", "notes~.md", "LONGNAME~1.md", "AB~1.markdown", "a.b~1"]],
];

describe("TASK-006 AC-2 (PRD-001.R2): segments refused on every platform", () => {
  it.each(SEGMENT_CASES)("TASK-006 AC-2: the %s rule refuses its names and accepts near misses", (rule, refused, accepted) => {
    for (const name of refused) {
      expect(REFUSED_SEGMENT_RULES[rule].test(name), name).toBe(true);
      expect(validSegment(name), name).toBe(false);
      expect(segmentsOf(`notes/${name}`), name).toBeUndefined();
      expect(segmentsOf(`${name}/x.md`), name).toBeUndefined();
    }
    for (const name of accepted) {
      expect(validSegment(name), name).toBe(true);
      expect(segmentsOf(`notes/${name}`), name).toEqual(["notes", name]);
    }
  });
});

describe("TASK-012 AC-6 (PRD-001.R2): device stems Win32 still reads as devices", () => {
  it("TASK-012 AC-6: a device stem with spaces before the dot, CONIN$ and CONOUT$ refuse", () => {
    for (const name of ["NUL .md", "con  .txt", "COM1 .md", "LPT² .log", "CONIN$", "conin$.md", "CONOUT$", "Conout$ .txt"]) {
      expect(REFUSED_SEGMENT_RULES.reservedDevice.test(name), name).toBe(true);
      expect(validSegment(name), name).toBe(false);
      expect(segmentsOf(`notes/${name}/x.md`), name).toBeUndefined();
    }
    for (const name of ["NUL x.md", "CONIN.md", "CONIN$x.md", "conout.md", "CON-IN$.md"]) expect(validSegment(name), name).toBe(true);
  });
});

describe.skipIf(!linux)("resolver on Linux", () => {
  let base: string;
  let root: string;
  let outside: string;
  let resolver: LinuxResolver | undefined;
  let server: Server | undefined;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "resolver-")));
    root = join(base, "vault");
    outside = join(base, "outside");
    await mkdir(join(root, "a", "b"), { recursive: true });
    await mkdir(outside);
    await writeFile(join(root, "note.md"), "hello");
    await writeFile(join(root, "a", "b", "deep.md"), "deep");
    await writeFile(join(outside, "deep.md"), "secret");
    await mkdir(join(outside, "b"));
    await writeFile(join(outside, "b", "deep.md"), "secret");
  });

  afterEach(async () => {
    await resolver?.close();
    resolver = undefined;
    server?.close();
    server = undefined;
    await rm(base, { recursive: true, force: true });
  });

  async function make(hooks = {}): Promise<LinuxResolver> {
    resolver = await LinuxResolver.create(root, hooks);
    return resolver;
  }

  it("TASK-026 AC-2: a 1900-level folder chain walks fast, deeper than 32 segments as special, holding at most 32 folders", async () => {
    // 1900 levels keep the deepest absolute path under PATH_MAX for a temp root of up to about 280 bytes.
    const chain = Array.from({ length: 1900 }, () => "d");
    await mkdir(join(root, ...chain), { recursive: true });
    await writeFile(join(root, ...chain.slice(0, 9), "ten.md"), "10");
    await writeFile(join(root, ...chain.slice(0, 31), "edge.md"), "32");
    await writeFile(join(root, ...chain.slice(0, 32), "x.md"), "33");
    await writeFile(join(root, ...chain, "bottom.md"), "1901");
    const r = await make();
    const fds = async (): Promise<number> => (await readdir("/proc/self/fd")).length;
    const idle = await fds();
    let most = idle;
    const entries: WalkEntry[] = [];
    const started = performance.now();
    for await (const entry of r.entries(() => false)) {
      entries.push(entry);
      most = Math.max(most, await fds());
    }
    // Generous: the nested-generator walk this replaced took seconds per few thousand levels.
    expect(performance.now() - started).toBeLessThan(5000);
    const at = (depth: number, leaf: string): string => [...chain.slice(0, depth - 1), leaf].join("/");
    expect(entries).toEqual([
      { rel: at(33, "d"), kind: "special" },
      { rel: at(33, "x.md"), kind: "special" },
      { rel: at(32, "edge.md"), kind: "file" },
      { rel: at(10, "ten.md"), kind: "file" },
      { rel: "a/b/deep.md", kind: "file" },
      { rel: "note.md", kind: "file" },
    ].sort((x, y) => (x.rel < y.rel ? -1 : 1)));
    expect(most - idle).toBeLessThanOrEqual(32 + 1);
    expect(await fds()).toBe(idle);
    expect(await r.openStatus(at(33, "x.md"), 10)).toEqual({ ok: false, reason: "outside-root" });
    expect((await r.openStatus(at(32, "edge.md"), 10)).ok).toBe(true);
  });

  it("TASK-005 AC-3 (PRD-001.R9): under WSL 2 the root type is judged on the held descriptor, closed when refused", async () => {
    const refused = wsl2RootType([V9FS]);
    await expect(LinuxResolver.create(root, {}, refused.rootType)).rejects.toThrow(
      `root: filesystem type 0x1021997 is not supported under WSL; keep the vault in the distro's own ext4, btrfs or xfs filesystem (README "Platforms")`,
    );
    expect(refused.calls).toEqual([{ path: expect.stringMatching(/^\/proc\/self\/fd\/\d+$/u) as unknown, held: root }]);
    expect(await heldPaths()).not.toContain(root);
    const allowed = wsl2RootType([EXT4]);
    resolver = await LinuxResolver.create(root, {}, allowed.rootType);
    expect(allowed.calls).toHaveLength(1);
    expect(await heldPaths()).toContain(root);
  });

  it("PRD-001.R1: opens a regular file beneath the root and returns its bytes", async () => {
    const r = await make();
    const file = await r.open("a/b/deep.md", 100);
    expect(file?.rel).toBe("a/b/deep.md");
    expect(new TextDecoder().decode(file?.bytes)).toBe("deep");
    expect(await r.openStatus("absent.md", 100)).toEqual({ ok: false, reason: "missing" });
    expect(await r.openStatus("a/b", 100)).toEqual({ ok: false, reason: "missing" });
    expect(await r.openStatus("note.md/x", 100)).toEqual({ ok: false, reason: "missing" });
  });

  it("ADR-003 AC-19: an opened file carries the nanosecond stat of the descriptor its bytes came from", async () => {
    const r = await make();
    const file = await r.open("a/b/deep.md", 100);
    const { dev, ino, size, mtimeNs, ctimeNs } = await lstat(join(root, "a", "b", "deep.md"), { bigint: true });
    expect(file?.stat).toEqual({ dev, ino, size, mtimeNs, ctimeNs });
  });

  it.each(["../outside/deep.md", "a/../note.md", "/etc/passwd", "./note.md", "a//b/deep.md", "", "a\\b", "note.md\0", "a/b/"])(
    "PRD-001.R2: rejects the path %j",
    async (rel) => {
      const r = await make();
      expect(await r.openStatus(rel, 100)).toEqual({ ok: false, reason: "outside-root" });
    },
  );

  it("PRD-001.R2: rejects a path that is not NFC", async () => {
    await writeFile(join(root, "café.md"), "x");
    const r = await make();
    expect(await r.open("café.md", 100)).toBeUndefined();
  });

  it("PRD-001.R3: denies a symlink as the last component, even to a file inside the root", async () => {
    await symlink(join(root, "note.md"), join(root, "inside.md"));
    await symlink(join(outside, "deep.md"), join(root, "out.md"));
    const r = await make();
    expect(await r.openStatus("inside.md", 100)).toEqual({ ok: false, reason: "special" });
    expect(await r.openStatus("out.md", 100)).toEqual({ ok: false, reason: "special" });
  });

  it("PRD-001.R2: denies a symlink in an intermediate component", async () => {
    await symlink(outside, join(root, "link"));
    await symlink(join(root, "a"), join(root, "a2"));
    const r = await make();
    expect(await r.openStatus("link/deep.md", 100)).toEqual({ ok: false, reason: "special" });
    expect(await r.openStatus("a2/b/deep.md", 100)).toEqual({ ok: false, reason: "special" });
  });

  it("PRD-001.R2: denies a folder swapped for a symlink between segments", async () => {
    const r = await make({
      afterSegment: async (_rel: string, depth: number) => {
        if (depth !== 0) return;
        await rename(join(root, "a", "b"), join(base, "moved-b"));
        await symlink(join(outside, "b"), join(root, "a", "b"));
      },
    });
    expect(await r.openStatus("a/b/deep.md", 100)).toEqual({ ok: false, reason: "special" });
  });

  it.each([
    ["renamed and replaced by a symlink", "swap"],
    ["moved out of the root", "escape"],
  ])("PRD-001.R2: denies a file reached through an opened folder %s", async (_name, mode) => {
    const r = await make({
      afterSegment: async (_rel: string, depth: number) => {
        if (depth !== 0) return;
        if (mode === "swap") {
          await rename(join(root, "a"), join(root, "a-old"));
          await symlink(outside, join(root, "a"));
        } else {
          await rename(join(root, "a"), join(base, "escaped"));
        }
      },
    });
    expect(await r.openStatus("a/b/deep.md", 100)).toEqual({ ok: false, reason: "outside-root" });
  });

  it("PRD-001.R3: denies a file with more than one hard link", async () => {
    await link(join(root, "note.md"), join(root, "twin.md"));
    const r = await make();
    expect(await r.openStatus("note.md", 100)).toEqual({ ok: false, reason: "special" });
    expect(await r.openStatus("twin.md", 100)).toEqual({ ok: false, reason: "special" });
  });

  it("PRD-001.R3: denies a FIFO without blocking", async () => {
    execFileSync("mkfifo", [join(root, "pipe.md")]);
    const r = await make();
    expect(await r.openStatus("pipe.md", 100)).toEqual({ ok: false, reason: "special" });
  });

  it("PRD-001.R3: denies a socket", async () => {
    const path = join(root, "sock.md");
    server = createServer();
    await new Promise<void>((resolve) => server?.listen(path, resolve));
    const r = await make();
    expect(await r.openStatus("sock.md", 100)).toEqual({ ok: false, reason: "special" });
  });

  it("PRD-001.R52: denies a file larger than maxBytes and serves one at the limit", async () => {
    const r = await make();
    expect(await r.openStatus("note.md", 4)).toEqual({ ok: false, reason: "too-large" });
    expect((await r.open("note.md", 5))?.bytes.length).toBe(5);
  });

  it("PRD-001.R1: walks regular files in path order without following symlinks or entering dot folders", async () => {
    await mkdir(join(root, ".hidden"));
    await writeFile(join(root, ".hidden", "x.md"), "x");
    await writeFile(join(root, ".dotfile.md"), "x");
    await writeFile(join(root, "a-c.md"), "x");
    await symlink(outside, join(root, "link"));
    await symlink(join(root, "note.md"), join(root, "ln.md"));
    execFileSync("mkfifo", [join(root, "pipe.md")]);
    const r = await make();
    const walked: string[] = [];
    for await (const rel of r.walk(() => false)) walked.push(rel);
    expect(walked).toEqual(["a-c.md", "a/b/deep.md", "note.md"]);

    const withDot: string[] = [];
    for await (const rel of r.walk((rel) => rel === ".hidden")) withDot.push(rel);
    expect(withDot).toEqual([".hidden/x.md", "a-c.md", "a/b/deep.md", "note.md"]);

    const entries: WalkEntry[] = [];
    for await (const entry of r.entries(() => false)) entries.push(entry);
    expect(entries.filter((e) => e.kind === "special").map((e) => e.rel)).toEqual(["link", "ln.md", "pipe.md"]);
  });

  it("TASK-027 AC-1 (PRD-001.R55): the walk does not enter a folder whose skeleton is a dot name", async () => {
    await mkdir(join(root, "\u200B.obsidian"));
    await writeFile(join(root, "\u200B.obsidian", "x.md"), "x");
    const r = await make();
    const walked: string[] = [];
    for await (const rel of r.walk(() => false)) walked.push(rel);
    expect(walked).toEqual(["a/b/deep.md", "note.md"]);
  });

  /** A handle on `rel` whose first `times` reads (a whole-file read takes two) first rewrite it in place: `text`, then a new mtime. */
  async function rewrittenOnRead(rel: string, text: string, times: number): Promise<FileHandle> {
    const handle = await open(join(root, rel), "r");
    let rewrites = 0;
    const read = handle.read.bind(handle);
    const wrapped = {
      fd: handle.fd,
      stat: handle.stat.bind(handle),
      close: handle.close.bind(handle),
      read: async (...args: Parameters<FileHandle["read"]>) => {
        if (rewrites < times) {
          rewrites += 1;
          await writeFile(join(root, rel), text);
          // A distinct mtime, whatever the kernel's timestamp granularity.
          const seconds = 1_000_000 + rewrites;
          await utimes(join(root, rel), seconds, seconds);
        }
        return read(...args);
      },
    };
    return wrapped as unknown as FileHandle;
  }

  it("ADR-003 review3 F2 (PRD-001.R4): a file rewritten in place during the read is read again, so its bytes match its stat", async () => {
    const path = join(root, "note.md");
    const handle = await rewrittenOnRead("note.md", "HELLO", 1);
    try {
      const status = await readChecked(handle, path, "note.md", 100);
      if (!status.ok) throw new Error(`expected a read, got ${status.reason}`);
      expect(new TextDecoder().decode(status.file.bytes)).toBe("HELLO");
      const now = await lstat(path, { bigint: true });
      expect(status.file.stat).toEqual({ dev: now.dev, ino: now.ino, size: now.size, mtimeNs: now.mtimeNs, ctimeNs: now.ctimeNs });
    } finally {
      await handle.close();
    }
  });

  it("ADR-003 review3 F2 (PRD-001.R4): a file that keeps changing while read is refused", async () => {
    const handle = await rewrittenOnRead("note.md", "HELLO", Infinity);
    try {
      expect(await readChecked(handle, join(root, "note.md"), "note.md", 100)).toEqual({ ok: false, reason: "unparseable" });
    } finally {
      await handle.close();
    }
  });

  it("TASK-040 AC-2 (PRD-001.R4): a file that grows during the read is read again at its new size, not refused as too large", async () => {
    const handle = await rewrittenOnRead("note.md", "HELLO, WORLD", 1);
    try {
      const status = await readChecked(handle, join(root, "note.md"), "note.md", 100);
      if (!status.ok) throw new Error(`expected a read, got ${status.reason}`);
      expect(new TextDecoder().decode(status.file.bytes)).toBe("HELLO, WORLD");
      expect(status.file.stat.size).toBe(12n);
    } finally {
      await handle.close();
    }
  });

  it("TASK-040 AC-2 (PRD-001.R4): a file that grows past the bound during the read is refused as too large", async () => {
    const handle = await rewrittenOnRead("note.md", "HELLO, WORLD", 1);
    try {
      expect(await readChecked(handle, join(root, "note.md"), "note.md", 8)).toEqual({ ok: false, reason: "too-large" });
    } finally {
      await handle.close();
    }
  });

  it("TASK-040 AC-3 (PRD-001.R4): a file that reads past a size its stat keeps reporting is refused, never cut to that size", async () => {
    await writeFile(join(root, "note.md"), "private: true\nhello");
    const handle = await open(join(root, "note.md"), "r");
    const stat = handle.stat.bind(handle);
    const stale = {
      fd: handle.fd,
      close: handle.close.bind(handle),
      read: handle.read.bind(handle),
      stat: async () => Object.assign(await stat({ bigint: true }), { size: 5n }),
    } as unknown as FileHandle;
    try {
      expect(await readChecked(stale, join(root, "note.md"), "note.md", 100)).toEqual({ ok: false, reason: "unparseable" });
    } finally {
      await handle.close();
    }
  });

  it("ADR-003 review3 F3 (PRD-001.R51): a name with a control character walks as special, never as a file", async () => {
    for (const name of ["tab\tname.md", "bell\u0007.md", "del\u007f.md", "nl\nx.md"]) await writeFile(join(root, "a", name), "x");
    const r = await make();
    const entries: WalkEntry[] = [];
    for await (const entry of r.entries(() => false)) entries.push(entry);
    expect(entries.filter((e) => e.kind === "file").map((e) => e.rel)).toEqual(["a/b/deep.md", "note.md"]);
    expect(entries.filter((e) => e.kind === "special")).toHaveLength(4);
  });

  it("TASK-006 AC-2 (PRD-001.R2): the walk skips an unadmitted fork like any dot entry and reports a refused or admitted fork name as special", async () => {
    await mkdir(join(root, "fork.md", "..namedfork"), { recursive: true });
    await writeFile(join(root, "fork.md", "..namedfork", "rsrc"), "fork");
    await writeFile(join(root, "a:b.md"), "x");
    const r = await make();
    const walked = async (includeDot: (rel: string) => boolean): Promise<WalkEntry[]> => {
      const entries: WalkEntry[] = [];
      for await (const entry of r.entries(includeDot)) entries.push(entry);
      return entries;
    };
    expect(await walked(() => false)).toEqual([
      { rel: "a/b/deep.md", kind: "file" },
      { rel: "a:b.md", kind: "special" },
      { rel: "note.md", kind: "file" },
    ]);
    expect(await walked((rel) => rel === "fork.md/..namedfork")).toEqual([
      { rel: "a/b/deep.md", kind: "file" },
      { rel: "a:b.md", kind: "special" },
      { rel: "fork.md/..namedfork", kind: "special" },
      { rel: "note.md", kind: "file" },
    ]);
  });

  it("TASK-006 AC-3 (ADR-004 F8): a read of the fork path under a real folder is refused before any segment is opened", async () => {
    await mkdir(join(root, "fork.md", "..namedfork"), { recursive: true });
    await writeFile(join(root, "fork.md", "..namedfork", "rsrc"), "fork");
    const r = await make();
    const { result, calls } = await fsCallsDuring(() => r.openStatus("fork.md/..namedfork/rsrc", 100));
    expect(result).toEqual({ ok: false, reason: "outside-root" });
    expect(calls).toEqual([]);
  });
});
