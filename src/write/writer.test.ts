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
  rename,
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
import { LinuxWriter, mvFailure, tempName, trashStamp, type Approve, type Touched, type WriterOptions } from "./writer.js";
import { EXT4, heldPaths, V9FS, wsl2RootType } from "../fs/testing.js";

const linux = process.platform === "linux";
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const allow: Approve = () => Promise.resolve(undefined);
const strace = linux && existsSync("/usr/bin/strace");
/** A path of exactly `length` bytes: 200-byte folders, then a last segment of `leaf` padded with "x" (TASK-026). */
const pathOf = (length: number, leaf = ".md"): string => {
  const folders = Math.floor((length - leaf.length - 1) / 201);
  return [...Array.from({ length: folders }, () => "d".repeat(200)), "x".repeat(length - 201 * folders - leaf.length) + leaf].join("/");
};
/** A path `depth` segments deep ending in `leaf`. */
const depthOf = (depth: number, leaf = "x.md"): string => [...Array.from({ length: depth - 1 }, () => "d"), leaf].join("/");

describe("TASK-026 AC-5: mv's failure message", () => {
  it("TASK-026 AC-5: only the message after the program name and the error text after the last ': ' map a failure", () => {
    expect(mvFailure("/usr/bin/mv: not replacing '/proc/self/fd/4/b.md'\n")).toBe("exists");
    expect(mvFailure("/usr/bin/mv: cannot stat '/proc/self/fd/3/a.md': No such file or directory\n")).toBe("missing");
    expect(mvFailure("mv: cannot move '/proc/self/fd/3/a' to '/proc/self/fd/4/b': No such file or directory")).toBe("missing");
    // GNU mv puts a name holding ' and no " in double quotes.
    expect(mvFailure(`/usr/bin/mv: cannot stat "/proc/self/fd/3/it's.md": No such file or directory\n`)).toBe("missing");
    expect(mvFailure(`mv: cannot move "/proc/self/fd/3/it's" to "/proc/self/fd/4/b's": No such file or directory`)).toBe("missing");
    // A caller's file name holding either phrase changes nothing.
    for (const stderr of [
      "/usr/bin/mv: cannot move '/proc/self/fd/3/not replacing' to '/proc/self/fd/4/b': Permission denied",
      "/usr/bin/mv: cannot move '/proc/self/fd/3/No such file or directory' to '/proc/self/fd/4/b': Permission denied",
      "/usr/bin/mv: cannot move '/proc/self/fd/3/a'\\'': No such file or directory' to '/proc/self/fd/4/b': Invalid argument",
      "/usr/bin/mv: cannot move '/proc/self/fd/3/a' to '/proc/self/fd/4/b': No such file or directory'",
      `/usr/bin/mv: cannot move '/proc/self/fd/3/a": No such file or directory' to '/proc/self/fd/4/b': Permission denied`,
      `/usr/bin/mv: cannot move "/proc/self/fd/3/it's: No such file or directory" to '/proc/self/fd/4/b': Invalid argument`,
      `/usr/bin/mv: cannot move '/proc/self/fd/3/a' to "/proc/self/fd/4/b's: No such file or directory"`,
      "No such file or directory",
      "",
    ]) {
      expect(mvFailure(stderr), stderr).toBeUndefined();
    }
  });
});

describe("TASK-026 AC-3: the trash stamp", () => {
  it("TASK-026 AC-3: a trash stamp is 25 bytes, so a delete's .trash/<stamp>/ prefix is the 33 bytes the served bound reserves", () => {
    for (const now of [new Date(0), new Date("2026-12-23T10:20:30.456Z"), new Date("9999-12-31T23:59:59.999Z")]) {
      const stamp = trashStamp(now);
      expect(stamp).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/u);
      expect(Buffer.byteLength(stamp)).toBe(25);
      expect(Buffer.byteLength(`.trash/${stamp}/`)).toBe(33);
    }
  });
});

describe("TASK-034 AC-1: the temporary name", () => {
  it("TASK-034 AC-1: it is hidden, unguessable and ends in the target's extension as spelled", () => {
    for (const [name, extension] of [["note.md", ".md"], ["a.b.MD", ".MD"], ["it's a note.canvas", ".canvas"], ["none", ""]] as const) {
      expect(tempName(name)).toMatch(new RegExp(`^\\.gvm-[0-9a-f]{16}${extension.replace(".", "\\.")}$`, "u"));
    }
    expect(tempName("note.md")).not.toBe(tempName("note.md"));
  });
});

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

  it("TASK-005 AC-3 (PRD-001.R9): under WSL 2 the root type is judged on the held descriptor, closed when refused", async () => {
    const refused = wsl2RootType([V9FS]);
    await expect(make({ rootType: refused.rootType })).rejects.toThrow(
      `root: filesystem type 0x1021997 is not supported under WSL; keep the vault in the distro's own ext4, btrfs or xfs filesystem (README "Platforms")`,
    );
    expect(refused.calls).toEqual([{ path: expect.stringMatching(/^\/proc\/self\/fd\/\d+$/u) as unknown, held: root }]);
    expect(await heldPaths()).not.toContain(root);
    const allowed = wsl2RootType([EXT4]);
    await make({ rootType: allowed.rootType });
    expect(allowed.calls).toHaveLength(1);
    expect(await heldPaths()).toContain(root);
  });

  const read = (rel: string): Promise<string> => readFile(join(root, rel), "utf8");
  const temps = async (rel: string): Promise<string[]> =>
    (await readdir(join(root, rel))).filter((name) => name.startsWith(".gvm-"));

  /** What this process holds open at or under the root. */
  const heldInRoot = async (): Promise<string[]> => (await heldPaths()).filter((path) => path === root || path.startsWith(`${root}/`)).sort();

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

  it("TASK-034 AC-1: create and update write their content only at the temporary path the policy judged", async () => {
    const judged: string[] = [];
    const written: string[] = [];
    const w = await make({
      hooks: {
        tempWritten: async (path) => {
          written.push(await readlink(path.slice(0, path.lastIndexOf("/"))), path.slice(path.lastIndexOf("/") + 1));
        },
      },
    });
    const approve = (temp: string): Promise<undefined> => {
      judged.push(join(root, temp));
      return Promise.resolve(undefined);
    };
    expect(await w.create("new/deep/n.md", bytes("one"), (_made, temp) => approve(temp))).toMatchObject({ ok: true });
    expect(await w.update("notes/a.md", sha("alpha"), 100, () => bytes("two"), () => undefined, approve)).toMatchObject({ ok: true });
    expect(judged).toHaveLength(2);
    expect([join(written[0] ?? "", written[1] ?? ""), join(written[2] ?? "", written[3] ?? "")]).toEqual(judged);
    for (const path of judged) expect(path).toMatch(/\/\.gvm-[0-9a-f]{16}\.md$/u);
  });

  it("TASK-034 AC-2: a refused temporary path writes nothing at all", async () => {
    const written: string[] = [];
    const w = await make({ hooks: { tempWritten: (path) => Promise.resolve(void written.push(path)) } });
    const before = await tree();
    const refuse = (): Promise<string> => Promise.resolve("no");
    const refused = { ok: false, reason: "refused", refusal: "no" };
    expect(await w.create("new/n.md", bytes("one"), refuse)).toEqual(refused);
    expect(await w.update("notes/a.md", sha("alpha"), 100, () => bytes("two"), () => undefined, refuse)).toEqual(refused);
    expect(written).toEqual([]);
    expect(await tree()).toEqual(before);
  });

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
        made: ["else"],
      },
      // TASK-022: a delete names its trash path before the approval, so the path judged is the path renamed to.
      { kind: "file", entries: [], made: [], trash: expect.stringMatching(/^\.trash\/\d{8}T\d{6}Z-[0-9a-f]{8}\/notes\/a\.md$/u) as unknown },
    ]);
  });

  it("ADR-003 AC-9: with hold, the approval gets each source file as read through the descriptor the writer held", async () => {
    const w = await make();
    const seen: Touched[] = [];
    const deny: Approve = (touched) => {
      seen.push(touched);
      return Promise.resolve("refused");
    };
    await w.move("notes", "else", deny, { hold: 4 });
    await w.trash("notes/sub/b.md", deny, undefined, { hold: 100 });
    await w.move("notes/a.md", "x.md", deny);
    const held = seen.map((touched) =>
      touched.held === undefined ? undefined : [...touched.held].map(([rel, status]) => [rel, status.ok ? status.file : status.reason]),
    );
    const file = (rel: string, text: string): unknown => ({
      rel,
      bytes: bytes(text),
      stat: expect.objectContaining({ size: BigInt(text.length) }) as unknown,
    });
    expect(held).toEqual([
      [
        ["notes/a.md", "too-large"],
        ["notes/sub/b.md", file("notes/sub/b.md", "beta")],
      ],
      [["notes/sub/b.md", file("notes/sub/b.md", "beta")]],
      undefined,
    ]);
  });

  it("ADR-003 review3 F6 (PRD-001.R52): a move or delete inspects at most maxEntries entries and maxHeldBytes held bytes", async () => {
    const w = await make();
    const asked: string[] = [];
    const deny: Approve = (touched) => {
      asked.push(touched.kind);
      return Promise.resolve("refused");
    };
    const before = await tree();
    // notes holds a.md, sub and sub/b.md: 3 entries, 9 bytes ("alpha", "beta").
    const tooLarge = { ok: false, reason: "too-large" };
    expect(await w.move("notes", "else", deny, { hold: 100, maxEntries: 2 })).toEqual(tooLarge);
    expect(await w.trash("notes", deny, undefined, { maxEntries: 2 })).toEqual(tooLarge);
    expect(await w.move("notes", "else", deny, { hold: 100, maxHeldBytes: 8 })).toEqual(tooLarge);
    expect(await w.trash("notes/a.md", deny, undefined, { hold: 100, maxHeldBytes: 4 })).toEqual(tooLarge);
    expect(asked).toEqual([]);
    const refused = { ok: false, reason: "refused", refusal: "refused" };
    expect(await w.move("notes", "else", deny, { hold: 100, maxEntries: 3, maxHeldBytes: 9 })).toEqual(refused);
    expect(await w.trash("notes/a.md", deny, undefined, { hold: 100, maxHeldBytes: 5 })).toEqual(refused);
    expect(asked).toEqual(["folder", "file"]);
    expect(await tree()).toEqual(before);
  });

  it("ADR-003 review3 F6 (PRD-001.R52): a move or delete runs the checkpoint before each inspected entry and stops when it throws", async () => {
    const w = await make();
    let calls = 0;
    const counting = { hold: 100, checkpoint: () => void (calls += 1) };
    expect(await w.move("notes", "else", () => Promise.resolve("refused"), counting)).toMatchObject({ ok: false });
    // The source itself, then a.md, sub and sub/b.md.
    expect(calls).toBe(4);
    let approved = false;
    const late = new Error("deadline");
    const stop = {
      hold: 100,
      checkpoint: () => {
        calls += 1;
        if (calls > 5) throw late;
      },
    };
    const approve: Approve = () => {
      approved = true;
      return Promise.resolve(undefined);
    };
    await expect(w.trash("notes", approve, undefined, stop)).rejects.toBe(late);
    expect(approved).toBe(false);
    expect(await read("notes/a.md")).toBe("alpha");
  });

  it("TASK-022 AC-2: trash names its destination to the approval before anything moves, and uses that path", async () => {
    const w = await make();
    const seen: (string | undefined)[] = [];
    const approve = (refusal?: string): Approve => async (touched) => {
      seen.push(touched.trash);
      expect(await read("notes/a.md")).toBe("alpha");
      return refusal;
    };
    expect(await w.trash("notes/a.md", approve("no"))).toEqual({ ok: false, reason: "refused", refusal: "no" });
    expect(await readdir(root)).not.toContain(".trash");
    const done = await w.trash("notes/a.md", approve());
    if (!done.ok) throw new Error("expected the file in the trash");
    expect(seen[1]).toBe(done.trash);
    expect(seen[0]).toMatch(/^\.trash\/\d{8}T\d{6}Z-[0-9a-f]{8}\/notes\/a\.md$/u);
    expect(seen[0]).not.toBe(seen[1]);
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

  it("PRD-001.R34: create asks approval for exactly the folders it would make, and makes none when refused", async () => {
    const w = await make();
    const asked: (readonly string[])[] = [];
    const deny = (made: readonly string[]): Promise<string> => {
      asked.push(made);
      return Promise.resolve("outside-grant");
    };
    const before = await tree();
    expect(await w.create("notes/x/y/n.md", bytes("n"), deny)).toEqual({ ok: false, reason: "refused", refusal: "outside-grant" });
    expect(await w.create("notes/n.md", bytes("n"), deny)).toEqual({ ok: false, reason: "refused", refusal: "outside-grant" });
    expect(asked).toEqual([["notes/x", "notes/x/y"], []]);
    expect(await tree()).toEqual(before);
  });

  it("ADR-002: a temporary file is private (0600) until its content is written, then gets the final mode", async () => {
    await chmod(join(root, "notes", "a.md"), 0o644);
    const modes: number[] = [];
    const w = await make({
      hooks: {
        tempWritten: async (path) => {
          modes.push((await stat(path)).mode & 0o777);
        },
      },
    });
    expect((await w.create("notes/n.md", bytes("n"))).ok).toBe(true);
    expect((await w.update("notes/a.md", sha("alpha"), 100, () => bytes("x"))).ok).toBe(true);
    expect(modes).toEqual([0o600, 0o600]);
    const umask = Number.parseInt(/^Umask:\s*([0-7]+)$/mu.exec(await readFile("/proc/self/status", "utf8"))?.[1] ?? "", 8);
    expect((await stat(join(root, "notes", "n.md"))).mode & 0o777).toBe(0o666 & ~umask);
    expect((await stat(join(root, "notes", "a.md"))).mode & 0o777).toBe(0o644);
  });

  it("ADR-002: a held folder moved away, or a source swapped, before the commit refuses; nothing lands anywhere", async () => {
    let race: (() => Promise<void>) | undefined;
    const w = await make({ hooks: { beforeCommit: () => race?.() ?? Promise.resolve() } });
    const away = async (): Promise<void> => {
      await rename(join(root, "notes"), join(root, "away"));
    };
    const back = async (): Promise<void> => {
      await rename(join(root, "away"), join(root, "notes"));
    };
    for (const [name, write] of [
      ["create", () => w.create("notes/n.md", bytes("n"))],
      ["update", () => w.update("notes/a.md", sha("alpha"), 100, () => bytes("x"))],
      ["move", () => w.move("notes/a.md", "moved.md", allow)],
      ["move into", () => w.move("moved-from.md", "notes/m.md", allow)],
      ["trash", () => w.trash("notes/a.md", allow)],
    ] as const) {
      await writeFile(join(root, "moved-from.md"), "m");
      const before = await tree();
      race = away;
      expect(await write(), name).toEqual({ ok: false, reason: "missing" });
      race = undefined;
      await back();
      expect(await tree(), name).toEqual(before);
    }
    race = async () => {
      await rename(join(root, "notes", "a.md"), join(root, "a.old"));
      await writeFile(join(root, "notes", "a.md"), "swapped");
    };
    expect(await w.move("notes/a.md", "moved.md", allow)).toEqual({ ok: false, reason: "missing" });
    expect(await w.trash("notes/a.md", allow)).toEqual({ ok: false, reason: "missing" });
    expect(await read("notes/a.md")).toBe("swapped");
    expect(existsSync(join(root, "moved.md"))).toBe(false);
  });

  it("ADR-002: a change whose cleanup fails after it committed is reported done, flagged, never as a failure", async () => {
    let unlinkFailures = 0;
    let commitFails = false;
    const w = await make({
      hooks: {
        unlink: async (path) => {
          if (unlinkFailures > 0) {
            unlinkFailures -= 1;
            throw Object.assign(new Error("injected"), { code: "EIO" });
          }
          await rm(path);
        },
        afterCommit: () => (commitFails ? Promise.reject(new Error("injected")) : Promise.resolve()),
      },
    });
    unlinkFailures = 1;
    expect(await w.create("notes/once.md", bytes("o"))).toEqual({ ok: true, revision: sha("o") });
    expect(await temps("notes")).toEqual([]);
    unlinkFailures = 2;
    expect(await w.create("notes/twice.md", bytes("t"))).toEqual({ ok: true, revision: sha("t"), cleanupFailed: true });
    expect(await read("notes/twice.md")).toBe("t");
    expect(await temps("notes")).toHaveLength(1);
    commitFails = true;
    expect(await w.update("notes/a.md", sha("alpha"), 100, () => bytes("x"))).toEqual({
      ok: true,
      revision: sha("x"),
      cleanupFailed: true,
    });
    expect(await w.move("notes/a.md", "m.md", allow)).toEqual({ ok: true, cleanupFailed: true });
    const trashed = await w.trash("m.md", allow);
    expect(trashed).toMatchObject({ ok: true, cleanupFailed: true });
    expect(existsSync(join(root, "m.md"))).toBe(false);
  });

  it("ADR-002: mv runs with --no-copy, and startup refuses an mv without it", async () => {
    const log = join(base, "mv-args");
    const recording = join(base, "mv-recording");
    await writeFile(recording, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec /usr/bin/mv "$@"\n`);
    await chmod(recording, 0o755);
    const old = join(base, "mv-old");
    await writeFile(old, '#!/bin/sh\ncase "$*" in *--no-copy*) exit 1;; esac\necho "mv (GNU coreutils) 9.3"\n');
    await chmod(old, 0o755);
    await expect(LinuxWriter.create(root, { mv: [old] })).rejects.toThrow("--no-copy");
    const w = await make({ mv: [recording] });
    expect(await w.move("notes/a.md", "m.md", allow)).toEqual({ ok: true });
    expect((await w.trash("m.md", allow)).ok).toBe(true);
    const spawned = (await readFile(log, "utf8")).split("\n").filter((line) => !line.endsWith("--version"));
    expect(spawned).toEqual([
      "--update=none-fail --no-copy -T -- /proc/self/fd/3/a.md /proc/self/fd/4/m.md",
      "--update=none-fail --no-copy -T -- /proc/self/fd/3/m.md /proc/self/fd/4/m.md",
      "",
    ]);
  });

  it("ADR-002: GNU mv --no-copy refuses a cross-device move, leaving the source", async () => {
    const other = "/dev/shm";
    if (!existsSync(other) || (await stat(other)).dev === (await stat(base)).dev) return;
    const target = join(other, `gvm-${String(process.pid)}-${String(Date.now())}`);
    let status = 0;
    try {
      execFileSync("/usr/bin/mv", ["--update=none-fail", "--no-copy", "-T", "--", join(root, "notes", "a.md"), target], {
        env: { LC_ALL: "C" },
        stdio: "ignore",
      });
    } catch (error) {
      status = (error as { status: number }).status;
    }
    expect(status).toBe(1);
    expect(existsSync(target)).toBe(false);
    expect(await read("notes/a.md")).toBe("alpha");
  });

  it("ADR-002: startup fails without a GNU mv that refuses to replace", async () => {
    await expect(LinuxWriter.create(root, { mv: ["/nonexistent/mv", "/bin/true"] })).rejects.toThrow(
      "writes need GNU coreutils mv with --update=none-fail",
    );
  });

  it("TASK-026 AC-5: an mv failure whose message carries the phrases only in file names fails closed", async () => {
    const lying = join(base, "mv-lying");
    await writeFile(
      lying,
      `#!/bin/sh\ncase "$*" in *--version*) exec /usr/bin/mv "$@";; esac\necho "mv: cannot move '/proc/self/fd/3/not replacing' to '/proc/self/fd/4/No such file or directory': Permission denied" >&2\nexit 1\n`,
    );
    await chmod(lying, 0o755);
    const w = await make({ mv: [lying] });
    await expect(w.move("notes/a.md", "m.md", allow)).rejects.toThrow("mv failed");
    expect(await read("notes/a.md")).toBe("alpha");
  });

  it("ADR-002: a write that fails halfway leaves the vault as it was and no folder open", async () => {
    const failing = join(base, "mv-failing");
    await writeFile(
      failing,
      `#!/bin/sh\ncase "$*" in *--version*) exec /usr/bin/mv "$@";; esac\necho "mv: cannot move 'a' to 'b': No space left on device" >&2\nexit 1\n`,
    );
    await chmod(failing, 0o755);
    const full = (): Promise<void> => Promise.reject(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
    const w = await make({ mv: [failing], hooks: { tempWritten: full } });
    const before = await tree();
    const held = await heldInRoot();
    for (const [name, write, message] of [
      ["create", () => w.create("notes/n.md", bytes("n")), "ENOSPC"],
      ["create in new folders", () => w.create("new/deep/n.md", bytes("n")), "ENOSPC"],
      ["update", () => w.update("notes/a.md", sha("alpha"), 100, () => bytes("x")), "ENOSPC"],
      ["move into new folders", () => w.move("notes/a.md", "new/deep/a.md", allow), "mv failed"],
      ["trash of a file", () => w.trash("notes/a.md", allow), "mv failed"],
      ["trash of a folder", () => w.trash("notes", allow), "mv failed"],
    ] as const) {
      await expect(write(), name).rejects.toThrow(message);
      expect(await tree(), name).toEqual(before);
      expect(await heldInRoot(), name).toEqual(held);
    }
  });

  it("ADR-002: a refused move or delete of a folder leaves none of it open", async () => {
    const w = await make();
    await symlink("a.md", join(root, "notes", "sub", "link.md"));
    const before = await tree();
    const held = await heldInRoot();
    const deny: Approve = () => Promise.resolve("outside-grant");
    for (const write of [
      () => w.move("notes", "moved", allow),
      () => w.trash("notes", allow),
      () => w.move("notes/a.md", "new/a.md", deny),
      () => w.trash("notes/a.md", deny),
    ]) {
      expect(await write()).toMatchObject({ ok: false });
      expect(await tree()).toEqual(before);
      expect(await heldInRoot()).toEqual(held);
    }
  });

  it("TASK-026 AC-3: every path a write makes or moves keeps root, path, a delete's 33-byte trash prefix and /.gitattributes within 4095 bytes", async () => {
    const w = await make();
    const room = 4095 - Buffer.byteLength(root) - 1 - "/.gitattributes".length - 33;
    const refused = { ok: false, reason: "outside-root" };
    expect(Buffer.byteLength(pathOf(room))).toBe(room);
    let before = await tree();
    expect(await w.create(pathOf(room + 1), bytes("x"))).toEqual(refused);
    expect(await tree()).toEqual(before);
    expect(await w.create(pathOf(room), bytes("x"))).toMatchObject({ ok: true });
    // A moved folder: its deepest entry, sub/b.md, is the one past the bound.
    const target = (length: number): string => pathOf(length, "t");
    before = await tree();
    expect(await w.move("notes", target(room - "/sub/b.md".length + 1), allow)).toEqual(refused);
    expect(await tree()).toEqual(before);
    expect(await w.move("notes", target(room - "/sub/b.md".length), allow)).toEqual({ ok: true });
    expect(await read(`${target(room - "/sub/b.md".length)}/sub/b.md`)).toBe("beta");
    // A delete makes .trash/<stamp>/<path>, 33 bytes longer: the longest path a write makes stays deletable.
    const trashed = await w.trash(pathOf(room), allow);
    expect(trashed).toMatchObject({ ok: true });
    expect(trashed.ok && Buffer.byteLength(trashed.trash)).toBe(room + 33);
    expect(trashed.ok && (await read(trashed.trash))).toBe("x");
  });

  it("TASK-026 AC-2: no write makes a path deeper than 32 segments, and a folder holding one is never moved", async () => {
    const w = await make();
    const refused = { ok: false, reason: "outside-root" };
    expect(await w.create(depthOf(33), bytes("x"))).toEqual(refused);
    expect(await w.create(depthOf(32), bytes("x"))).toMatchObject({ ok: true });
    // notes/sub/b.md lands two segments beneath the target.
    expect(await w.move("notes", depthOf(31, "t"), allow)).toEqual(refused);
    expect(await w.move("notes", depthOf(30, "t"), allow)).toEqual({ ok: true });
    // Made beside the server: the walk of a source stops at depth 32 and refuses the rest as special.
    await mkdir(join(root, ...depthOf(34, "e").split("/")), { recursive: true });
    const before = await tree();
    expect(await w.trash("d", allow)).toEqual({ ok: false, reason: "special" });
    expect(await tree()).toEqual(before);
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
