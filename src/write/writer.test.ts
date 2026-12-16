import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountId, procPath } from "../resolver/fd.js";
import { LinuxResolver } from "../resolver/resolver.js";
import { LinuxWriter, type Approve, type Touched, type WriterOptions } from "./writer.js";

const linux = process.platform === "linux";
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const allow: Approve = () => Promise.resolve(undefined);
const strace = linux && existsSync("/usr/bin/strace");

describe.skipIf(!linux)("writer on Linux", () => {
  let base: string;
  let root: string;
  let writer: LinuxWriter | undefined;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "writer-")));
    root = join(base, "vault");
    await mkdir(join(root, "notes", "sub"), { recursive: true });
    await writeFile(join(root, "notes", "a.md"), "alpha");
    await writeFile(join(root, "notes", "sub", "b.md"), "beta");
  });

  afterEach(async () => {
    await writer?.close();
    writer = undefined;
    await rm(base, { recursive: true, force: true });
  });

  async function make(options: WriterOptions = {}): Promise<LinuxWriter> {
    writer = await LinuxWriter.create(root, options);
    return writer;
  }

  const read = (rel: string): Promise<string> => readFile(join(root, rel), "utf8");
  const temps = async (rel: string): Promise<string[]> =>
    (await readdir(join(root, rel))).filter((name) => name.startsWith(".gvm-"));

  /** The vault as path -> content (folders end in "/"); symlinks as "-> target". */
  async function tree(dir = root, prefix = ""): Promise<Record<string, string>> {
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

  it("PRD-001.R34: create writes a new file atomically, makes missing folders and returns its revision", async () => {
    const w = await make();
    expect(await w.create("new/deep/n.md", bytes("hi"))).toEqual({ ok: true, revision: sha("hi") });
    expect(await read("new/deep/n.md")).toBe("hi");
    expect((await stat(join(root, "new/deep/n.md"))).nlink).toBe(1);
    expect(await temps("new/deep")).toEqual([]);
  });

  it("PRD-001.R34: create refuses, unchanged, when anything exists at the path", async () => {
    await symlink("a.md", join(root, "notes", "link.md"));
    await symlink("absent.md", join(root, "notes", "dangling.md"));
    const w = await make();
    const before = await tree();
    for (const rel of ["notes/a.md", "notes", "notes/sub", "notes/link.md", "notes/dangling.md"]) {
      expect(await w.create(rel, bytes("overwrite"))).toEqual({ ok: false, reason: "exists" });
    }
    expect(await tree()).toEqual(before);
  });

  it("PRD-001.R36: update replaces the bytes only at the caller's revision, keeping the file's mode", async () => {
    await chmod(join(root, "notes", "a.md"), 0o640);
    const w = await make();
    const stale = await w.update("notes/a.md", sha("other"), 100, () => bytes("x"));
    expect(stale).toEqual({ ok: false, reason: "conflict" });
    expect(await read("notes/a.md")).toBe("alpha");
    const done = await w.update("notes/a.md", sha("alpha"), 100, (current) => bytes(`${new TextDecoder().decode(current)}!`));
    expect(done).toEqual({ ok: true, revision: sha("alpha!") });
    expect(await read("notes/a.md")).toBe("alpha!");
    expect((await stat(join(root, "notes", "a.md"))).mode & 0o777).toBe(0o640);
    expect(await w.update("notes/a.md", sha("alpha!"), 100, () => "absent")).toEqual({
      ok: false,
      reason: "refused",
      refusal: "absent",
    });
    expect(await w.update("notes/a.md", sha("alpha!"), 3, () => bytes("x"))).toEqual({ ok: false, reason: "too-large" });
    expect(await w.update("notes/a.md", sha("alpha!"), 100, () => bytes("x".repeat(101)))).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(await temps("notes")).toEqual([]);
  });

  it("PRD-001.R36: a change between the revision check and the rename refuses, leaving the other writer's bytes", async () => {
    const w = await make({
      hooks: {
        beforeRecheck: () => writeFile(join(root, "notes", "a.md"), "theirs"),
      },
    });
    expect(await w.update("notes/a.md", sha("alpha"), 100, () => bytes("mine"))).toEqual({
      ok: false,
      reason: "conflict",
    });
    expect(await read("notes/a.md")).toBe("theirs");
    expect(await temps("notes")).toEqual([]);
  });

  it("ADR-002: a failure between link and unlink leaves the new file with two links, which reads deny", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let linked = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      linked = resolve;
    });
    const w = await make({
      hooks: {
        afterLink: () => {
          linked();
          return held;
        },
      },
    });
    const resolver = await LinuxResolver.create(root);
    try {
      const pending = w.create("notes/n.md", bytes("new"));
      await reached;
      expect((await stat(join(root, "notes", "n.md"))).nlink).toBe(2);
      expect(await resolver.openStatus("notes/n.md", 100)).toEqual({ ok: false, reason: "special" });
      release();
      expect(await pending).toEqual({ ok: true, revision: sha("new") });
      expect((await stat(join(root, "notes", "n.md"))).nlink).toBe(1);
      expect((await resolver.openStatus("notes/n.md", 100)).ok).toBe(true);
    } finally {
      await resolver.close();
    }
  });

  it("PRD-001.R58: move renames a file and a folder, making missing target folders", async () => {
    const w = await make();
    expect(await w.move("notes/a.md", "notes/renamed.md", allow)).toEqual({ ok: true });
    expect(await w.move("notes/sub", "archive/2026/sub", allow)).toEqual({ ok: true });
    expect(await tree()).toEqual({
      "archive/": "",
      "archive/2026/": "",
      "archive/2026/sub/": "",
      "archive/2026/sub/b.md": "beta",
      "notes/": "",
      "notes/renamed.md": "alpha",
    });
  });

  it("PRD-001.R58: move refuses, both paths unchanged, when anything exists at the target", async () => {
    await mkdir(join(root, "empty"));
    await writeFile(join(root, "notes", "c.md"), "gamma");
    await symlink("absent.md", join(root, "notes", "dangling.md"));
    const w = await make();
    const before = await tree();
    for (const [from, to] of [
      ["notes/a.md", "notes/c.md"],
      ["notes/a.md", "notes/dangling.md"],
      ["notes/a.md", "empty"],
      ["notes/sub", "empty"],
      ["notes/sub", "notes/c.md"],
    ] as const) {
      expect(await w.move(from, to, allow)).toEqual({ ok: false, reason: "exists" });
    }
    expect(await tree()).toEqual(before);
  });

  it("PRD-001.R58: a refused approval changes nothing and makes no folder", async () => {
    const w = await make();
    const seen: Touched[] = [];
    const deny: Approve = (touched) => {
      seen.push(touched);
      return Promise.resolve("outside-grant");
    };
    const before = await tree();
    expect(await w.move("notes", "else/where", deny)).toEqual({ ok: false, reason: "refused", refusal: "outside-grant" });
    expect(await w.trash("notes/a.md", deny)).toEqual({ ok: false, reason: "refused", refusal: "outside-grant" });
    expect(await tree()).toEqual(before);
    expect(seen).toEqual([
      {
        kind: "folder",
        entries: [
          { rel: "a.md", kind: "file" },
          { rel: "sub", kind: "folder" },
          { rel: "sub/b.md", kind: "file" },
        ],
      },
      { kind: "file", entries: [] },
    ]);
  });

  it("PRD-001.R59: trash moves a file or folder under .trash/<UTC time>-<random>/<path>, keeping its content", async () => {
    const w = await make();
    const when = new Date("2026-12-16T10:20:30.456Z");
    const file = await w.trash("notes/a.md", allow, when);
    const folder = await w.trash("notes/sub", allow, when);
    if (!file.ok || !folder.ok) throw new Error("expected both in the trash");
    expect(file.trash).toMatch(/^\.trash\/20261216T102030Z-[0-9a-f]{8}\/notes\/a\.md$/u);
    expect(folder.trash).toMatch(/^\.trash\/20261216T102030Z-[0-9a-f]{8}\/notes\/sub$/u);
    expect(file.trash.split("/")[1]).not.toBe(folder.trash.split("/")[1]);
    expect(await read(file.trash)).toBe("alpha");
    expect(await read(`${folder.trash}/b.md`)).toBe("beta");
    expect(await readdir(join(root, "notes"))).toEqual([]);
  });

  it("PRD-001.R37: symlinks, hard links and special files at any segment or target are refused, unchanged", async () => {
    await symlink(join(root, "notes"), join(root, "linked"));
    await symlink("a.md", join(root, "notes", "link.md"));
    await link(join(root, "notes", "sub", "b.md"), join(root, "notes", "hard.md"));
    execFileSync("mkfifo", [join(root, "notes", "fifo.md")]);
    const w = await make();
    const before = await tree();
    const special = { ok: false, reason: "special" };
    expect(await w.create("linked/x.md", bytes("x"))).toEqual(special);
    for (const rel of ["linked/a.md", "notes/link.md", "notes/hard.md", "notes/fifo.md"]) {
      expect(await w.update(rel, sha("alpha"), 100, () => bytes("x"))).toEqual(special);
      expect(await w.move(rel, "moved.md", allow)).toEqual(special);
      expect(await w.trash(rel, allow)).toEqual(special);
    }
    expect(await w.move("notes/a.md", "linked/b.md", allow)).toEqual(special);
    expect(await w.move("notes", "moved", allow)).toEqual(special);
    expect(await w.trash("notes", allow)).toEqual(special);
    expect(await tree()).toEqual(before);
  });

  it("PRD-001.R37: a folder or target on another mount (mnt_id) is refused, unchanged", async () => {
    const other = new Set([join(root, "notes", "sub"), join(root, "notes", "a.md")]);
    const mountOf = async (handle: FileHandle): Promise<string> =>
      other.has(await readlink(procPath(handle))) ? "other" : mountId(handle);
    await writeFile(join(root, "top.md"), "top");
    const w = await make({ hooks: { mountOf } });
    const before = await tree();
    const special = { ok: false, reason: "special" };
    expect(await w.create("notes/sub/x.md", bytes("x"))).toEqual(special);
    expect(await w.update("notes/a.md", sha("alpha"), 100, () => bytes("x"))).toEqual(special);
    expect(await w.move("notes/a.md", "moved.md", allow)).toEqual(special);
    expect(await w.move("notes/sub", "moved", allow)).toEqual(special);
    expect(await w.move("top.md", "notes/sub/top.md", allow)).toEqual(special);
    expect(await w.trash("notes", allow)).toEqual(special);
    expect(await tree()).toEqual(before);
  });

  it("PRD-001.R37: reads the mount id from /proc/self/fdinfo", async () => {
    const handle = await open(root, "r");
    try {
      expect(await mountId(handle)).toMatch(/^\d+$/u);
    } finally {
      await handle.close();
    }
  });

  it("ADR-002: startup fails without a GNU mv that refuses to replace", async () => {
    await expect(LinuxWriter.create(root, { mv: ["/nonexistent/mv", "/bin/true"] })).rejects.toThrow(
      "writes need GNU coreutils mv with --update=none-fail",
    );
  });

  it.skipIf(!strace)("ADR-002: mv --update=none-fail refuses with renameat2(RENAME_NOREPLACE)", async () => {
    await writeFile(join(root, "notes", "c.md"), "gamma");
    const log = join(base, "strace.log");
    let status = 0;
    try {
      execFileSync(
        "/usr/bin/strace",
        ["-f", "-o", log, "-e", "trace=renameat2", "mv", "--update=none-fail", "-T", join(root, "notes", "a.md"), join(root, "notes", "c.md")],
        { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: "ignore" },
      );
    } catch (error) {
      status = (error as { status: number }).status;
    }
    expect(status).toBe(1);
    expect(await readFile(log, "utf8")).toMatch(/renameat2\(.*RENAME_NOREPLACE\) = -1 EEXIST/u);
    expect(await read("notes/c.md")).toBe("gamma");
  });
});
