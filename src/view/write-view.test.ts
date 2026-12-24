import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAudit } from "../audit/testing.js";
import { DEFAULT_BOUNDS, DEFAULT_TYPES } from "../config/config.js";
import type { AccessRules, Bounds, Grant, Identity, Tools, Verdict, WriteTools } from "../contracts.js";
import { FactStore } from "../policy/facts.js";
import { rulesFromGrants, rulesOf } from "../policy/testing.js";
import { isTextPath, mediaTypeOf, TypeVault } from "../policy/vault.js";
import { LinuxResolver } from "../resolver/resolver.js";
import { LinuxWriter, MAX_HELD_BYTES, type Approve, type Inspection, type Writer, type WriterOptions } from "../write/writer.js";
import { createTools } from "./tools.js";
import { WRITES_STOPPED } from "./tools.js";
import { CRYPT_MOVE_OUT, CRYPT_TRASH, CRYPT_UNREQUIRED, EXISTS, FILE_LIMIT, MOVED_CONTENT, OLD_ABSENT, OLD_SEVERAL, STALE, TYPE_CHANGE } from "./write-view.js";

const linux = process.platform === "linux";
const ISSUER = "https://example.cloudflareaccess.com";
const alice: Identity = { issuer: ISSUER, subject: "alice", email: "alice@example.com" };
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const ALL: Grant = { issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**"] };
const NOT_FOUND = { ok: false, outcome: "unavailable", message: "not found" };

/** The type vault, recording every path it opens by name. */
class CountingVault extends TypeVault {
  readonly gets: string[] = [];
  override get(rel: string, maxBytes: number): Promise<Verdict> {
    this.gets.push(rel);
    return super.get(rel, maxBytes);
  }
}

describe.skipIf(!linux)("PRD-001.R33-R38, R57-R60: writes through the caller view", () => {
  let base: string;
  let root: string;
  let closers: (() => Promise<void>)[] = [];

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "writes-")));
    root = join(base, "vault");
    await mkdir(join(root, "notes", "sub"), { recursive: true });
    await writeFile(join(root, "notes", "a.md"), "alpha\nbeta\n");
    await writeFile(join(root, "notes", "sub", "b.md"), "beta");
  });

  afterEach(async () => {
    for (const close of closers) await close();
    closers = [];
    await rm(base, { recursive: true, force: true });
  });

  /** 0.1 grants are converted as a 0.1 configuration is at load (AC-12); access rules pass through. */
  async function setup(
    grants: Grant[] | AccessRules = [ALL],
    options: {
      writes?: boolean;
      fileBytes?: number;
      writer?: WriterOptions;
      bounds?: Partial<Bounds>;
      /** Wraps the writer the view gets, to observe its calls. */
      wrap?: (writer: Writer) => Writer;
      types?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<{ tools: Tools; writes: WriteTools; audit: FakeAudit; vault: CountingVault }> {
    const resolver = await LinuxResolver.create(root);
    closers.push(() => resolver.close());
    const types = options.types ?? DEFAULT_TYPES;
    const textPath = (rel: string): boolean => isTextPath(types, rel);
    const audit = new FakeAudit();
    const mediaType = (rel: string): string | undefined => mediaTypeOf(types, rel);
    const fileBytes = options.fileBytes ?? DEFAULT_BOUNDS.fileBytes;
    const facts = new FactStore({ root, maxContentBytes: fileBytes });
    let writes: { writer: Writer; crypt: FactStore; textPath: typeof textPath; mediaType: typeof mediaType } | undefined;
    if (options.writes !== false) {
      const writer = await LinuxWriter.create(root, options.writer);
      closers.push(() => writer.close());
      writes = { writer: options.wrap?.(writer) ?? writer, crypt: facts, textPath, mediaType };
    }
    const vault = new CountingVault({ types }, resolver);
    const tools = createTools({
      vault,
      audit,
      access: Array.isArray(grants) ? rulesFromGrants(grants) : grants,
      facts,
      bounds: { ...DEFAULT_BOUNDS, ...options.bounds, fileBytes },
      searchable: textPath,
      now: () => new Date("2026-12-16T10:20:30.000Z"),
      ...(writes === undefined ? {} : { writes }),
    });
    return { tools, writes: tools.writes as WriteTools, audit, vault };
  }

  const read = (rel: string): Promise<string> => readFile(join(root, rel), "utf8");

  it("PRD-001.R33: with writes off the view offers no write tool", async () => {
    const { tools } = await setup([ALL], { writes: false });
    expect(tools.writes).toBeUndefined();
  });

  it("TASK-020 AC-1, AC-2: the writer puts content at a git-crypt path only once the filter is required", async () => {
    const git = (...args: string[]): void => {
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env, stdio: "ignore" });
    };
    git("init", "-q");
    await writeFile(join(root, ".gitattributes"), "secret/** filter=git-crypt\n");
    const { writes } = await setup();
    const refused = { ok: false, outcome: "forbidden", message: CRYPT_UNREQUIRED };
    expect(await writes.create(alice, { path: "secret/new.md", content: "x" })).toEqual(refused);
    expect(await writes.move(alice, { path: "notes/a.md", to: "secret/a.md" })).toEqual(refused);
    expect(await writes.move(alice, { path: "notes/sub", to: "secret/deep/sub" })).toEqual(refused);
    // A refused write made no folder and moved nothing.
    expect((await readdir(root)).sort()).toEqual([".git", ".gitattributes", "notes"]);
    expect((await readdir(join(root, "notes"))).sort()).toEqual(["a.md", "sub"]);
    git("config", "filter.git-crypt.required", "true");
    expect(await writes.create(alice, { path: "secret/new.md", content: "x" })).toMatchObject({ ok: true });
    expect(await writes.edit(alice, { path: "secret/new.md", revision: sha("x"), append: "y" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "notes/sub", to: "secret/deep/sub" })).toMatchObject({ ok: true });
    expect(await read("secret/new.md")).toBe("xy");
    expect(await read("secret/deep/sub/b.md")).toBe("beta");
    git("config", "filter.git-crypt.required", "false");
    expect(await writes.edit(alice, { path: "secret/new.md", revision: sha("xy"), append: "z" })).toEqual(refused);
    expect(await read("secret/new.md")).toBe("xy");
  });

  it("TASK-022 AC-1, AC-2: the writer takes no covered note to an uncovered path, and trashes one once .trash/ is covered or ignored", async () => {
    const git = (...args: string[]): void => {
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env, stdio: "ignore" });
    };
    git("init", "-q");
    git("config", "filter.git-crypt.required", "true");
    const attributes = "notes/sub/** filter=git-crypt\n";
    await writeFile(join(root, ".gitattributes"), attributes);
    const { writes } = await setup();
    const moveOut = { ok: false, outcome: "forbidden", message: CRYPT_MOVE_OUT };
    const trash = { ok: false, outcome: "forbidden", message: CRYPT_TRASH };
    expect(await writes.move(alice, { path: "notes/sub/b.md", to: "notes/b.md" })).toEqual(moveOut);
    expect(await writes.move(alice, { path: "notes/sub", to: "open/sub" })).toEqual(moveOut);
    expect(await writes.delete(alice, { path: "notes/sub/b.md" })).toEqual(trash);
    expect(await writes.delete(alice, { path: "notes" })).toEqual(trash);
    // A refused move or delete made no folder and moved nothing.
    expect((await readdir(root)).sort()).toEqual([".git", ".gitattributes", "notes"]);
    expect(await read("notes/sub/b.md")).toBe("beta");
    await writeFile(join(root, ".gitignore"), ".trash/\n");
    const ignored = await writes.delete(alice, { path: "notes/sub/b.md" });
    if (!ignored.ok) throw new Error("expected the delete to succeed");
    expect(await read(ignored.value.trash ?? "")).toBe("beta");
    await rm(join(root, ".gitignore"));
    await writeFile(join(root, ".gitattributes"), `${attributes}.trash/** filter=git-crypt\n`);
    expect(await writes.delete(alice, { path: "notes/sub" })).toMatchObject({ ok: true });
    expect(await writes.delete(alice, { path: "notes/a.md" })).toMatchObject({ ok: true });
  });

  it("PRD-001.R34: create writes a new text file and refuses, unchanged, when anything exists there", async () => {
    await symlink("a.md", join(root, "notes", "link.md"));
    await mkdir(join(root, "notes", "folder.md"));
    const { writes } = await setup();
    expect(await writes.create(alice, { path: "notes/new/c.md", content: "gamma" })).toMatchObject({
      ok: true,
      value: { path: "notes/new/c.md", revision: sha("gamma") },
    });
    expect(await read("notes/new/c.md")).toBe("gamma");
    const exists = { ok: false, outcome: "conflict", message: EXISTS };
    // A denied entry (a symlink) still refuses the create: R34 reveals the name exists.
    for (const path of ["notes/a.md", "notes/new/c.md", "notes/link.md", "notes/folder.md"]) {
      expect(await writes.create(alice, { path, content: "x" })).toEqual(exists);
    }
    expect(await read("notes/a.md")).toBe("alpha\nbeta\n");
    expect(await read("notes/new/c.md")).toBe("gamma");
  });

  it("PRD-001.R36: read returns the revision, the SHA-256 of the bytes, and every write returns the new one", async () => {
    await writeFile(join(root, "notes", "bom.md"), "﻿bom");
    const { tools, writes } = await setup();
    const first = await tools.read(alice, { path: "notes/a.md" });
    expect(first).toMatchObject({ ok: true, value: { revision: sha("alpha\nbeta\n") } });
    const edited = await writes.edit(alice, { path: "notes/a.md", revision: sha("alpha\nbeta\n"), append: "gamma\n" });
    expect(edited).toMatchObject({ ok: true, value: { path: "notes/a.md", revision: sha("alpha\nbeta\ngamma\n") } });
    const again = await tools.read(alice, { path: "notes/a.md" });
    if (!again.ok || !edited.ok) throw new Error("expected reads and edits to succeed");
    expect(again.value.revision).toBe(edited.value.revision);
    // The revision covers the bytes, a byte order mark included, and an edit keeps it.
    const bom = await tools.read(alice, { path: "notes/bom.md" });
    expect(bom).toMatchObject({ ok: true, value: { text: "bom", revision: sha("﻿bom") } });
    await writes.edit(alice, { path: "notes/bom.md", revision: sha("﻿bom"), append: "!" });
    expect(await read("notes/bom.md")).toBe("﻿bom!");
  });

  it("PRD-001.R35, R36, R57: edit replaces, replaces one passage or appends, at the caller's revision", async () => {
    const { writes } = await setup();
    let revision = sha("alpha\nbeta\n");
    for (const [change, expected] of [
      [{ old: "beta", new: "BETA $& $1" }, "alpha\nBETA $& $1\n"],
      [{ append: "tail\n" }, "alpha\nBETA $& $1\ntail\n"],
      [{ content: "whole" }, "whole"],
    ] as const) {
      const result = await writes.edit(alice, { path: "notes/a.md", revision, ...change });
      expect(result).toEqual({
        ok: true,
        value: { path: "notes/a.md", revision: sha(expected) },
        bytes: expect.any(Number) as number,
      });
      expect(await read("notes/a.md")).toBe(expected);
      revision = sha(expected);
    }
  });

  it("PRD-001.R36, R57: edit refuses, unchanged, on a stale revision, zero or several occurrences, or not one mode", async () => {
    await writeFile(join(root, "notes", "twice.md"), "x and x");
    const { writes } = await setup();
    const revision = sha("alpha\nbeta\n");
    const cases: [Parameters<WriteTools["edit"]>[1], object][] = [
      [{ path: "notes/a.md", revision: sha("old"), content: "new" }, { outcome: "conflict", message: STALE }],
      [{ path: "notes/a.md", revision, old: "gamma", new: "x" }, { outcome: "invalid", message: OLD_ABSENT }],
      [{ path: "notes/twice.md", revision: sha("x and x"), old: "x", new: "y" }, { outcome: "invalid", message: OLD_SEVERAL }],
      [{ path: "notes/a.md", revision, content: "a", append: "b" }, { outcome: "invalid" }],
      [{ path: "notes/a.md", revision, old: "alpha" }, { outcome: "invalid" }],
      [{ path: "notes/a.md", revision, old: "", new: "x" }, { outcome: "invalid" }],
      [{ path: "notes/a.md", revision }, { outcome: "invalid" }],
      [{ path: "notes/a.md", revision: "HEAD", content: "x" }, { outcome: "invalid" }],
    ];
    for (const [args, refusal] of cases) {
      expect(await writes.edit(alice, args)).toMatchObject({ ok: false, ...refusal });
    }
    expect(await read("notes/a.md")).toBe("alpha\nbeta\n");
    expect(await read("notes/twice.md")).toBe("x and x");
  });

  it("PRD-001.R58: move moves a file or folder where nothing exists, and refuses, both unchanged, onto anything", async () => {
    await writeFile(join(root, "c.md"), "gamma");
    const { writes } = await setup();
    expect(await writes.move(alice, { path: "notes/a.md", to: "notes/c.md" })).toMatchObject({
      ok: true,
      value: { path: "notes/a.md", to: "notes/c.md" },
    });
    expect(await writes.move(alice, { path: "notes/sub", to: "archive/sub" })).toMatchObject({ ok: true });
    expect(await read("archive/sub/b.md")).toBe("beta");
    const conflict = { ok: false, outcome: "conflict", message: EXISTS };
    expect(await writes.move(alice, { path: "notes/c.md", to: "c.md" })).toEqual(conflict);
    expect(await writes.move(alice, { path: "archive/sub", to: "notes" })).toEqual(conflict);
    expect(await writes.move(alice, { path: "notes", to: "notes/inner" })).toMatchObject({ ok: false, outcome: "invalid" });
    expect(await read("notes/c.md")).toBe("alpha\nbeta\n");
    expect(await read("c.md")).toBe("gamma");
    expect(await read("archive/sub/b.md")).toBe("beta");
  });

  it("PRD-001.R59: delete moves a file or folder into .trash/<UTC time>-<random>/<path> and never removes content", async () => {
    const { tools, writes } = await setup();
    const file = await writes.delete(alice, { path: "notes/a.md" });
    const folder = await writes.delete(alice, { path: "notes/sub" });
    if (!file.ok || !folder.ok) throw new Error("expected both deletes to succeed");
    expect(file.value).toEqual({ path: "notes/a.md", trash: expect.stringMatching(/^\.trash\/\d{8}T\d{6}Z-[0-9a-f]{8}\/notes\/a\.md$/u) as string });
    expect(await read(file.value.trash ?? "")).toBe("alpha\nbeta\n");
    expect(await read(`${folder.value.trash ?? ""}/b.md`)).toBe("beta");
    expect(await readdir(join(root, "notes"))).toEqual([]);
    // The trash is hidden: never listed, read or written.
    expect(await tools.list(alice, {})).toMatchObject({ ok: true, value: { entries: [] } });
    expect(await tools.read(alice, { path: file.value.trash ?? "" })).toEqual(NOT_FOUND);
    expect(await writes.delete(alice, { path: file.value.trash ?? "" })).toEqual(NOT_FOUND);
  });

  it("PRD-001.R60: an action needs a grant listing it or *, covering every touched path; exclusions win", async () => {
    await mkdir(join(root, "public"));
    await mkdir(join(root, "notes", "private"));
    await writeFile(join(root, "notes", "private", "p.md"), "secret");
    // A write also needs list on every touched path and an edit read (ADR-003 G10), which 0.1 grants did not.
    const { writes, audit } = await setup([
      { issuer: ISSUER, subject: "alice", tools: ["create", "edit", "move", "list", "read"], paths: ["notes/**"] },
      { issuer: ISSUER, subject: "alice", tools: ["move", "list"], paths: ["public/**", "!notes/private/"] },
      { issuer: ISSUER, email: "bob@example.com", tools: ["*"], paths: ["notes/sub/**"] },
      { issuer: ISSUER, subject: "alice", tools: ["delete", "list"], paths: ["archive/**"] },
    ]);
    const forbidden = { ok: false, outcome: "forbidden", message: "forbidden" };
    // Edit-only grants never delete; the delete grant does not cover notes/.
    expect(await writes.delete(alice, { path: "notes/a.md" })).toEqual(NOT_FOUND);
    // Each touched path needs the action from some allow, here two different grants; 0.1 required
    // one grant covering both ends. The target grant gives alice nothing she lacks at the source (G7).
    expect(await writes.move(alice, { path: "notes/a.md", to: "public/a.md" })).toMatchObject({ ok: true });
    // A folder move touches the folder itself and every descendant: "notes/**" covers only what
    // is inside notes, so the folder's own path refuses it before any descendant is read.
    expect(await writes.move(alice, { path: "notes", to: "public/notes" })).toEqual(NOT_FOUND);
    // The exclusion wins over the other grant's move.
    expect(await writes.move(alice, { path: "notes/private/p.md", to: "public/p.md" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "notes/sub", to: "notes/sub2" })).toMatchObject({ ok: true });
    // A grant may name the token's email; "*" allows every action inside its paths only.
    const bob: Identity = { issuer: ISSUER, subject: "opaque", email: "bob@example.com" };
    // notes/sub was moved away: making it again is outside "notes/sub/**", which covers only what is inside.
    expect(await writes.create(bob, { path: "notes/sub/x.md", content: "x" })).toEqual(NOT_FOUND);
    await mkdir(join(root, "notes", "sub"));
    expect(await writes.create(bob, { path: "notes/sub/x.md", content: "x" })).toMatchObject({ ok: true });
    expect(await writes.delete(bob, { path: "notes/sub/x.md" })).toMatchObject({ ok: true });
    expect(await writes.create(bob, { path: "notes/x.md", content: "x" })).toEqual(NOT_FOUND);
    expect(await writes.create({ issuer: ISSUER, subject: "bob@example.com" }, { path: "notes/sub/y.md", content: "y" })).toEqual(
      forbidden,
    );
    expect(await read("public/a.md")).toBe("alpha\nbeta\n");
    expect(await read("notes/private/p.md")).toBe("secret");
    // Denials name the deciding rules: none for a missing allow, the converted exclusion for a limit.
    expect(audit.records.map((r) => [r.event, r.outcome, r.reason, r.rules])).toEqual([
      ["delete", "unavailable", "no-allow", []],
      ["move", "ok", "ok", undefined],
      ["move", "unavailable", "no-allow", []],
      ["move", "unavailable", "limit", ["grant-1-path-1"]],
      ["move", "ok", "ok", undefined],
      ["create", "unavailable", "no-allow", []],
      ["create", "ok", "ok", undefined],
      ["delete", "ok", "ok", undefined],
      ["create", "unavailable", "no-allow", []],
      ["create", "forbidden", "no-grant", []],
    ]);
  });

  it("PRD-001.R37: writes keep the read view: hidden segments, types, size bound, links and special files", async () => {
    await mkdir(join(root, "notes", "deep", ".hidden"), { recursive: true });
    await writeFile(join(root, "notes", "deep", ".hidden", "h.md"), "h");
    await writeFile(join(root, "notes", "image.png"), "png");
    await symlink(join(root, "notes"), join(root, "linked"));
    const { writes } = await setup([ALL], { fileBytes: 10 });
    const refusals: [Promise<unknown>, object][] = [
      [writes.create(alice, { path: ".obsidian/x.md", content: "x" }), NOT_FOUND],
      [writes.create(alice, { path: "notes/x.png", content: "x" }), NOT_FOUND],
      [writes.create(alice, { path: "notes/x.exe", content: "x" }), NOT_FOUND],
      [writes.create(alice, { path: "linked/x.md", content: "x" }), NOT_FOUND],
      [writes.create(alice, { path: "notes/big.md", content: "x".repeat(11) }), { ok: false, outcome: "limit", message: FILE_LIMIT }],
      [writes.edit(alice, { path: "notes/image.png", revision: sha("png"), content: "x" }), NOT_FOUND],
      [writes.edit(alice, { path: "notes/a.md", revision: sha("alpha\nbeta\n"), content: "x" }), { outcome: "limit" }],
      [writes.move(alice, { path: "notes/sub/b.md", to: ".hidden.md" }), NOT_FOUND],
      [writes.move(alice, { path: "notes/sub/b.md", to: "notes/b.exe" }), NOT_FOUND],
      [writes.move(alice, { path: "linked/sub", to: "else" }), NOT_FOUND],
      [writes.delete(alice, { path: "notes/deep" }), NOT_FOUND],
    ];
    for (const [call, refusal] of refusals) expect(await call).toMatchObject(refusal);
    expect(await read("notes/a.md")).toBe("alpha\nbeta\n");
    expect(await read("notes/sub/b.md")).toBe("beta");
    expect(await read("notes/deep/.hidden/h.md")).toBe("h");
    expect((await readdir(root)).sort()).toEqual(["linked", "notes"]);
  });

  it("PRD-001.R19, R65: every write is audited with path, target, bytes, a create's media type and outcome, never content", async () => {
    const { writes, audit } = await setup();
    await writes.create(alice, { path: "c.md", content: "gamma" });
    await writes.edit(alice, { path: "c.md", revision: sha("gamma"), append: "!" });
    await writes.move(alice, { path: "c.md", to: "d.md" });
    const trashed = await writes.delete(alice, { path: "d.md" });
    await writes.create(alice, { path: "notes/a.md", content: "x" });
    await writes.move(alice, { path: "notes/sub/b.md", to: "notes/a.md" });
    const trash = trashed.ok ? trashed.value.trash : undefined;
    const base = { time: "2026-12-16T10:20:30.000Z", identity: `${ISSUER}#alice` };
    expect(audit.records).toEqual([
      { ...base, event: "create", path: "c.md", bytes: 5, mediaType: "text/markdown", outcome: "ok", reason: "ok" },
      { ...base, event: "edit", path: "c.md", bytes: 6, outcome: "ok", reason: "ok" },
      { ...base, event: "move", path: "c.md", to: "d.md", bytes: 0, outcome: "ok", reason: "ok" },
      { ...base, event: "delete", path: "d.md", to: trash, bytes: 0, outcome: "ok", reason: "ok" },
      { ...base, event: "create", pathHash: "hash(notes/a.md)", bytes: 0, outcome: "conflict", reason: "exists" },
      {
        ...base,
        event: "move",
        pathHash: "hash(notes/sub/b.md)",
        toHash: "hash(notes/a.md)",
        bytes: 0,
        outcome: "conflict",
        reason: "exists",
      },
    ]);
  });

  it("ADR-002: a committed write whose audit fails is reported committed, flagged; a refused one is an error", async () => {
    const { writes, audit } = await setup();
    audit.failing = true;
    expect(await writes.create(alice, { path: "c.md", content: "gamma" })).toEqual({
      ok: true,
      value: { path: "c.md", revision: sha("gamma") },
      bytes: expect.any(Number) as number,
      auditFailed: true,
    });
    expect(await read("c.md")).toBe("gamma");
    expect(await writes.create(alice, { path: "c.md", content: "again" })).toEqual({
      ok: false,
      outcome: "error",
      message: WRITES_STOPPED,
    });
  });

  it("ADR-002: once the audit log has failed, every write is refused before it changes anything; reads go on", async () => {
    const { tools, writes, audit } = await setup();
    audit.failing = true;
    const [first, second] = await Promise.all([
      writes.create(alice, { path: "c.md", content: "gamma" }),
      writes.create(alice, { path: "d.md", content: "delta" }),
    ]);
    expect(first).toMatchObject({ ok: true, auditFailed: true });
    expect(second).toEqual({ ok: false, outcome: "error", message: WRITES_STOPPED });
    audit.failing = false;
    const stopped = { ok: false, outcome: "error", message: WRITES_STOPPED };
    expect(await writes.create(alice, { path: "e.md", content: "e" })).toEqual(stopped);
    expect(await writes.edit(alice, { path: "notes/a.md", revision: sha("alpha\nbeta\n"), append: "!" })).toEqual(stopped);
    expect(await writes.move(alice, { path: "notes/a.md", to: "m.md" })).toEqual(stopped);
    expect(await writes.delete(alice, { path: "notes/a.md" })).toEqual(stopped);
    expect((await readdir(root)).sort()).toEqual(["c.md", "notes"]);
    expect(await read("notes/a.md")).toBe("alpha\nbeta\n");
    expect(await tools.read(alice, { path: "notes/a.md" })).toMatchObject({ ok: true });
    expect(audit.records.map((r) => [r.event, r.outcome, r.reason])).toEqual([
      ["create", "error", "audit-failed"],
      ["edit", "error", "audit-failed"],
      ["move", "error", "audit-failed"],
      ["delete", "error", "audit-failed"],
      ["read", "ok", "ok"],
    ]);
  });

  it("ADR-002: a committed write whose cleanup failed is reported done, flagged, and audited as such", async () => {
    const { writes, audit } = await setup([ALL], { writer: { hooks: { afterCommit: () => Promise.reject(new Error("EIO")) } } });
    expect(await writes.create(alice, { path: "c.md", content: "gamma" })).toMatchObject({
      ok: true,
      value: { path: "c.md", revision: sha("gamma"), cleanupFailed: true },
    });
    expect(await writes.move(alice, { path: "c.md", to: "d.md" })).toMatchObject({ ok: true, value: { cleanupFailed: true } });
    expect(await read("d.md")).toBe("gamma");
    expect(audit.records.map((r) => [r.event, r.outcome, r.reason])).toEqual([
      ["create", "ok", "cleanup-failed"],
      ["move", "ok", "cleanup-failed"],
    ]);
  });

  it("PRD-001.R60: a folder a create or move would make must be inside the same grant; refused, nothing is made", async () => {
    const { writes } = await setup([{ issuer: ISSUER, subject: "alice", tools: ["create", "move", "list"], paths: ["*.md"] }]);
    expect(await writes.create(alice, { path: "fresh/x.md", content: "x" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "notes/a.md", to: "fresh/deep/a.md" })).toEqual(NOT_FOUND);
    expect((await readdir(root)).sort()).toEqual(["notes"]);
    expect(await writes.create(alice, { path: "notes/y.md", content: "y" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "notes/a.md", to: "notes/sub/a.md" })).toMatchObject({ ok: true });
    const { writes: wide } = await setup([{ issuer: ISSUER, subject: "alice", tools: ["create", "move", "list"], paths: ["**", "!fresh/deep/"] }]);
    expect(await wide.create(alice, { path: "fresh/deep/x.md", content: "x" })).toEqual(NOT_FOUND);
    expect(await wide.create(alice, { path: "fresh/x.md", content: "x" })).toMatchObject({ ok: true });
  });

  it("PRD-001.R58: a moved file keeps its media type; a folder move is unaffected", async () => {
    await writeFile(join(root, "notes", "image.png"), "png");
    const { writes } = await setup();
    const changed = { ok: false, outcome: "invalid", message: TYPE_CHANGE };
    expect(await writes.move(alice, { path: "notes/a.md", to: "notes/a.txt" })).toEqual(changed);
    expect(await writes.move(alice, { path: "notes/image.png", to: "notes/image.md" })).toEqual(changed);
    expect(await read("notes/a.md")).toBe("alpha\nbeta\n");
    expect(await read("notes/image.png")).toBe("png");
    expect(await writes.move(alice, { path: "notes/a.md", to: "notes/b.md" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "notes", to: "archive" })).toMatchObject({ ok: true });
  });

  const reasons = (audit: FakeAudit): unknown[] => audit.records.map((r) => [r.event, r.outcome, r.reason, r.rules]);

  /** Alice may do everything everywhere except where a test's restrictions say otherwise. */
  const rules = (restrictions: unknown[]): AccessRules =>
    rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" }, bob: { issuer: ISSUER, subject: "bob" } },
      rules: [{ id: "all", files: { path: ["**"] }, allow: { alice: ["*"], bob: ["list", "read"] } }, ...restrictions],
    });

  it("ADR-003 AC-18: a write needs list on every touched path, and an edit also read", async () => {
    await mkdir(join(root, "dark"));
    const { writes, audit } = await setup(
      rulesOf({
        principals: { alice: { issuer: ISSUER, subject: "alice" } },
        rules: [
          { id: "write-only", files: { path: ["notes/"] }, allow: { alice: ["create", "edit", "move", "delete"] } },
          { id: "listed", files: { path: ["notes/sub/", "notes/listed/"] }, allow: { alice: ["list"] } },
          { id: "readable", files: { path: ["notes/sub/"] }, allow: { alice: ["read"] } },
          { id: "dark", files: { path: ["dark/"] }, allow: { alice: ["create", "move", "edit", "delete"] } },
        ],
      }),
    );
    // No list on notes/: nothing there can be written, however many write actions are allowed.
    expect(await writes.create(alice, { path: "notes/new.md", content: "x" })).toEqual(NOT_FOUND);
    expect(await writes.delete(alice, { path: "notes/a.md" })).toEqual(NOT_FOUND);
    expect(await writes.edit(alice, { path: "notes/a.md", revision: sha("alpha\nbeta\n"), append: "x" })).toEqual(NOT_FOUND);
    // list without read: an edit is still refused; a create and a move are not.
    await mkdir(join(root, "notes", "listed"));
    expect(await writes.create(alice, { path: "notes/listed/l.md", content: "l" })).toMatchObject({ ok: true });
    expect(await writes.edit(alice, { path: "notes/listed/l.md", revision: sha("l"), append: "x" })).toEqual(NOT_FOUND);
    expect(await writes.edit(alice, { path: "notes/sub/b.md", revision: sha("beta"), append: "!" })).toMatchObject({ ok: true });
    // A move needs list at both ends, and a folder the move would make is a touched path too.
    expect(await writes.move(alice, { path: "notes/sub/b.md", to: "dark/b.md" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "notes/sub/b.md", to: "notes/listed/b.md" })).toMatchObject({ ok: true });
    expect(await writes.create(alice, { path: "notes/sub/deeper/x.md", content: "x" })).toMatchObject({ ok: true });
    expect(await writes.create(alice, { path: "notes/fresh/x.md", content: "x" })).toEqual(NOT_FOUND);
    expect(await read("notes/listed/b.md")).toBe("beta!");
    expect(await read("notes/listed/l.md")).toBe("l");
    expect(await readdir(join(root, "dark"))).toEqual([]);
    expect(reasons(audit)).toEqual([
      ["create", "unavailable", "no-allow", []],
      ["delete", "unavailable", "no-allow", []],
      ["edit", "unavailable", "no-allow", []],
      ["create", "ok", "ok", undefined],
      ["edit", "unavailable", "no-allow", []],
      ["edit", "ok", "ok", undefined],
      ["move", "unavailable", "no-allow", []],
      ["move", "ok", "ok", undefined],
      ["create", "ok", "ok", undefined],
      ["create", "unavailable", "no-allow", []],
    ]);
  });

  it("ADR-003 AC-18: a delete is checked on the whole source tree; one child without list refuses it, nothing moved", async () => {
    await writeFile(join(root, "notes", "sub", "hidden.md"), "h");
    const { writes, audit } = await setup(rules([{ id: "unlisted", files: { name: ["hidden.md"] }, limit: { alice: ["read", "edit"] } }]));
    expect(await writes.delete(alice, { path: "notes" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "notes/sub", to: "moved" })).toEqual(NOT_FOUND);
    expect((await readdir(root)).sort()).toEqual(["notes"]);
    expect(await read("notes/sub/hidden.md")).toBe("h");
    expect(reasons(audit)).toEqual([
      ["delete", "unavailable", "limit", ["unlisted"]],
      ["move", "unavailable", "limit", ["unlisted"]],
    ]);
    expect(await writes.delete(alice, { path: "notes/a.md" })).toMatchObject({ ok: true });
  });

  it("ADR-003 AC-9 and PRD-001.R63: an edit is checked on the bytes before and after, and may not shed a restriction", async () => {
    await writeFile(join(root, "notes", "secret.md"), "---\nsecret: true\n---\nbody\n");
    await writeFile(join(root, "notes", "locked.md"), "keep out #locked\n");
    const { writes, audit } = await setup(
      rules([
        { id: "secret", files: { property: { secret: true } }, limit: { alice: ["*"] } },
        { id: "locked", files: { tag: ["locked"] }, deny: { alice: ["edit", "create"] } },
      ]),
    );
    const secret = "---\nsecret: true\n---\nbody\n";
    // Clearing the property would make the "secret" limit stop matching: refused, unchanged.
    expect(await writes.edit(alice, { path: "notes/secret.md", revision: sha(secret), old: "secret: true", new: "secret: false" })).toEqual(
      NOT_FOUND,
    );
    expect(await writes.edit(alice, { path: "notes/secret.md", revision: sha(secret), content: "body only\n" })).toEqual(NOT_FOUND);
    expect(await read("notes/secret.md")).toBe(secret);
    // Keeping it, or adding it to another note, is allowed.
    expect(await writes.edit(alice, { path: "notes/secret.md", revision: sha(secret), append: "more\n" })).toMatchObject({ ok: true });
    expect(await writes.edit(alice, { path: "notes/a.md", revision: sha("alpha\nbeta\n"), content: "---\nsecret: true\n---\n" })).toMatchObject({
      ok: true,
    });
    // A deny on the bytes before refuses an edit that would remove the tag; on the bytes after, one that adds it.
    expect(await writes.edit(alice, { path: "notes/locked.md", revision: sha("keep out #locked\n"), content: "open\n" })).toEqual(NOT_FOUND);
    expect(await writes.edit(alice, { path: "notes/sub/b.md", revision: sha("beta"), append: " #locked" })).toEqual(NOT_FOUND);
    expect(await writes.create(alice, { path: "notes/new.md", content: "#locked" })).toEqual(NOT_FOUND);
    expect(await read("notes/locked.md")).toBe("keep out #locked\n");
    expect(await read("notes/sub/b.md")).toBe("beta");
    expect((await readdir(join(root, "notes"))).sort()).toEqual(["a.md", "locked.md", "secret.md", "sub"]);
    expect(reasons(audit)).toEqual([
      ["edit", "unavailable", "sheds-restriction", ["secret"]],
      ["edit", "unavailable", "sheds-restriction", ["secret"]],
      ["edit", "ok", "ok", undefined],
      ["edit", "ok", "ok", undefined],
      ["edit", "unavailable", "deny", ["locked"]],
      ["edit", "unavailable", "deny", ["locked"]],
      ["create", "unavailable", "deny", ["locked"]],
    ]);
  });

  it("ADR-003 AC-9 and PRD-001.R63: a move is checked at both ends of every descendant and may not shed a restriction", async () => {
    await mkdir(join(root, "private", "deep"), { recursive: true });
    await writeFile(join(root, "private", "deep", "p.md"), "p");
    await writeFile(join(root, "notes", "sub", "tagged.md"), "#archive\n");
    const { writes, audit } = await setup(
      rules([
        { id: "private", files: { path: ["private/"] }, limit: { alice: ["*"] } },
        { id: "archive", files: { tag: ["archive"] }, deny: { alice: ["move"] } },
      ]),
    );
    // Out of private/ sheds its path limit, for a file and for a folder holding one.
    expect(await writes.move(alice, { path: "private/deep/p.md", to: "notes/p.md" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "private/deep", to: "notes/deep" })).toEqual(NOT_FOUND);
    // A descendant's content decides too: notes/sub holds a file alice may not move.
    expect(await writes.move(alice, { path: "notes/sub", to: "other" })).toEqual(NOT_FOUND);
    expect(await read("private/deep/p.md")).toBe("p");
    expect(await read("notes/sub/tagged.md")).toBe("#archive\n");
    // Into private/ adds a restriction: allowed; moving inside it keeps it: allowed.
    expect(await writes.move(alice, { path: "notes/a.md", to: "private/a.md" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "private/deep", to: "private/deeper" })).toMatchObject({ ok: true });
    expect(reasons(audit)).toEqual([
      ["move", "unavailable", "sheds-restriction", ["private"]],
      ["move", "unavailable", "sheds-restriction", ["private"]],
      ["move", "unavailable", "deny", ["archive"]],
      ["move", "ok", "ok", undefined],
      ["move", "ok", "ok", undefined],
    ]);
  });

  it("ADR-003 codex F1 (G7): a move never gives its caller an action on a file it lacked at the source", async () => {
    await mkdir(join(root, "private"));
    await mkdir(join(root, "shared"));
    await writeFile(join(root, "private", "p.md"), "p");
    await writeFile(join(root, "shared", "s.md"), "s");
    const { writes, audit } = await setup(
      rulesOf({
        principals: { alice: { issuer: ISSUER, subject: "alice" }, bob: { issuer: ISSUER, subject: "bob" } },
        rules: [
          { id: "all", files: { path: ["**"] }, allow: { alice: ["list", "move"] } },
          { id: "shared-read", files: { path: ["shared/"] }, allow: { alice: ["read"] } },
          { id: "bob-read", files: { path: ["notes/"] }, allow: { bob: ["read"] } },
        ],
      }),
    );
    // Into shared/ would give alice read on a note she cannot read: refused, for a file and a folder holding one.
    expect(await writes.move(alice, { path: "private/p.md", to: "shared/p.md" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "private", to: "shared/private" })).toEqual(NOT_FOUND);
    expect(await read("private/p.md")).toBe("p");
    // Losing an action is allowed; widening another principal through an allow is too (G6).
    expect(await writes.move(alice, { path: "shared/s.md", to: "private/s.md" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "private/p.md", to: "notes/p.md" })).toMatchObject({ ok: true });
    expect(reasons(audit)).toEqual([
      ["move", "unavailable", "gains-action", ["shared-read"]],
      ["move", "unavailable", "gains-action", ["shared-read"]],
      ["move", "ok", "ok", undefined],
      ["move", "ok", "ok", undefined],
    ]);
  });

  it("ADR-003 fix A2 R2 (G7): a move into a folder where the caller may only also create is allowed", async () => {
    await mkdir(join(root, "inbox"));
    await writeFile(join(root, "notes", "x.md"), "x");
    const { writes, audit } = await setup(
      rulesOf({
        principals: { alice: { issuer: ISSUER, subject: "alice" } },
        rules: [
          { id: "all", files: { path: ["**"] }, allow: { alice: ["list", "read", "edit", "move"] } },
          { id: "inbox-create", files: { path: ["/inbox/"] }, allow: { alice: ["create"] } },
        ],
      }),
    );
    // Create never overwrites, so holding it on the moved file gives alice nothing.
    expect(await writes.move(alice, { path: "notes/x.md", to: "inbox/x.md" })).toMatchObject({ ok: true });
    expect(await read("inbox/x.md")).toBe("x");
    expect(reasons(audit)).toEqual([["move", "ok", "ok", undefined]]);
  });

  it("ADR-003 AC-9: a move or delete judges the files the writer held, never reopening a path by name", async () => {
    await writeFile(join(root, "notes", "sub", "tagged.md"), "#archive\n");
    const { writes, vault } = await setup(rules([{ id: "archive", files: { tag: ["archive"] }, deny: { alice: ["move", "delete"] } }]));
    expect(await writes.move(alice, { path: "notes", to: "moved" })).toEqual(NOT_FOUND);
    expect(await writes.delete(alice, { path: "notes" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "notes/a.md", to: "a.md" })).toMatchObject({ ok: true });
    expect(await writes.delete(alice, { path: "notes/sub/b.md" })).toMatchObject({ ok: true });
    expect(vault.gets).toEqual([]);
  });

  const SECRET = "---\nsensitive: true\n---\nPIN 4711\n";
  /** alice may do everything; a note with `sensitive: true` keeps nothing for her. */
  const sensitive = (): AccessRules => rules([{ id: "sensitive", files: { property: { sensitive: true } }, limit: { bob: ["list", "read"] } }]);

  it("ADR-003 review3 F1 (PRD-001.R10, R56): an edit of a content-hidden file answers as a missing one, whatever revision is given", async () => {
    await writeFile(join(root, "notes", "secret.md"), SECRET);
    const { tools, writes } = await setup(sensitive());
    expect(await tools.read(alice, { path: "notes/secret.md" })).toEqual(NOT_FOUND);
    const edit = (path: string, revision: string): Promise<unknown> => writes.edit(alice, { path, revision, append: "x" });
    expect(await edit("notes/nothing.md", "0".repeat(64))).toEqual(NOT_FOUND);
    for (const revision of ["0".repeat(64), sha(SECRET), sha(SECRET.replace("4711", "4712"))]) {
      expect(await edit("notes/secret.md", revision)).toEqual(NOT_FOUND);
    }
    expect(await read("notes/secret.md")).toBe(SECRET);
    // A file the caller sees still tells a stale revision apart.
    expect(await edit("notes/a.md", "0".repeat(64))).toEqual({ ok: false, outcome: "conflict", message: STALE });
  });

  it("ADR-003 review3 F1 (PRD-001.R10, R52): an edit of a file too large to judge answers as missing when its unknown content would hide it", async () => {
    await writeFile(join(root, "notes", "big.md"), "x".repeat(64));
    const { tools, writes } = await setup(sensitive(), { fileBytes: 32 });
    expect(await tools.read(alice, { path: "notes/big.md" })).toEqual(NOT_FOUND);
    expect(await writes.edit(alice, { path: "notes/big.md", revision: "0".repeat(64), append: "x" })).toEqual(NOT_FOUND);
    // Without a content rule the bound still answers.
    const plain = await setup([ALL], { fileBytes: 32 });
    expect(await plain.writes.edit(alice, { path: "notes/big.md", revision: "0".repeat(64), append: "x" })).toMatchObject({
      ok: false,
      outcome: "limit",
      message: FILE_LIMIT,
    });
  });

  it("ADR-003 review3 F3 (PRD-001.R51): a hidden file with a control character in its name changes no answer", async () => {
    await mkdir(join(root, "private"));
    await writeFile(join(root, "private", "p.md"), "hello\n");
    await writeFile(join(root, "notes", "hello.md"), "hello\n");
    const { tools, writes } = await setup(rules([{ id: "private", files: { path: ["private/"] }, limit: { bob: ["list", "read"] } }]));
    const answers = async (): Promise<unknown[]> => [
      await tools.search(alice, { query: "hello" }),
      await tools.list(alice, {}),
      await tools.list(alice, { path: "notes" }),
    ];
    const plain = await answers();
    expect(plain[0]).toMatchObject({ ok: true });
    await writeFile(join(root, "private", "a\tb.md"), "hello\n");
    await writeFile(join(root, "notes", "c\u0001d.md"), "hello\n");
    expect(await answers()).toEqual(plain);
    // A folder holding such a name is refused as not found, never an internal error.
    expect(await writes.delete(alice, { path: "notes" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "notes", to: "moved" })).toEqual(NOT_FOUND);
    expect(await read("notes/hello.md")).toBe("hello\n");
  });

  it("ADR-003 review3 F6 (PRD-001.R10, R52): a move or delete whose source path alone is denied reads nothing beneath it", async () => {
    await mkdir(join(root, "private", "deep"), { recursive: true });
    await writeFile(join(root, "private", "deep", "p.md"), "p");
    await mkdir(join(root, ".obsidian"));
    await writeFile(join(root, ".obsidian", "app.json"), "{}");
    const approved: string[] = [];
    let checkpoints = 0;
    const watched = (path: string, approve: Approve, inspection?: Inspection): [Approve, Inspection] => [
      (touched) => {
        approved.push(path);
        return approve(touched);
      },
      {
        ...inspection,
        checkpoint: () => {
          checkpoints += 1;
          inspection?.checkpoint?.();
        },
      },
    ];
    const wrap = (writer: Writer): Writer => ({
      create: writer.create.bind(writer),
      update: writer.update.bind(writer),
      move: (from, to, approve, inspection) => writer.move(from, to, ...watched(from, approve, inspection)),
      trash: (rel, approve, now, inspection) => {
        const [approval, inspected] = watched(rel, approve, inspection);
        return writer.trash(rel, approval, now, inspected);
      },
    });
    const { writes, audit } = await setup(rules([{ id: "private", files: { path: ["private/"] }, limit: { alice: ["read"] } }]), { wrap });
    expect(await writes.move(alice, { path: "private", to: "out" })).toEqual(NOT_FOUND);
    expect(await writes.delete(alice, { path: "private/deep" })).toEqual(NOT_FOUND);
    expect(await writes.delete(alice, { path: "private/deep/p.md" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: ".obsidian", to: "obsidian" })).toEqual(NOT_FOUND);
    expect(approved).toEqual([]);
    // Each call that reaches the writer checks the deadline once, before opening the source, and reads nothing beneath it; the dot folder is refused before the writer (TASK-026).
    expect(checkpoints).toBe(3);
    expect(reasons(audit)).toEqual([
      ["move", "unavailable", "limit", ["private"]],
      ["delete", "unavailable", "limit", ["private"]],
      ["delete", "unavailable", "limit", ["private"]],
      ["move", "unavailable", "denied", undefined],
    ]);
    expect(await read("private/deep/p.md")).toBe("p");
    // A source its path does not settle is inspected and approved.
    expect(await writes.delete(alice, { path: "notes/a.md" })).toMatchObject({ ok: true });
    expect(approved).toEqual(["notes/a.md"]);
  });

  it("ADR-003 review3 V2 (PRD-001.R10): a folder hidden by a path limit answers not found, whatever it holds, when a rule reads content", async () => {
    await mkdir(join(root, "private", "big"), { recursive: true });
    await mkdir(join(root, "private", "small"));
    for (let i = 0; i < 5; i++) await writeFile(join(root, "private", "big", `f${String(i)}.md`), "x");
    await writeFile(join(root, "private", "small", "f.md"), "x");
    const { tools, writes, vault } = await setup(
      rules([
        { id: "private", files: { path: ["private/"] }, limit: { bob: ["list", "read"] } },
        { id: "sensitive", files: { property: { sensitive: true } }, limit: { bob: ["list", "read"] } },
      ]),
      { bounds: { searchFiles: 3 } },
    );
    for (const path of ["private/big", "private/small", "private/none"]) {
      expect(await writes.delete(alice, { path }), path).toEqual(NOT_FOUND);
      expect(await writes.move(alice, { path, to: "out" }), path).toEqual(NOT_FOUND);
    }
    // The path settles the denial, so read, list and search open none of the hidden files.
    expect(await tools.read(alice, { path: "private/big/f0.md" })).toEqual(NOT_FOUND);
    expect(await tools.list(alice, { path: "private" })).toEqual(NOT_FOUND);
    expect(await tools.search(alice, { query: "x" })).toMatchObject({ ok: true });
    expect(vault.gets.filter((rel) => rel.startsWith("private/"))).toEqual([]);
    expect(await read("private/big/f0.md")).toBe("x");
  });

  it("ADR-003 review3 F6 (PRD-001.R52, R58): a folder holding more than MAX_HELD_BYTES moves and deletes, judged file by file", async () => {
    const size = 12 * 1024 * 1024;
    const count = Math.floor(MAX_HELD_BYTES / size) + 1;
    await mkdir(join(root, "big"));
    const blob = new Uint8Array(size).fill(7);
    for (let i = 0; i < count; i++) await writeFile(join(root, "big", `f${String(i)}.pdf`), blob);
    await writeFile(join(root, "big", "secret.md"), SECRET);
    const { writes } = await setup(sensitive(), { fileBytes: size });
    // Every file is still judged: a hidden note inside refuses the whole folder.
    expect(await writes.move(alice, { path: "big", to: "moved" })).toEqual(NOT_FOUND);
    await rm(join(root, "big", "secret.md"));
    expect(await writes.move(alice, { path: "big", to: "moved" })).toMatchObject({ ok: true });
    expect((await readdir(join(root, "moved"))).length).toBe(count);
    expect(await writes.delete(alice, { path: "moved" })).toMatchObject({ ok: true });
  });

  it("ADR-003 review3 F6 (PRD-001.R52), TASK-026 AC-4: a move or delete inspects at most bounds.searchFiles entries, and past them answers not found", async () => {
    const { writes, audit } = await setup([ALL], { bounds: { searchFiles: 1 } });
    // notes holds a.md, sub and sub/b.md: past the bound, whatever is hidden there, the answer tells no count.
    expect(await writes.move(alice, { path: "notes", to: "moved" })).toEqual(NOT_FOUND);
    expect(await writes.delete(alice, { path: "notes" })).toEqual(NOT_FOUND);
    expect(audit.records.map((record) => [record.reason, record.pathHash !== undefined])).toEqual([
      ["file-limit", true],
      ["file-limit", true],
    ]);
    expect(await read("notes/a.md")).toBe("alpha\nbeta\n");
    expect(await writes.move(alice, { path: "notes/sub", to: "moved" })).toMatchObject({ ok: true });
  });

  it("TASK-026 AC-4: the entry bound gives no count of hidden entries: adding notes until it passes changes no answer", async () => {
    await mkdir(join(root, "box"));
    await writeFile(join(root, "box", "h1.md"), "h");
    await writeFile(join(root, "box", "v1.md"), "v");
    const { writes } = await setup([{ issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**", "!box/h*"] }], { bounds: { searchFiles: 2 } });
    const answers = async (): Promise<string> =>
      JSON.stringify([await writes.move(alice, { path: "box", to: "moved" }), await writes.delete(alice, { path: "box" })]);
    // Within the bound the hidden h1.md refuses the folder; one note more passes the bound, which once answered "file limit reached".
    const within = await answers();
    expect(JSON.parse(within)).toEqual([NOT_FOUND, NOT_FOUND]);
    expect(await writes.create(alice, { path: "box/v2.md", content: "v" })).toMatchObject({ ok: true });
    expect(await answers()).toBe(within);
    expect(await read("box/h1.md")).toBe("h");
  });

  it("TASK-026 AC-1: move and delete answer byte-equal for a hidden folder and a missing one, a 300-byte segment included", async () => {
    await mkdir(join(root, ".obsidian"));
    await mkdir(join(root, "secret", "inner"), { recursive: true });
    await writeFile(join(root, "secret", "inner", "s.md"), "s");
    const long = "x".repeat(300);
    const { writes, audit } = await setup([{ issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**", "!secret/", "!gone/"] }]);
    const del = (path: string) => (): Promise<unknown> => writes.delete(alice, { path });
    const move = (path: string, to: string) => (): Promise<unknown> => writes.move(alice, { path, to });
    // Each pair: a path through a folder that exists, then the same through one that does not.
    const pairs: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["dot folder", del(`.obsidian/${long}`), del(`.gone/${long}`)],
      ["hidden folder", del(`secret/${long}`), del(`gone/${long}`)],
      ["hidden subfolder", del(`secret/inner/${long}`), del(`gone/inner/${long}`)],
      ["visible folder", del(`notes/${long}`), del(`nothere/${long}`)],
      ["hidden source", move(`secret/inner/${long}`, "m.md"), move(`gone/inner/${long}`, "m.md")],
      ["long target", move("notes/a.md", `secret/${long}/a.md`), move("notes/a.md", `gone/${long}/a.md`)],
      ["target to make", move("notes/a.md", "secret/inner/new/a.md"), move("notes/a.md", "gone/inner/new/a.md")],
      ["target under a file", move("notes/a.md", "secret/inner/s.md/a.md"), move("notes/a.md", "gone/inner/s.md/a.md")],
      ["dot target", move("notes/a.md", ".obsidian/x/a.md"), move("notes/a.md", ".gone/x/a.md")],
    ];
    for (const [name, present, absent] of pairs) {
      const answer = JSON.stringify(await present());
      expect(answer, name).toBe(JSON.stringify(await absent()));
      expect(JSON.parse(answer), name).toEqual(NOT_FOUND);
    }
    expect(audit.records.filter((record) => record.pathHash === undefined)).toEqual([]);
    expect(await read("notes/a.md")).toBe("alpha\nbeta\n");
    expect(await read("secret/inner/s.md")).toBe("s");
  });

  it.skipIf(process.getuid?.() === 0)("TASK-026 AC-1: an open the server may not make before the decision answers as missing, audited with the path hash", async () => {
    await mkdir(join(root, "secret", "inner"), { recursive: true });
    await chmod(join(root, "secret", "inner"), 0o000);
    try {
      const { writes, audit } = await setup([{ issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**", "!secret/", "!gone/"] }]);
      expect(await writes.delete(alice, { path: "secret/inner/x.md" })).toEqual(NOT_FOUND);
      expect(await writes.delete(alice, { path: "gone/inner/x.md" })).toEqual(NOT_FOUND);
      expect(await writes.move(alice, { path: "notes/a.md", to: "secret/inner/x/a.md" })).toEqual(NOT_FOUND);
      const [probe] = audit.records;
      expect(probe).toMatchObject({ outcome: "unavailable", reason: "error", pathHash: expect.any(String) as string });
    } finally {
      await chmod(join(root, "secret", "inner"), 0o755);
    }
  });

  it("TASK-026 AC-2: a write path deeper than 32 segments is refused as not found", async () => {
    const { writes } = await setup();
    const deep = (depth: number): string => [...Array.from({ length: depth - 1 }, () => "d"), "x.md"].join("/");
    expect(await writes.create(alice, { path: deep(33), content: "x" })).toEqual(NOT_FOUND);
    expect(await writes.move(alice, { path: "notes/a.md", to: deep(33) })).toEqual(NOT_FOUND);
    expect(await writes.create(alice, { path: deep(32), content: "x" })).toMatchObject({ ok: true });
    expect(await read(deep(32))).toBe("x");
  });

  it("TASK-026 AC-3: a note at depth 32 and one at the byte bound are created, then deleted", async () => {
    const { writes } = await setup();
    const deep = [...Array.from({ length: 31 }, () => "d"), "x.md"].join("/");
    // The longest path a write makes: the absolute path, a delete's 33-byte trash prefix and /.gitattributes fit 4095 bytes.
    const room = 4095 - Buffer.byteLength(root) - 1 - "/.gitattributes".length - 33;
    const long = (length: number): string => {
      const folders = Math.floor((length - 4) / 201);
      return [...Array.from({ length: folders }, () => "l".repeat(200)), "x".repeat(length - 201 * folders - 3) + ".md"].join("/");
    };
    expect(Buffer.byteLength(long(room))).toBe(room);
    expect(await writes.create(alice, { path: long(room + 1), content: "x" })).toEqual(NOT_FOUND);
    for (const path of [deep, long(room)]) {
      expect(await writes.create(alice, { path, content: "x" }), path).toMatchObject({ ok: true });
      expect(await writes.delete(alice, { path }), path).toMatchObject({ ok: true });
      await expect(readFile(join(root, path))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("PRD-001.R65 review: html, svg and css written from content or by an edit hold nothing that runs script", async () => {
    const types = { ...DEFAULT_TYPES, html: "text/html", css: "text/css", svg: "text/plain" };
    const { writes, audit } = await setup([ALL], { types });
    const refused = (problem: string, extension = "html"): unknown => ({ ok: false, outcome: "invalid", message: `${extension} contains ${problem}` });
    expect(await writes.create(alice, { path: "notes/page.html", content: "<p>hi</p><script>alert(1)</script>" })).toEqual(refused("a script element"));
    expect(await writes.create(alice, { path: "notes/x.css", content: "p { behavior: url(x.htc) }" })).toEqual(refused("css that runs script (behavior:)", "css"));
    expect(await writes.create(alice, { path: "notes/x.svg", content: '<svg onload="alert(1)"/>' })).toEqual(refused("an event handler attribute", "svg"));
    // sec-review DTD: an entity would expand to a script after the check.
    const entity = '<!DOCTYPE svg [<!ENTITY x "&#60;script&#62;alert(1)&#60;/script&#62;">]><svg>&x;</svg>';
    expect(await writes.create(alice, { path: "notes/e.svg", content: entity })).toEqual(refused("a DTD internal subset", "svg"));
    expect(audit.records.at(-1)).toMatchObject({ event: "create", outcome: "invalid", reason: "active-content" });
    await expect(readdir(join(root, "notes"))).resolves.not.toContain("page.html");
    expect(await writes.create(alice, { path: "notes/page.html", content: "<p>hi</p>" })).toMatchObject({ ok: true });
    expect(await writes.edit(alice, { path: "notes/page.html", revision: sha("<p>hi</p>"), append: '<img src=x onerror="alert(1)">' })).toEqual(
      refused("an event handler attribute"),
    );
    expect(await writes.edit(alice, { path: "notes/page.html", revision: sha("<p>hi</p>"), old: "hi", new: '<a href="javascript:alert(1)">hi</a>' })).toEqual(
      refused("a javascript: URL"),
    );
    expect(await writes.edit(alice, { path: "notes/page.html", revision: sha("<p>hi</p>"), append: '<svg><!ENTITY x "&#60;script&#62;">&x;</svg>' })).toEqual(
      refused("an entity or attribute-list declaration"),
    );
    expect(audit.records.at(-1)).toMatchObject({ event: "edit", outcome: "invalid", reason: "active-content" });
    expect(await read("notes/page.html")).toBe("<p>hi</p>");
    expect(await writes.edit(alice, { path: "notes/page.html", revision: sha("<p>hi</p>"), append: "<p>more</p>" })).toMatchObject({ ok: true });
  });

  it("PRD-001.R65 codex final recheck: xml, xht and an extension configured as html get the markup check on create, edit and move (D5)", async () => {
    // Each move source shares its target's media type, so only the content check stands between them.
    const types = { ...DEFAULT_TYPES, xml: "text/xml", xht: "text/plain", page: "text/html", sx: "text/xml", sp: "text/html" };
    const script = '<x xmlns:h="http://www.w3.org/1999/xhtml"><h:script>alert(1)</h:script></x>';
    const sources = [
      ["xml", "notes/s.sx"],
      ["xht", "notes/s.txt"],
      ["page", "notes/s.sp"],
    ] as const;
    for (const [, source] of sources) await writeFile(join(root, source), script);
    const { writes, audit } = await setup([ALL], { types });
    for (const [extension, source] of sources) {
      expect(await writes.create(alice, { path: `notes/a.${extension}`, content: script })).toEqual({ ok: false, outcome: "invalid", message: `${extension} contains a script element` });
      expect(audit.records.at(-1)).toMatchObject({ event: "create", outcome: "invalid", reason: "active-content" });
      expect(await writes.create(alice, { path: `notes/a.${extension}`, content: "<x/>" })).toMatchObject({ ok: true });
      expect(await writes.edit(alice, { path: `notes/a.${extension}`, revision: sha("<x/>"), append: script })).toEqual({
        ok: false,
        outcome: "invalid",
        message: `${extension} contains a script element`,
      });
      expect(await writes.move(alice, { path: source, to: `notes/m.${extension}` })).toEqual({ ok: false, outcome: "invalid", message: MOVED_CONTENT });
    }
    expect(await read("notes/s.txt")).toBe(script);
    await expect(readdir(join(root, "notes"))).resolves.not.toContain("m.xml");
  });

  it("PRD-001.R65 codex final recheck: a move to another extension passes the new type's content check (C3)", async () => {
    // txt and svg share a media type here, so only the content check stands between them.
    const types = { ...DEFAULT_TYPES, svg: "text/plain", html: "text/plain" };
    await writeFile(join(root, "notes", "x.txt"), '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    await writeFile(join(root, "notes", "page.txt"), "<p>hi</p><script>alert(1)</script>");
    await writeFile(join(root, "notes", "clean.txt"), '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
    const { writes, audit } = await setup([ALL], { types });
    const refused = { ok: false, outcome: "invalid", message: MOVED_CONTENT };
    expect(await writes.move(alice, { path: "notes/x.txt", to: "notes/x.svg" })).toEqual(refused);
    expect(audit.records.at(-1)).toMatchObject({ event: "move", outcome: "invalid", reason: "moved-content" });
    expect(await writes.move(alice, { path: "notes/page.txt", to: "notes/page.html" })).toEqual(refused);
    expect(await read("notes/x.txt")).toContain("onload");
    await expect(readdir(join(root, "notes"))).resolves.not.toContain("x.svg");
    expect(await writes.move(alice, { path: "notes/clean.txt", to: "notes/clean.svg" })).toMatchObject({ ok: true });
    // The same extension keeps its content unchecked, as any other move does.
    expect(await writes.move(alice, { path: "notes/x.txt", to: "notes/y.txt" })).toMatchObject({ ok: true });
  });

  it("PRD-001.R65 Fable review: a move to an upload type of markup or css checks its configured media type too (TASK-012 AC-5)", async () => {
    // cx and css share a media type here, so only the content check stands between them.
    const types = { ...DEFAULT_TYPES, cx: "text/html", css: "text/html" };
    await writeFile(join(root, "notes", "s.cx"), "<p>x</p><script>alert(1)</script>");
    await writeFile(join(root, "notes", "clean.cx"), "<p>x</p>");
    const { writes, audit } = await setup([ALL], { types });
    expect(await writes.move(alice, { path: "notes/s.cx", to: "notes/s.css" })).toEqual({ ok: false, outcome: "invalid", message: MOVED_CONTENT });
    expect(audit.records.at(-1)).toMatchObject({ event: "move", outcome: "invalid", reason: "moved-content" });
    await expect(readdir(join(root, "notes"))).resolves.not.toContain("s.css");
    expect(await writes.move(alice, { path: "notes/clean.cx", to: "notes/clean.css" })).toMatchObject({ ok: true });
  });

  it("PRD-001.R65 Fable review G: a move to a non-text upload type configured as markup checks it as markup (TASK-012 AC-13)", async () => {
    const types = { ...DEFAULT_TYPES, cx: "text/html", bmp: "text/html" };
    await writeFile(join(root, "notes", "s.cx"), "BM<p>x</p><script>alert(1)</script>");
    await writeFile(join(root, "notes", "clean.cx"), "BM<p>x</p>");
    const { writes } = await setup([ALL], { types });
    expect(await writes.move(alice, { path: "notes/s.cx", to: "notes/s.bmp" })).toEqual({ ok: false, outcome: "invalid", message: MOVED_CONTENT });
    await expect(readdir(join(root, "notes"))).resolves.not.toContain("s.bmp");
    expect(await writes.move(alice, { path: "notes/clean.cx", to: "notes/clean.bmp" })).toMatchObject({ ok: true });
  });

  it("PRD-001.R65 codex final recheck: a move to another extension needs read on the file, so its content check tells nothing to a caller without it (D3)", async () => {
    const types = { ...DEFAULT_TYPES, svg: "text/plain" };
    await writeFile(join(root, "notes", "x.txt"), '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    await writeFile(join(root, "notes", "clean.txt"), '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
    const mover: Grant = { issuer: ISSUER, subject: "alice", tools: ["move", "list"], paths: ["**"] };
    const { writes, audit } = await setup([mover], { types });
    // Refusing and passing content answer alike, as a denial.
    expect(await writes.move(alice, { path: "notes/x.txt", to: "notes/x.svg" })).toEqual(NOT_FOUND);
    expect(audit.records.at(-1)).toMatchObject({ event: "move", outcome: "unavailable" });
    expect(await writes.move(alice, { path: "notes/clean.txt", to: "notes/clean.svg" })).toEqual(NOT_FOUND);
    await expect(readdir(join(root, "notes"))).resolves.toEqual(expect.arrayContaining(["x.txt", "clean.txt"]));
    // A move within one extension checks no content, so it needs no read.
    expect(await writes.move(alice, { path: "notes/x.txt", to: "notes/y.txt" })).toMatchObject({ ok: true });
  });
});
