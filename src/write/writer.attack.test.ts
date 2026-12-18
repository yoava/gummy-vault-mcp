import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountId, procPath } from "../resolver/fd.js";
import { fsCallsDuring } from "../resolver/testing.js";
import { LinuxWriter, type Approve, type WriterOptions } from "./writer.js";

// Independent adversarial tests for the writer (ADR-002); writer.test.ts holds the author's own cases.

vi.mock("node:fs/promises", async (actual) => (await import("../resolver/testing.js")).recordingFsPromises(await actual()));

const linux = process.platform === "linux";
const strace = linux && existsSync("/usr/bin/strace");
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (data: Uint8Array): string => new TextDecoder().decode(data);
const allow: Approve = () => Promise.resolve(undefined);
const SPECIAL = { ok: false, reason: "special" };
const EXISTS = { ok: false, reason: "exists" };
const STAMP = /^\.trash\/\d{8}T\d{6}Z-[0-9a-f]{8}\//u;

/** The three edit modes of PRD-001.R36 as writer change functions. */
const MODES: Record<string, (current: Uint8Array) => Uint8Array | string> = {
  replace: () => bytes("replaced"),
  passage: (current) => {
    const text = decode(current);
    return text.split("lph").length === 2 ? bytes(text.replace("lph", "LPH")) : "passage-not-unique";
  },
  append: (current) => bytes(`${decode(current)}\nmore`),
};

describe.skipIf(!linux)("writer under attack on Linux", () => {
  let base: string;
  let root: string;
  let outside: string;
  let writer: LinuxWriter | undefined;
  let servers: Server[] = [];

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "writer-attack-")));
    root = join(base, "vault");
    outside = join(base, "outside");
    await mkdir(join(root, "notes", "sub"), { recursive: true });
    await writeFile(join(root, "notes", "a.md"), "alpha");
    await writeFile(join(root, "notes", "sub", "b.md"), "beta");
    await mkdir(join(outside, "notes", "sub"), { recursive: true });
    await writeFile(join(outside, "notes", "a.md"), "alpha");
    await writeFile(join(outside, "notes", "sub", "b.md"), "beta");
    await writeFile(join(outside, "secret.md"), "secret");
  });

  afterEach(async () => {
    await writer?.close();
    writer = undefined;
    for (const server of servers) server.close();
    servers = [];
    await rm(base, { recursive: true, force: true });
  });

  async function make(options: WriterOptions = {}): Promise<LinuxWriter> {
    await writer?.close();
    writer = await LinuxWriter.create(root, options);
    return writer;
  }

  const read = (rel: string): Promise<string> => readFile(join(root, rel), "utf8");

  /** Path -> content (folders end in "/", symlinks "-> target", FIFOs and sockets "special"), dot entries included. */
  async function tree(dir: string, prefix = ""): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name);
      const rel = `${prefix}${name}`;
      const info = await lstat(path);
      if (info.isSymbolicLink()) out[rel] = `-> ${await readlink(path)}`;
      else if (info.isDirectory()) Object.assign(out, { [`${rel}/`]: "" }, await tree(path, `${rel}/`));
      else if (info.isFile()) out[rel] = await readFile(path, "utf8");
      else out[rel] = "special";
    }
    return out;
  }

  const snapshot = async (): Promise<{ vault: Record<string, string>; outside: Record<string, string> }> => ({
    vault: await tree(root),
    outside: await tree(outside),
  });

  /** Every temporary writer name anywhere in the vault. */
  const temps = async (): Promise<string[]> =>
    Object.keys(await tree(root)).filter((rel) => rel.split("/").some((segment) => segment.startsWith(".gvm-")));

  async function socketAt(path: string): Promise<void> {
    const server = createServer();
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
  }

  /** A writer whose mount check runs `action` once, when the folder at `path` (absolute) is first opened after arming. */
  async function racer(): Promise<{ w: LinuxWriter; arm: (path: string, action: () => Promise<void>) => void }> {
    let trigger: { path: string; action: () => Promise<void> } | undefined;
    const mountOf = async (handle: FileHandle): Promise<string> => {
      const armed = trigger;
      if (armed !== undefined && (await readlink(procPath(handle))) === armed.path) {
        trigger = undefined;
        await armed.action();
      }
      return mountId(handle);
    };
    const w = await make({ hooks: { mountOf } });
    return {
      w,
      arm: (path, action) => {
        trigger = { path, action };
      },
    };
  }

  /** Renames the vault folder `rel` to `<rel>.orig` and leaves a symlink to `to` in its place. */
  const swapForSymlink = (rel: string, to: string) => async (): Promise<void> => {
    await rename(join(root, rel), join(root, `${rel}.orig`));
    await symlink(to, join(root, rel));
  };

  it("PRD-001.R37: a symlink at every walked segment or at the target refuses every write, nothing changes inside or outside", async () => {
    await mkdir(join(outside, "real", "x", "y"), { recursive: true });
    await writeFile(join(outside, "real", "x", "y", "t.md"), "alpha");
    const real = ["real", "x", "y", "t.md"];
    // l<i>/x/y/t.md: the segment at depth i is an absolute symlink to the same path outside the vault.
    for (let i = 0; i < 4; i++) {
      const segments = [`l${String(i)}`, "x", "y", "t.md"];
      await mkdir(join(root, ...segments.slice(0, i)), { recursive: true });
      await symlink(join(outside, ...real.slice(0, i + 1)), join(root, ...segments.slice(0, i + 1)));
    }
    const w = await make();
    const before = await snapshot();
    for (let i = 0; i < 4; i++) {
      const folder = `l${String(i)}/x/y`;
      const target = `${folder}/t.md`;
      const linked = [`l${String(i)}`, "x", "y", "t.md"].slice(0, i + 1).join("/");
      if (i < 3) {
        expect(await w.create(`${folder}/new.md`, bytes("x")), target).toEqual(SPECIAL);
        expect(await w.create(`${folder}/made/new.md`, bytes("x")), target).toEqual(SPECIAL);
        expect(await w.move("notes/a.md", `${folder}/moved.md`, allow), target).toEqual(SPECIAL);
        expect(await w.move("notes/sub", `${folder}/moved`, allow), target).toEqual(SPECIAL);
      } else {
        expect(await w.create(target, bytes("x")), target).toEqual(EXISTS);
        expect(await w.move("notes/a.md", target, allow), target).toEqual(EXISTS);
        expect(await w.move("notes/sub", target, allow), target).toEqual(EXISTS);
      }
      expect(await w.update(target, sha("alpha"), 100, () => bytes("x")), target).toEqual(SPECIAL);
      expect(await w.move(target, "moved.md", allow), target).toEqual(SPECIAL);
      expect(await w.trash(target, allow), target).toEqual(SPECIAL);
      expect(await w.move(linked, "moved", allow), linked).toEqual(SPECIAL);
      expect(await w.trash(linked, allow), linked).toEqual(SPECIAL);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("PRD-001.R59: a .trash that is a symlink (outside or inside) or a file refuses the delete; nothing lands anywhere", async () => {
    await mkdir(join(outside, "bin"));
    const w = await make();
    for (const prepare of [
      () => symlink(join(outside, "bin"), join(root, ".trash")),
      () => symlink("notes", join(root, ".trash")),
      () => writeFile(join(root, ".trash"), "not a folder"),
    ]) {
      await rm(join(root, ".trash"), { force: true });
      await prepare();
      const before = await snapshot();
      for (const rel of ["notes/a.md", "notes/sub", "notes/sub/b.md"]) {
        const result = await w.trash(rel, allow);
        expect(result.ok, rel).toBe(false);
      }
      expect(await snapshot()).toEqual(before);
    }
  });

  it("PRD-001.R58: a move onto a symlink to a folder inside or outside, or onto a dangling one pointing outside, is refused and never followed", async () => {
    await mkdir(join(root, "empty"));
    await symlink(join(root, "empty"), join(root, "to-inside"));
    await mkdir(join(outside, "drop"));
    await symlink(join(outside, "drop"), join(root, "to-outside"));
    await symlink(join(outside, "drop", "new.md"), join(root, "notes", "dangling-out.md"));
    const w = await make();
    const before = await snapshot();
    for (const from of ["notes/a.md", "notes/sub"]) {
      for (const to of ["to-inside", "to-outside", "notes/dangling-out.md"]) {
        expect(await w.move(from, to, allow), `${from} -> ${to}`).toEqual(EXISTS);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("PRD-001.R58: a move onto a non-empty folder, a hard link or itself is refused, both paths unchanged", async () => {
    await mkdir(join(root, "full"));
    await writeFile(join(root, "full", "f.md"), "full");
    await link(join(outside, "secret.md"), join(root, "hard.md"));
    const w = await make();
    const before = await snapshot();
    for (const [from, to] of [
      ["notes/a.md", "full"],
      ["notes/sub", "full"],
      ["notes/a.md", "hard.md"],
      ["notes/sub", "hard.md"],
      ["notes/a.md", "notes/a.md"],
      ["notes/sub", "notes/sub"],
      ["notes/a.md", "notes/sub/b.md"],
    ] as const) {
      expect(await w.move(from, to, allow), `${from} -> ${to}`).toEqual(EXISTS);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("PRD-001.R58: a target that appears after the writer's own existence check is still never replaced", async () => {
    // An mv wrapper writes the target just before the real mv runs: only mv's no-replace rename stands in the way.
    const wrapper = join(base, "mv-race");
    await writeFile(
      wrapper,
      '#!/bin/sh\nif [ "$2" = "--version" ]; then exec /usr/bin/mv "$@"; fi\nfor last; do :; done\nprintf theirs > "$last"\nexec /usr/bin/mv "$@"\n',
    );
    await chmod(wrapper, 0o755);
    const w = await make({ mv: [wrapper] });
    expect(await w.move("notes/a.md", "notes/c.md", allow)).toEqual(EXISTS);
    expect(await read("notes/c.md")).toBe("theirs");
    expect(await read("notes/a.md")).toBe("alpha");
    expect(await w.move("notes/sub", "moved", allow)).toEqual(EXISTS);
    expect(await read("moved")).toBe("theirs");
    expect(await read("notes/sub/b.md")).toBe("beta");
    expect(await w.trash("notes/a.md", allow)).toEqual(EXISTS);
    expect(await read("notes/a.md")).toBe("alpha");
  });

  it.skipIf(!strace)("ADR-002: the writer's move and delete rename with renameat2(RENAME_NOREPLACE) through the held folder fds", async () => {
    const log = join(base, "strace.log");
    const wrapper = join(base, "mv-strace");
    await writeFile(
      wrapper,
      `#!/bin/sh\nexec /usr/bin/strace -f -qq -o '${log}' -e trace=rename,renameat,renameat2 /usr/bin/mv "$@"\n`,
    );
    await chmod(wrapper, 0o755);
    const w = await make({ mv: [wrapper] });
    expect(await w.move("notes/a.md", "notes/moved.md", allow)).toEqual({ ok: true });
    const moved = await readFile(log, "utf8");
    expect(moved).toMatch(
      /renameat2\(AT_FDCWD, "\/proc\/self\/fd\/3\/a\.md", AT_FDCWD, "\/proc\/self\/fd\/4\/moved\.md", RENAME_NOREPLACE\) = 0/u,
    );
    expect(moved).not.toMatch(/\brename(at)?\(/u);
    const trashed = await w.trash("notes/sub", allow);
    expect(trashed.ok).toBe(true);
    const deleted = await readFile(log, "utf8");
    expect(deleted).toMatch(
      /renameat2\(AT_FDCWD, "\/proc\/self\/fd\/3\/sub", AT_FDCWD, "\/proc\/self\/fd\/4\/sub", RENAME_NOREPLACE\) = 0/u,
    );
    expect(deleted).not.toMatch(/\brename(at)?\(/u);
  });

  it("PRD-001.R37: a folder holding a hard link, FIFO, socket, symlink or unservable name is neither moved nor deleted", async () => {
    const holders = ["hard", "fifo", "socket", "symlink", "badname", "nfd"];
    for (const holder of holders) {
      await mkdir(join(root, holder, "inner"), { recursive: true });
      await writeFile(join(root, holder, "inner", "ok.md"), "ok");
    }
    await link(join(outside, "secret.md"), join(root, "hard", "inner", "h.md"));
    execFileSync("mkfifo", [join(root, "fifo", "inner", "f.md")]);
    await socketAt(join(root, "socket", "inner", "s.md"));
    await symlink(join(outside, "secret.md"), join(root, "symlink", "inner", "s.md"));
    await writeFile(join(root, "badname", "inner", "bad\\name.md"), "bad");
    await writeFile(join(root, "nfd", "inner", "café.md"), "nfd");
    const w = await make();
    const before = await snapshot();
    for (const holder of holders) {
      expect(await w.move(holder, `moved-${holder}`, allow), holder).toEqual(SPECIAL);
      expect(await w.trash(holder, allow), holder).toEqual(SPECIAL);
      expect(await w.trash(`${holder}/inner`, allow), holder).toEqual(SPECIAL);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("PRD-001.R34: create onto a FIFO, socket, outside hard link, symlinked folder or outside-pointing dangling symlink refuses, creating nothing anywhere", async () => {
    execFileSync("mkfifo", [join(root, "notes", "fifo.md")]);
    await socketAt(join(root, "notes", "sock.md"));
    await link(join(outside, "secret.md"), join(root, "notes", "hard.md"));
    await symlink(join(outside, "notes"), join(root, "notes", "dir-out"));
    await symlink(join(outside, "created.md"), join(root, "notes", "dangling-out.md"));
    const w = await make();
    const before = await snapshot();
    for (const rel of ["notes/fifo.md", "notes/sock.md", "notes/hard.md", "notes/dir-out", "notes/dangling-out.md"]) {
      expect(await w.create(rel, bytes("x")), rel).toEqual(EXISTS);
    }
    expect(await w.create("notes/dir-out/new.md", bytes("x"))).toEqual(SPECIAL);
    expect(await w.create("notes/dangling-out.md/new.md", bytes("x"))).toEqual(SPECIAL);
    expect(await snapshot()).toEqual(before);
  });

  it("PRD-001.R36: a stale or malformed revision refuses every edit mode before the change runs, nothing changed", async () => {
    const w = await make();
    const before = await snapshot();
    for (const [mode, change] of Object.entries(MODES)) {
      for (const stale of [sha("other"), sha("alpha").toUpperCase(), "", sha("alpha").slice(0, 63), `${sha("alpha")}\n`]) {
        let called = false;
        const result = await w.update("notes/a.md", stale, 100, (current) => {
          called = true;
          return change(current);
        });
        expect(result, `${mode} ${stale}`).toEqual({ ok: false, reason: "conflict" });
        expect(called, mode).toBe(false);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("PRD-001.R57: another writer's change during every edit mode refuses with a conflict, keeping their bytes", async () => {
    let theirs = "";
    const w = await make({ hooks: { beforeRecheck: () => writeFile(join(root, "notes", "a.md"), theirs) } });
    for (const mode of Object.keys(MODES)) {
      const change = MODES[mode];
      if (change === undefined) throw new Error(mode);
      await writeFile(join(root, "notes", "a.md"), "alpha");
      theirs = `theirs ${mode}`;
      expect(await w.update("notes/a.md", sha("alpha"), 100, change), mode).toEqual({ ok: false, reason: "conflict" });
      expect(await read("notes/a.md"), mode).toBe(theirs);
    }
    expect(await temps()).toEqual([]);
  });

  it("ADR-002: a target swapped for a symlink, hard link, FIFO or folder between check and rename is refused, nothing changes outside", async () => {
    const target = join(root, "notes", "a.md");
    const swaps: Record<string, { swap: () => Promise<void>; reason: string }> = {
      symlink: { swap: async () => { await rm(target); await symlink(join(outside, "notes", "a.md"), target); }, reason: "special" },
      hardlink: { swap: async () => { await rm(target); await link(join(outside, "notes", "a.md"), target); }, reason: "special" },
      fifo: { swap: async () => { await rm(target); execFileSync("mkfifo", [target]); }, reason: "special" },
      folder: { swap: async () => { await rm(target); await mkdir(target); }, reason: "missing" },
    };
    let current: (() => Promise<void>) | undefined;
    const w = await make({ hooks: { beforeRecheck: () => current?.() ?? Promise.resolve() } });
    for (const [kind, { swap, reason }] of Object.entries(swaps)) {
      await rm(target, { recursive: true, force: true });
      await writeFile(target, "alpha");
      current = swap;
      const outsideBefore = await tree(outside);
      expect(await w.update("notes/a.md", sha("alpha"), 100, () => bytes("mine")), kind).toEqual({ ok: false, reason });
      expect(await tree(outside), kind).toEqual(outsideBefore);
      expect(await temps(), kind).toEqual([]);
    }
  });

  it("ADR-002: a parent folder swapped for a symlink mid-update never writes through the symlink", async () => {
    const swap = swapForSymlink("notes", join(outside, "notes"));
    // Outside holds the same bytes at the same path, so following the symlink would pass the revision check.
    for (const point of ["walk", "recheck"] as const) {
      await rm(join(root, "notes"), { recursive: true, force: true });
      await rm(join(root, "notes.orig"), { recursive: true, force: true });
      await mkdir(join(root, "notes", "sub"), { recursive: true });
      await writeFile(join(root, "notes", "sub", "b.md"), "beta");
      let w: LinuxWriter;
      if (point === "walk") {
        const raced = await racer();
        raced.arm(join(root, "notes", "sub"), swap);
        w = raced.w;
      } else {
        w = await make({ hooks: { beforeRecheck: swap } });
      }
      const outsideBefore = await tree(outside);
      const result = await w.update("notes/sub/b.md", sha("beta"), 100, () => bytes("mine"));
      expect(await tree(outside), point).toEqual(outsideBefore);
      expect(await temps(), point).toEqual([]);
      if (result.ok) expect(await read("notes.orig/sub/b.md"), point).toBe("mine");
      else expect(await read("notes.orig/sub/b.md"), point).toBe("beta");
    }
  });

  // W2 (fix round): a held folder that no longer resolves to its path refuses at commit, so nothing lands in the moved folder either.
  it("ADR-002: a folder swapped for a symlink after the walk opened it refuses the create; nothing lands outside or in the moved folder", async () => {
    const { w, arm } = await racer();
    arm(join(root, "notes", "sub"), swapForSymlink("notes", join(outside, "notes")));
    const outsideBefore = await tree(outside);
    expect(await w.create("notes/sub/new.md", bytes("x"))).toEqual({ ok: false, reason: "missing" });
    expect(await tree(outside)).toEqual(outsideBefore);
    expect(existsSync(join(root, "notes.orig", "sub", "new.md"))).toBe(false);
    expect(await temps()).toEqual([]);
  });

  it("ADR-002: a folder swapped for a symlink before the walk reaches it refuses the create; nothing lands outside", async () => {
    const { w, arm } = await racer();
    arm(join(root, "notes"), swapForSymlink("notes/sub", join(outside, "notes", "sub")));
    const outsideBefore = await tree(outside);
    expect(await w.create("notes/sub/new.md", bytes("x"))).toEqual(SPECIAL);
    expect(await tree(outside)).toEqual(outsideBefore);
    expect(await temps()).toEqual([]);
  });

  // W2 (fix round): the held folders are re-verified before mv, so a swapped source or target folder refuses the move.
  it("ADR-002: source and target folders swapped for symlinks after the walk refuse the move; nothing moves anywhere", async () => {
    await mkdir(join(root, "dest", "sub"), { recursive: true });
    await mkdir(join(outside, "dest", "sub"), { recursive: true });
    const { w, arm } = await racer();
    arm(join(root, "notes", "sub"), swapForSymlink("notes", join(outside, "notes")));
    let outsideBefore = await tree(outside);
    expect(await w.move("notes/sub/b.md", "archive/b.md", allow)).toEqual({ ok: false, reason: "missing" });
    expect(await tree(outside)).toEqual(outsideBefore);
    expect(existsSync(join(root, "archive"))).toBe(false);
    expect(await read("notes.orig/sub/b.md")).toBe("beta");

    arm(join(root, "dest", "sub"), swapForSymlink("dest", join(outside, "dest")));
    outsideBefore = await tree(outside);
    expect(await w.move("notes.orig/a.md", "dest/sub/a.md", allow)).toEqual({ ok: false, reason: "missing" });
    expect(await tree(outside)).toEqual(outsideBefore);
    expect(existsSync(join(root, "dest.orig", "sub", "a.md"))).toBe(false);
    expect(await read("notes.orig/a.md")).toBe("alpha");
  });

  // W2 (fix round): the held .trash is re-verified before mv, so a swapped one refuses the delete and its per-call folder is removed.
  it("ADR-002: a .trash swapped for a symlink after it was opened refuses the delete; nothing lands anywhere", async () => {
    await mkdir(join(root, ".trash"));
    await mkdir(join(outside, "bin"));
    const { w, arm } = await racer();
    arm(join(root, ".trash"), swapForSymlink(".trash", join(outside, "bin")));
    expect(await w.trash("notes/a.md", allow)).toEqual({ ok: false, reason: "missing" });
    expect(await readdir(join(outside, "bin"))).toEqual([]);
    expect(await readdir(join(root, ".trash.orig"))).toEqual([]);
    expect(await read("notes/a.md")).toBe("alpha");
  });

  it("PRD-001.R59: deleting a nested folder lands it intact in .trash, same inodes, and removes the source", async () => {
    const proj = join(root, "deep", "er", "proj");
    await mkdir(join(proj, "x", "y"), { recursive: true });
    await mkdir(join(proj, "empty"));
    await writeFile(join(proj, "a.md"), "1");
    await writeFile(join(proj, "x", "y", "z.md"), "2");
    await writeFile(join(proj, "x", "y", "w.md"), "3");
    await writeFile(join(proj, "x", ".hidden.md"), "4");
    const inode = (await stat(join(proj, "x", "y", "z.md"))).ino;
    const subtree = await tree(proj);
    const rest = Object.fromEntries(
      Object.entries(await tree(root)).filter(([rel]) => !rel.startsWith("deep/er/proj/")),
    );
    const w = await make();
    const result = await w.trash("deep/er/proj", allow);
    if (!result.ok) throw new Error(`expected the delete to land: ${result.reason}`);
    expect(result.trash).toMatch(/^\.trash\/\d{8}T\d{6}Z-[0-9a-f]{8}\/deep\/er\/proj$/u);
    expect(await tree(join(root, result.trash))).toEqual(subtree);
    expect((await stat(join(root, result.trash, "x", "y", "z.md"))).ino).toBe(inode);
    expect(existsSync(proj)).toBe(false);
    expect(await readdir(join(root, "deep", "er"))).toEqual([]);
    const after = Object.fromEntries(Object.entries(await tree(root)).filter(([rel]) => !rel.startsWith(".trash/")));
    expect(after).toEqual(rest);
  });

  it("PRD-001.R38: two deletes of the same path at the same instant are both kept and each can be restored", async () => {
    const when = new Date("2026-12-16T10:20:30.000Z");
    const w = await make();
    await mkdir(join(root, "notes", "f"));
    await writeFile(join(root, "notes", "f", "x.md"), "one");
    const kept: string[] = [];
    for (const [rel, path, content] of [
      ["notes/a.md", "notes/a.md", "alpha 2"],
      ["notes/f", "notes/f/x.md", "two"],
    ] as const) {
      const first = await w.trash(rel, allow, when);
      await mkdir(join(root, "notes", "f"), { recursive: true });
      await writeFile(join(root, path), content);
      const second = await w.trash(rel, allow, when);
      if (!first.ok || !second.ok) throw new Error("expected both deletes to land");
      expect(first.trash).not.toBe(second.trash);
      kept.push(first.trash, second.trash);
    }
    expect(await read(kept[0] ?? "")).toBe("alpha");
    expect(await read(kept[1] ?? "")).toBe("alpha 2");
    expect(await read(`${kept[2] ?? ""}/x.md`)).toBe("one");
    expect(await read(`${kept[3] ?? ""}/x.md`)).toBe("two");
    expect(await readdir(join(root, ".trash"))).toHaveLength(4);
    await rm(join(root, "notes", "f"), { recursive: true, force: true });
    expect(await w.move(kept[0] ?? "", "notes/a.md", allow)).toEqual({ ok: true });
    expect(await w.move(kept[3] ?? "", "notes/f", allow)).toEqual({ ok: true });
    expect(await read("notes/a.md")).toBe("alpha");
    expect(await read("notes/f/x.md")).toBe("two");
  });

  it("ADR-002: no temporary file is left after any failed create or update", async () => {
    let fail: "link" | "recheck" | undefined;
    const injected = (): Promise<void> => Promise.reject(new Error("injected"));
    const w = await make({
      hooks: {
        afterLink: () => (fail === "link" ? injected() : Promise.resolve()),
        beforeRecheck: () => (fail === "recheck" ? injected() : Promise.resolve()),
      },
    });
    fail = "link";
    await expect(w.create("notes/n.md", bytes("n"))).rejects.toThrow("injected");
    expect((await stat(join(root, "notes", "n.md"))).nlink).toBe(1);
    expect(await temps()).toEqual([]);
    fail = "recheck";
    await expect(w.update("notes/a.md", sha("alpha"), 100, () => bytes("x"))).rejects.toThrow("injected");
    expect(await read("notes/a.md")).toBe("alpha");
    expect(await temps()).toEqual([]);
    fail = undefined;
    expect(await w.create("notes/a.md", bytes("x"))).toEqual(EXISTS);
    expect(await w.create("notes/sub", bytes("x"))).toEqual(EXISTS);
    expect(await w.update("notes/a.md", sha("alpha"), 100, () => bytes("x".repeat(101)))).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(await w.update("notes/a.md", sha("alpha"), 100, () => "refused")).toEqual({
      ok: false,
      reason: "refused",
      refusal: "refused",
    });
    expect(await temps()).toEqual([]);
  });

  it("PRD-001.R37: paths that leave the root or are not valid names are refused by every operation, nothing changed", async () => {
    const bad = [
      "",
      "/",
      "..",
      "../x.md",
      "/etc/x.md",
      "notes/../a.md",
      "notes//a.md",
      "./notes/a.md",
      "notes/./a.md",
      "notes/",
      "notes/a.md\0",
      "notes\\a.md",
      "notes/a�.md",
      "notes/café.md",
    ];
    const w = await make();
    const before = await snapshot();
    const outsideRoot = { ok: false, reason: "outside-root" };
    for (const rel of bad) {
      expect(await w.create(rel, bytes("x")), JSON.stringify(rel)).toEqual(outsideRoot);
      expect(await w.update(rel, sha("alpha"), 100, () => bytes("x")), JSON.stringify(rel)).toEqual(outsideRoot);
      expect(await w.move(rel, "x.md", allow), JSON.stringify(rel)).toEqual(outsideRoot);
      expect(await w.move("notes/a.md", rel, allow), JSON.stringify(rel)).toEqual(outsideRoot);
      expect(await w.trash(rel, allow), JSON.stringify(rel)).toEqual(outsideRoot);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("TASK-006 AC-3 (ADR-004 F8): a create at, and a move from or to, the fork path under a real folder are refused before any segment is opened", async () => {
    await mkdir(join(root, "fork.md", "..namedfork"), { recursive: true });
    await writeFile(join(root, "fork.md", "..namedfork", "rsrc"), "fork");
    const w = await make();
    const before = await snapshot();
    const fork = "fork.md/..namedfork/rsrc";
    for (const [label, write] of [
      ["create", () => w.create(fork, bytes("x"))],
      ["move from", () => w.move(fork, "moved.md", allow)],
      ["move to", () => w.move("notes/a.md", fork, allow)],
    ] as const) {
      const { result, calls } = await fsCallsDuring(write);
      expect(result, label).toEqual({ ok: false, reason: "outside-root" });
      expect(calls, label).toEqual([]);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("ADR-002: a move that mv rejects (folder into itself) leaves the vault unchanged, making no target folders", async () => {
    const w = await make();
    const before = await snapshot();
    await w.move("notes", "notes/sub/inner/notes", allow).catch(() => undefined);
    expect(await snapshot()).toEqual(before);
  });

  /** Approves a delete, then removes its source before the rename runs. */
  const vanishing: Approve = async () => {
    await rm(join(root, "notes", "a.md"));
    return undefined;
  };

  it("ADR-002: a delete whose source vanishes after approval reports it missing, not an untyped error", async () => {
    const w = await make();
    const result = await w.trash("notes/a.md", vanishing).catch((error: unknown) => error);
    expect(result).toEqual({ ok: false, reason: "missing" });
  });

  it("ADR-002: a delete whose source vanishes after approval leaves no per-call trash folder", async () => {
    const w = await make();
    await w.trash("notes/a.md", vanishing).catch(() => undefined);
    expect(Object.keys(await tree(root)).filter((rel) => STAMP.test(rel))).toEqual([]);
  });

  it.skip("ADR-002: a bind mount inside the vault is refused (skipped: unshare -rm is denied unprivileged on the Linux test host, apparmor_restrict_unprivileged_userns=1)", () => {
    // No unprivileged way to make a real bind mount on the test host; writer.test.ts covers the mnt_id check through the mountOf hook.
  });
});
