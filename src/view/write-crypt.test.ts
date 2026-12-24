import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAudit } from "../audit/testing.js";
import { DEFAULT_BOUNDS, DEFAULT_TYPES } from "../config/config.js";
import type { FileStat, Grant, Identity, Tools, WriteTools } from "../contracts.js";
import { FactStore, type WriteRisk } from "../policy/facts.js";
import { fakeCrypt, rulesFromGrants } from "../policy/testing.js";
import { isTextPath, mediaTypeOf, TypeVault } from "../policy/vault.js";
import type { OpenStatus, StatusResolver } from "../resolver/resolver.js";
import { revisionOf } from "../write/revision.js";
import { tempName, type Approve, type ApproveFolders, type ApproveTemp, type Inspection, type Judgment, type Writer, type Written } from "../write/writer.js";
import { createTools } from "./tools.js";
import { CRYPT_MOVE_OUT, CRYPT_REKEY, CRYPT_TEMP, CRYPT_TRASH, CRYPT_UNKNOWN, CRYPT_UNREADABLE, CRYPT_UNREQUIRED, STALE, type CryptGuard } from "./write-view.js";

const ISSUER = "https://example.cloudflareaccess.com";
const alice: Identity = { issuer: ISSUER, subject: "alice", email: "alice@example.com" };
const ALL: Grant = { issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**"] };
const NOT_FOUND = { ok: false, outcome: "unavailable", message: "not found" };
const UNREQUIRED = { ok: false, outcome: "forbidden", message: CRYPT_UNREQUIRED };
const UNKNOWN = { ok: false, outcome: "forbidden", message: CRYPT_UNKNOWN };
const MOVE_OUT = { ok: false, outcome: "forbidden", message: CRYPT_MOVE_OUT };
const TRASH = { ok: false, outcome: "forbidden", message: CRYPT_TRASH };
const REKEY = { ok: false, outcome: "forbidden", message: CRYPT_REKEY };
const STAMP = ".trash/20261220T000000Z-00000000";
const STAT: FileStat = { dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n };
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha = (text: string): string => revisionOf(utf8(text));

const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

function git(cwd: string, ...args: string[]): void {
  execFileSync(realGit, ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnv, stdio: "ignore" });
}

/** The writer's contract over files held in memory, so the view's decisions run on any platform. */
class MemoryWriter implements Writer {
  readonly files: Map<string, Uint8Array>;
  /** Each temporary path a create or update asked its policy about. */
  readonly temps: string[] = [];

  constructor(files: Record<string, string>) {
    this.files = new Map(Object.entries(files).map(([rel, text]) => [rel, utf8(text)]));
  }

  get paths(): string[] {
    return [...this.files.keys()].sort();
  }

  async create(rel: string, bytes: Uint8Array, approve: ApproveFolders = () => Promise.resolve(undefined)): Promise<Written<{ revision: string }>> {
    const refusal = await approve([], this.#temp(rel));
    if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
    if (this.files.has(rel)) return { ok: false, reason: "exists" };
    this.files.set(rel, bytes);
    return { ok: true, revision: revisionOf(bytes) };
  }

  /** The path the writer would first write content bound for `rel` at. */
  #temp(rel: string): string {
    const temp = join(dirname(rel), tempName(basename(rel)));
    this.temps.push(temp);
    return temp;
  }

  async update(
    rel: string,
    revision: string,
    _maxBytes: number,
    change: (current: Uint8Array) => Uint8Array | string,
    judge: (current: Uint8Array) => string | undefined = () => undefined,
    approve: ApproveTemp = () => Promise.resolve(undefined),
  ): Promise<Written<{ revision: string }>> {
    const current = this.files.get(rel);
    if (current === undefined) return { ok: false, reason: "missing" };
    const refusal = judge(current);
    if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
    if (revisionOf(current) !== revision) return { ok: false, reason: "conflict" };
    const next = change(current);
    if (typeof next === "string") return { ok: false, reason: "refused", refusal: next };
    const barred = await approve(this.#temp(rel));
    if (barred !== undefined) return { ok: false, reason: "refused", refusal: barred };
    this.files.set(rel, next);
    return { ok: true, revision: revisionOf(next) };
  }

  move(from: string, to: string, approve: Approve, inspection: Inspection = {}): Promise<Written<object>> {
    return this.#rename(from, to, approve, inspection);
  }

  async trash(rel: string, approve: Approve, _now?: Date, inspection: Inspection = {}): Promise<Written<{ trash: string }>> {
    const trash = `${STAMP}/${rel}`;
    const moved = await this.#rename(rel, trash, approve, inspection, trash);
    return moved.ok ? { ok: true, trash } : moved;
  }

  async #rename(from: string, to: string, approve: Approve, inspection: Inspection, trash?: string): Promise<Written<object>> {
    const kind = this.files.has(from) ? "file" : "folder";
    const beneath = this.paths.filter((rel) => rel.startsWith(`${from}/`));
    if (kind === "folder" && beneath.length === 0) return { ok: false, reason: "missing" };
    const source = inspection.source?.(kind);
    if (source !== undefined) return { ok: false, reason: "refused", refusal: source };
    const sources = kind === "file" ? [from] : beneath;
    const judged = new Map<string, Judgment>();
    for (const rel of sources) {
      const status: OpenStatus = { ok: true, file: { rel, bytes: this.files.get(rel) ?? new Uint8Array(), stat: STAT } };
      if (inspection.judge !== undefined) judged.set(rel, inspection.judge(status));
    }
    const entries = kind === "file" ? [] : beneath.map((rel) => ({ rel: rel.slice(from.length + 1), kind: "file" as const }));
    const refusal = await approve({ kind, entries, made: [], judged, ...(trash === undefined ? {} : { trash }) });
    if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
    for (const rel of sources) {
      const target = to + rel.slice(from.length);
      if (this.files.has(target)) return { ok: false, reason: "exists" };
    }
    for (const rel of sources) {
      this.files.set(to + rel.slice(from.length), this.files.get(rel) ?? new Uint8Array());
      this.files.delete(rel);
    }
    return { ok: true };
  }
}

const FILES = {
  "notes/a.md": "alpha",
  "notes/sub/b.md": "beta",
  "notes/sub/deep/c.md": "gamma",
  "secret/s.md": "sigma",
};

describe("TASK-020: writes at git-crypt paths need the filter's required setting", () => {
  let top: string;

  beforeEach(async () => {
    top = await realpath(await mkdtemp(join(tmpdir(), "write-crypt-")));
    git(top, "init", "-q");
    await writeFile(join(top, ".gitattributes"), "secret/** filter=git-crypt\n");
  });

  afterEach(async () => {
    await rm(top, { recursive: true, force: true });
  });

  /** The write tools over a memory writer; the guard is the real FactStore on `root` unless `crypt` replaces it. */
  function setup(
    options: { grants?: Grant[]; crypt?: CryptGuard; root?: string } = {},
  ): { tools: Tools; writes: WriteTools; writer: MemoryWriter; audit: FakeAudit } {
    const writer = new MemoryWriter(FILES);
    const audit = new FakeAudit();
    const facts = new FactStore({ root: options.root ?? top, maxContentBytes: DEFAULT_BOUNDS.fileBytes, git: realGit });
    const resolver = {
      openStatus: (rel: string): Promise<OpenStatus> => {
        const bytes = writer.files.get(rel);
        return Promise.resolve(bytes === undefined ? { ok: false, reason: "missing" } : { ok: true, file: { rel, bytes, stat: STAT } });
      },
    } as unknown as StatusResolver;
    const textPath = (rel: string): boolean => isTextPath(DEFAULT_TYPES, rel);
    const tools = createTools({
      vault: new TypeVault({ types: DEFAULT_TYPES }, resolver),
      audit,
      access: rulesFromGrants(options.grants ?? [ALL]),
      facts,
      bounds: DEFAULT_BOUNDS,
      searchable: textPath,
      now: () => new Date("2026-12-20T10:20:30.000Z"),
      writes: { writer, crypt: options.crypt ?? facts, textPath, mediaType: (rel) => mediaTypeOf(DEFAULT_TYPES, rel) },
    });
    return { tools, writes: tools.writes as WriteTools, writer, audit };
  }

  /** Every write that would put content under `secret/`, with what each must leave or make there. */
  const covered = (writes: WriteTools): [string, Promise<unknown>, string[]][] => [
    ["create", writes.create(alice, { path: "secret/new.md", content: "new" }), ["secret/new.md"]],
    ["edit", writes.edit(alice, { path: "secret/s.md", revision: sha("sigma"), append: "!" }), []],
    ["move", writes.move(alice, { path: "notes/a.md", to: "secret/a.md" }), ["secret/a.md"]],
    ["folder move", writes.move(alice, { path: "notes/sub", to: "secret/sub" }), ["secret/sub/b.md", "secret/sub/deep/c.md"]],
  ];

  it.each([[undefined], ["false"], ["maybe"]])(
    "TASK-020 AC-1: create, edit and a move's targets are refused, unchanged, while required is %s",
    async (value) => {
      if (value !== undefined) git(top, "config", "filter.git-crypt.required", value);
      const { writes, writer } = setup();
      for (const [name, write] of covered(writes)) expect(await write, name).toEqual(UNREQUIRED);
      expect(writer.paths).toEqual(Object.keys(FILES).sort());
      expect(new TextDecoder().decode(writer.files.get("secret/s.md"))).toBe("sigma");
    },
  );

  it("TASK-020 AC-1: a folder move is refused when only a file deep in it lands at a covered path", async () => {
    await writeFile(join(top, ".gitattributes"), "moved/deep/** filter=git-crypt\n");
    const { writes, writer } = setup();
    expect(await writes.move(alice, { path: "notes/sub", to: "moved" })).toEqual(UNREQUIRED);
    expect(writer.paths).toEqual(Object.keys(FILES).sort());
  });

  it.each([["true"], ["yes"], ["on"], ["1"]])("TASK-020 AC-2: the same writes succeed once required is %s", async (value) => {
    git(top, "config", "filter.git-crypt.required", value);
    const { writes, writer } = setup();
    const made: string[] = [];
    for (const [name, write, paths] of covered(writes)) {
      expect(await write, name).toMatchObject({ ok: true });
      made.push(...paths);
    }
    for (const path of made) expect(writer.files.has(path), path).toBe(true);
    expect(new TextDecoder().decode(writer.files.get("secret/s.md"))).toBe("sigma!");
  });

  it("TASK-020 AC-3: the refusal names the setting and the command that fixes it", () => {
    expect(CRYPT_UNREQUIRED).toContain("filter.git-crypt.required");
    expect(CRYPT_UNREQUIRED).toContain("`git config filter.git-crypt.required true` in the vault's repository");
    // A fixed text: no path, key name or content is put into it.
    expect(CRYPT_UNKNOWN).not.toMatch(/secret|sigma/u);
  });

  it("TASK-020 AC-3: a setting git could not read is refused with a message and reason that say so, naming no key", async () => {
    const { writes, audit } = setup({ crypt: fakeCrypt(() => "unreadable") });
    expect(await writes.move(alice, { path: "notes/a.md", to: "secret/a.md" })).toMatchObject({ ok: false, outcome: "forbidden", message: CRYPT_UNREADABLE });
    expect(audit.records.map((record) => record.reason)).toEqual(["git-crypt-unreadable"]);
    expect(CRYPT_UNREADABLE).toContain("could not be read");
    expect(CRYPT_UNREADABLE).not.toMatch(/filter\.|required|missing|not set/u);
  });

  it("TASK-020 AC-3: the audit record hashes the paths and names the reason", async () => {
    const { writes, audit } = setup();
    await writes.move(alice, { path: "notes/a.md", to: "secret/a.md" });
    expect(audit.records).toEqual([
      {
        time: "2026-12-20T10:20:30.000Z",
        identity: `${ISSUER}#alice`,
        event: "move",
        pathHash: "hash(notes/a.md)",
        toHash: "hash(secret/a.md)",
        rule: "git-crypt",
        bytes: 0,
        outcome: "forbidden",
        reason: "git-crypt-unrequired",
      },
    ]);
  });

  it("TASK-020 AC-3: a caller the access rules refuse gets the answer it got before, and coverage is not probed for it", async () => {
    const grants: Grant[] = [{ issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["notes/**"] }];
    const answers = async (crypt: CryptGuard): Promise<unknown[]> => {
      const { writes } = setup({ grants, crypt });
      return [
        await writes.create(alice, { path: "secret/new.md", content: "new" }),
        await writes.edit(alice, { path: "secret/s.md", revision: sha("sigma"), append: "!" }),
        await writes.move(alice, { path: "notes/a.md", to: "secret/a.md" }),
        await writes.move(alice, { path: "notes/sub", to: "secret/sub" }),
      ];
    };
    const guard = fakeCrypt(() => "unrequired");
    const refused = await answers(guard);
    expect(refused).toEqual(await answers(fakeCrypt()));
    expect(refused).toEqual([NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND]);
    expect(guard.asked).toEqual([]);
  });

  it("TASK-020 AC-3: an edit tells of coverage only after its other checks, and a create only where it may write", async () => {
    const { writes } = setup();
    expect(await writes.edit(alice, { path: "secret/s.md", revision: sha("stale"), append: "!" })).toEqual({
      ok: false,
      outcome: "conflict",
      message: STALE,
    });
    expect(await writes.edit(alice, { path: "secret/missing.md", revision: sha("x"), append: "!" })).toEqual(NOT_FOUND);
    expect(await writes.edit(alice, { path: "secret/s.md", revision: sha("sigma"), old: "absent", new: "x" })).toMatchObject({ outcome: "invalid" });
    expect(await writes.create(alice, { path: "secret/x.exe", content: "x" })).toEqual(NOT_FOUND);
    expect(await writes.create(alice, { path: ".git/secret/x.md", content: "x" })).toEqual(NOT_FOUND);
  });

  it("TASK-020 AC-4: a setting changed while the server runs decides the next write", async () => {
    const { writes } = setup();
    const create = (name: string): Promise<unknown> => writes.create(alice, { path: `secret/${name}.md`, content: "x" });
    expect(await create("one")).toEqual(UNREQUIRED);
    git(top, "config", "filter.git-crypt.required", "true");
    expect(await create("two")).toMatchObject({ ok: true });
    git(top, "config", "filter.git-crypt.required", "false");
    expect(await create("three")).toEqual(UNREQUIRED);
  });

  it.each<[string, (rel: string) => WriteRisk]>([
    ["every path", () => "unknown"],
    ["one path among several", (rel) => (rel === "secret/sub/deep/c.md" || !rel.startsWith("secret/sub/") ? "unknown" : "unrequired")],
  ])("TASK-020 AC-5: unknown coverage of %s refuses the write", async (_name, risk) => {
    const { writes, writer } = setup({ crypt: fakeCrypt(risk) });
    for (const [name, write] of covered(writes)) expect(await write, name).toEqual(UNKNOWN);
    expect(writer.paths).toEqual(Object.keys(FILES).sort());
  });

  it("TASK-020 AC-5: a guard that leaves a path out, or fails, refuses the write", async () => {
    const ignored = (): Promise<ReadonlySet<string>> => Promise.resolve(new Set());
    const filterOf = (): Promise<ReadonlyMap<string, string | undefined>> => Promise.resolve(new Map());
    const silent = setup({ crypt: { writeRisk: () => Promise.resolve(new Map()), ignored, filterOf } });
    expect(await silent.writes.create(alice, { path: "notes/new.md", content: "x" })).toEqual(UNKNOWN);
    const failing = setup({ crypt: { writeRisk: () => Promise.reject(new Error("probe")), ignored, filterOf } });
    // A failure before the policy allowed the write answers as missing (TASK-026 AC-1), audited as an error.
    expect(await failing.writes.create(alice, { path: "notes/new.md", content: "x" })).toEqual(NOT_FOUND);
    expect(await failing.writes.move(alice, { path: "notes/a.md", to: "notes/z.md" })).toEqual(NOT_FOUND);
    expect(failing.audit.records.map((record) => record.reason)).toEqual(["error", "error"]);
    expect(failing.writer.paths).toEqual(Object.keys(FILES).sort());
  });

  it("TASK-020 AC-5: a vault copied without its repository, whose .gitattributes mentions git-crypt, refuses every write of content", async () => {
    const copied = await realpath(await mkdtemp(join(tmpdir(), "write-crypt-copy-")));
    try {
      await writeFile(join(copied, ".gitattributes"), "secret/** filter=git-crypt\n");
      const { writes, writer, audit } = setup({ root: copied });
      expect(await writes.create(alice, { path: "notes/new.md", content: "x" })).toEqual(UNKNOWN);
      expect(await writes.edit(alice, { path: "notes/a.md", revision: sha("alpha"), append: "!" })).toEqual(UNKNOWN);
      expect(await writes.move(alice, { path: "notes/a.md", to: "notes/z.md" })).toEqual(UNKNOWN);
      expect(writer.paths).toEqual(Object.keys(FILES).sort());
      expect(audit.records.map((record) => [record.outcome, record.reason, record.rule])).toEqual([
        ["forbidden", "git-crypt-unknown", "git-crypt"],
        ["forbidden", "git-crypt-unknown", "git-crypt"],
        ["forbidden", "git-crypt-unknown", "git-crypt"],
      ]);
    } finally {
      await rm(copied, { recursive: true, force: true });
    }
  });

  it("TASK-020 AC-5: without a git binary, writes succeed in a vault in no repository and are refused beside a .git entry", async () => {
    const plain = await realpath(await mkdtemp(join(tmpdir(), "write-crypt-plain-")));
    try {
      const facts = (root: string): FactStore =>
        new FactStore({ root, maxContentBytes: DEFAULT_BOUNDS.fileBytes, git: join(plain, "no-such-git") });
      const free = setup({ crypt: facts(plain) });
      expect(await free.writes.create(alice, { path: "secret/new.md", content: "x" })).toMatchObject({ ok: true });
      expect(await free.writes.edit(alice, { path: "notes/a.md", revision: sha("alpha"), append: "!" })).toMatchObject({ ok: true });
      expect(await free.writes.move(alice, { path: "notes/sub", to: "secret/sub" })).toMatchObject({ ok: true });
      const inRepo = setup({ crypt: facts(top) });
      expect(await inRepo.writes.create(alice, { path: "notes/new.md", content: "x" })).toEqual(UNKNOWN);
      expect(await inRepo.writes.move(alice, { path: "notes/a.md", to: "notes/z.md" })).toEqual(UNKNOWN);
      expect(inRepo.writer.paths).toEqual(Object.keys(FILES).sort());
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it("TASK-020 AC-5: content bound for a repository nested under the root is refused", async () => {
    git(top, "config", "filter.git-crypt.required", "true");
    await mkdir(join(top, "inner"));
    git(join(top, "inner"), "init", "-q");
    const { writes, writer } = setup();
    expect(await writes.create(alice, { path: "inner/new.md", content: "x" })).toEqual(UNKNOWN);
    expect(await writes.move(alice, { path: "notes/sub", to: "inner/sub" })).toEqual(UNKNOWN);
    expect(await writes.create(alice, { path: "secret/new.md", content: "x" })).toMatchObject({ ok: true });
    expect(writer.paths).toEqual([...Object.keys(FILES), "secret/new.md"].sort());
  });

  it("TASK-020 AC-6: paths no git-crypt filter covers are written as before, required or not", async () => {
    const { writes, writer } = setup();
    expect(await writes.create(alice, { path: "notes/new.md", content: "new" })).toMatchObject({ ok: true, value: { revision: sha("new") } });
    expect(await writes.edit(alice, { path: "notes/a.md", revision: sha("alpha"), append: "!" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "notes/a.md", to: "notes/moved.md" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "notes/sub", to: "other/sub" })).toMatchObject({ ok: true });
    expect(writer.paths).toEqual(["notes/moved.md", "notes/new.md", "other/sub/b.md", "other/sub/deep/c.md", "secret/s.md"]);
  });

  it("TASK-020 AC-6: reads never ask the guard, and with writes off there is no write tool", async () => {
    const guard = fakeCrypt((rel) => (rel.startsWith("secret/") ? "unrequired" : "none"));
    const { tools } = setup({ crypt: guard });
    expect(await tools.read(alice, { path: "secret/s.md" })).toMatchObject({ ok: true, value: { text: "sigma" } });
    expect(guard.asked).toEqual([]);
    const off = createTools({
      vault: new TypeVault({ types: DEFAULT_TYPES }, {} as StatusResolver),
      audit: new FakeAudit(),
      access: rulesFromGrants([ALL]),
      bounds: DEFAULT_BOUNDS,
    });
    expect(off.writes).toBeUndefined();
  });

  it.each<[string, string, string, boolean]>([
    ["a folder pattern", "secret/** filter=git-crypt\n", "", true],
    ["an extension pattern", "*.md filter=git-crypt\n", "", true],
    ["an exact name", "secret/new.md filter=git-crypt\nsecret/s.md filter=git-crypt\n", "", false],
    ["a name prefix", "secret/new* filter=git-crypt\nsecret/s* filter=git-crypt\n", "", false],
    ["a pattern that leaves dot files out", "secret/** filter=git-crypt\n.gvm-* !filter\n", "", false],
    ["another key for dot files", "secret/** filter=git-crypt\n.* filter=git-crypt-other\n", "", false],
    ["an exact name, the temporary name ignored", "secret/new.md filter=git-crypt\nsecret/s.md filter=git-crypt\n", ".gvm-*\n", true],
    ["another key for dot files, the temporary name ignored", "secret/** filter=git-crypt\n.* filter=git-crypt-other\n", ".gvm-*\n", true],
  ])("TASK-034 AC-2: with coverage by %s, a create and an edit go through only when their temporary file is as safe", async (_name, attributes, ignore, allowed) => {
    await writeFile(join(top, ".gitattributes"), attributes);
    await writeFile(join(top, ".gitignore"), ignore);
    git(top, "config", "filter.git-crypt.required", "true");
    git(top, "config", "filter.git-crypt-other.required", "true");
    const { writes, writer, audit } = setup();
    const answers = [
      await writes.create(alice, { path: "secret/new.md", content: "new" }),
      await writes.edit(alice, { path: "secret/s.md", revision: sha("sigma"), append: "!" }),
    ];
    expect(writer.temps).toHaveLength(2);
    if (allowed) {
      for (const answer of answers) expect(answer).toMatchObject({ ok: true });
      return;
    }
    const refused = { ok: false, outcome: "forbidden", message: CRYPT_TEMP };
    expect(answers).toEqual([refused, refused]);
    expect(writer.paths).toEqual(Object.keys(FILES).sort());
    expect(new TextDecoder().decode(writer.files.get("secret/s.md"))).toBe("sigma");
    expect(audit.records.map(({ reason, rule, path }) => [reason, rule, path])).toEqual([
      ["git-crypt-temporary", "git-crypt", undefined],
      ["git-crypt-temporary", "git-crypt", undefined],
    ]);
  });

  it("TASK-034 AC-2: a note git-crypt does not cover is written whatever covers its temporary file", async () => {
    await writeFile(join(top, ".gitattributes"), "*.md filter=git-crypt\nnotes/a.md !filter\n");
    const { writes } = setup();
    expect(await writes.edit(alice, { path: "notes/a.md", revision: sha("alpha"), append: "!" })).toMatchObject({ ok: true });
  });

  it("TASK-034 AC-3: a caller learns of the temporary file's coverage only after every other check", async () => {
    await writeFile(join(top, ".gitattributes"), "secret/s.md filter=git-crypt\n");
    git(top, "config", "filter.git-crypt.required", "true");
    const { writes, writer } = setup();
    expect(await writes.edit(alice, { path: "secret/s.md", revision: sha("stale"), append: "!" })).toMatchObject({ message: STALE });
    expect(await writes.edit(alice, { path: "secret/s.md", revision: sha("sigma"), old: "absent", new: "x" })).toMatchObject({ outcome: "invalid" });
    const outside = setup({ grants: [{ issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["notes/**"] }] });
    expect(await outside.writes.edit(alice, { path: "secret/s.md", revision: sha("sigma"), append: "!" })).toEqual(NOT_FOUND);
    expect([...writer.temps, ...outside.writer.temps]).toEqual([]);
  });
});

describe("TASK-022: a move or delete never takes a note out of git-crypt coverage", () => {
  let top: string;
  const made: string[] = [];
  const ALL_FILES = { ...FILES, "secret/deep/t.md": "tau", "mixed/plain.md": "pi", "mixed/hidden/h.md": "eta" };
  const UNCHANGED = Object.keys(ALL_FILES).sort();
  const ATTRIBUTES = "secret/** filter=git-crypt\nvault/** filter=git-crypt-other\nmixed/hidden/** filter=git-crypt\n";

  beforeEach(async () => {
    top = await realpath(await mkdtemp(join(tmpdir(), "trash-crypt-")));
    made.push(top);
    git(top, "init", "-q");
    await writeFile(join(top, ".gitattributes"), ATTRIBUTES);
    git(top, "config", "filter.git-crypt.required", "true");
    git(top, "config", "filter.git-crypt-other.required", "true");
  });

  afterEach(async () => {
    for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  function setup(
    options: { crypt?: CryptGuard; root?: string; git?: string; grants?: Grant[] } = {},
  ): { tools: Tools; writes: WriteTools; writer: MemoryWriter; audit: FakeAudit } {
    const writer = new MemoryWriter(ALL_FILES);
    const audit = new FakeAudit();
    const facts = new FactStore({ root: options.root ?? top, maxContentBytes: DEFAULT_BOUNDS.fileBytes, git: options.git ?? realGit });
    const resolver = {
      openStatus: (rel: string): Promise<OpenStatus> => {
        const bytes = writer.files.get(rel);
        return Promise.resolve(bytes === undefined ? { ok: false, reason: "missing" } : { ok: true, file: { rel, bytes, stat: STAT } });
      },
    } as unknown as StatusResolver;
    const textPath = (rel: string): boolean => isTextPath(DEFAULT_TYPES, rel);
    const tools = createTools({
      vault: new TypeVault({ types: DEFAULT_TYPES }, resolver),
      audit,
      access: rulesFromGrants(options.grants ?? [ALL]),
      facts,
      bounds: DEFAULT_BOUNDS,
      searchable: textPath,
      now: () => new Date("2026-12-20T10:20:30.000Z"),
      writes: { writer, crypt: options.crypt ?? facts, textPath, mediaType: (rel) => mediaTypeOf(DEFAULT_TYPES, rel) },
    });
    return { tools, writes: tools.writes as WriteTools, writer, audit };
  }

  it("TASK-022 AC-1: a covered file moved to an uncovered path is refused, alone or anywhere in a moved folder", async () => {
    const { writes, writer } = setup();
    expect(await writes.move(alice, { path: "secret/s.md", to: "notes/s.md" })).toEqual(MOVE_OUT);
    expect(await writes.move(alice, { path: "secret", to: "open" })).toEqual(MOVE_OUT);
    expect(await writes.move(alice, { path: "secret/deep", to: "notes/deep" })).toEqual(MOVE_OUT);
    // Only mixed/hidden/h.md is covered; the folder's other file is not.
    expect(await writes.move(alice, { path: "mixed", to: "blend" })).toEqual(MOVE_OUT);
    expect(writer.paths).toEqual(UNCHANGED);
  });

  it("TASK-022 AC-1: a move out is refused whether or not the source's filter is required", async () => {
    git(top, "config", "--unset", "filter.git-crypt.required");
    const { writes, writer } = setup();
    expect(await writes.move(alice, { path: "secret/s.md", to: "notes/s.md" })).toEqual(MOVE_OUT);
    expect(writer.paths).toEqual(UNCHANGED);
  });

  it("TASK-022 AC-1: covered to covered under the same key, and uncovered to anywhere, are allowed", async () => {
    const { writes, writer } = setup();
    expect(await writes.move(alice, { path: "secret/s.md", to: "secret/renamed.md" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "secret/deep", to: "secret/low" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "notes/sub/b.md", to: "vault/b.md" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "notes/a.md", to: "secret/a.md" })).toMatchObject({ ok: true });
    expect(await writes.move(alice, { path: "notes/sub", to: "other/sub" })).toMatchObject({ ok: true });
    // A folder whose covered file stays covered where it lands.
    await writeFile(join(top, ".gitattributes"), `${ATTRIBUTES}blend/hidden/** filter=git-crypt\n`);
    expect(await writes.move(alice, { path: "mixed", to: "blend" })).toMatchObject({ ok: true });
    expect(writer.paths).toEqual(
      ["blend/hidden/h.md", "blend/plain.md", "other/sub/deep/c.md", "secret/a.md", "secret/low/t.md", "secret/renamed.md", "vault/b.md"].sort(),
    );
  });

  it("TASK-022 AC-1: TASK-020's required check still decides a covered destination", async () => {
    git(top, "config", "--unset", "filter.git-crypt-other.required");
    const { writes, writer } = setup();
    expect(await writes.move(alice, { path: "notes/a.md", to: "vault/a.md" })).toEqual(UNREQUIRED);
    git(top, "config", "--unset", "filter.git-crypt.required");
    expect(await writes.move(alice, { path: "secret/s.md", to: "secret/z.md" })).toEqual(UNREQUIRED);
    expect(writer.paths).toEqual(UNCHANGED);
  });

  it("TASK-022 AC-2: a delete of a covered file, alone or in a deleted folder, is refused while .trash/ is neither covered nor ignored", async () => {
    const { writes, writer } = setup();
    expect(await writes.delete(alice, { path: "secret/s.md" })).toEqual(TRASH);
    expect(await writes.delete(alice, { path: "secret" })).toEqual(TRASH);
    expect(await writes.delete(alice, { path: "mixed" })).toEqual(TRASH);
    git(top, "config", "--unset", "filter.git-crypt.required");
    expect(await writes.delete(alice, { path: "secret/s.md" })).toEqual(TRASH);
    expect(writer.paths).toEqual(UNCHANGED);
  });

  it("TASK-022 AC-2: the path judged is the one the writer moves the file to", async () => {
    const guard = fakeCrypt((rel) => (rel.startsWith("secret/") ? "required" : "none"));
    const { writes } = setup({ crypt: guard });
    expect(await writes.delete(alice, { path: "secret" })).toEqual(TRASH);
    expect([...guard.asked].sort()).toEqual(
      ["secret/deep/t.md", "secret/s.md", `${STAMP}/secret/deep/t.md`, `${STAMP}/secret/s.md`].sort(),
    );
    expect([...guard.askedIgnored].sort()).toEqual([`${STAMP}/secret/deep/t.md`, `${STAMP}/secret/s.md`]);
  });

  it.each([
    ["covering .trash/ with git-crypt", ".gitattributes", `${ATTRIBUTES}.trash/** filter=git-crypt\n`],
    ["ignoring .trash/", ".gitignore", ".trash/\n"],
  ])("TASK-022 AC-2: %s allows the delete", async (_name, file, text) => {
    await writeFile(join(top, file), text);
    const { writes, writer } = setup();
    expect(await writes.delete(alice, { path: "secret/s.md" })).toMatchObject({ ok: true });
    expect(await writes.delete(alice, { path: "mixed" })).toMatchObject({ ok: true });
    expect(writer.paths).toContain(`${STAMP}/secret/s.md`);
    expect(writer.paths).toContain(`${STAMP}/mixed/hidden/h.md`);
  });

  it("TASK-022 AC-2: a trash folder covered by a filter that is not required takes no delete, as a move's covered target takes no move", async () => {
    await writeFile(join(top, ".gitattributes"), `${ATTRIBUTES}.trash/** filter=git-crypt\n`);
    git(top, "config", "--unset", "filter.git-crypt.required");
    const { writes, writer, audit } = setup();
    expect(await writes.delete(alice, { path: "secret/s.md" })).toEqual(UNREQUIRED);
    expect(await writes.delete(alice, { path: "mixed" })).toEqual(UNREQUIRED);
    // An uncovered note lands at the same covered path.
    expect(await writes.delete(alice, { path: "notes/a.md" })).toEqual(UNREQUIRED);
    expect(writer.paths).toEqual(UNCHANGED);
    expect(audit.records.map((record) => record.reason)).toEqual(Array(3).fill("git-crypt-unrequired"));
    // Ignoring the trash as well does not lift it: the covered path is judged first.
    await writeFile(join(top, ".gitignore"), ".trash/\n");
    expect(await writes.delete(alice, { path: "secret/s.md" })).toEqual(UNREQUIRED);
    git(top, "config", "filter.git-crypt.required", "true");
    expect(await writes.delete(alice, { path: "secret/s.md" })).toMatchObject({ ok: true });
    expect(await writes.delete(alice, { path: "notes/a.md" })).toMatchObject({ ok: true });
  });

  it("TASK-022 AC-2: an ignore rule that leaves one trashed file out does not allow the delete", async () => {
    await writeFile(join(top, ".gitignore"), ".trash/**/s.md\n");
    const { writes, writer } = setup();
    expect(await writes.delete(alice, { path: "secret/s.md" })).toMatchObject({ ok: true });
    expect(await writes.delete(alice, { path: "secret" })).toEqual(TRASH);
    expect(writer.paths).toContain("secret/deep/t.md");
  });

  it("TASK-022 AC-2: ignoring the destination does not allow a move, only a delete", async () => {
    await writeFile(join(top, ".gitignore"), "notes/\n.trash/\n");
    const { writes } = setup();
    expect(await writes.move(alice, { path: "secret/s.md", to: "notes/s.md" })).toEqual(MOVE_OUT);
  });

  it("TASK-022 AC-7: a covered file bound for a path under another git-crypt key is refused, moved or deleted, alone or in a folder", async () => {
    await writeFile(join(top, ".gitattributes"), `${ATTRIBUTES}.trash/** filter=git-crypt-other\nblend/hidden/** filter=git-crypt-other\n`);
    const { writes, writer, audit } = setup();
    expect(await writes.move(alice, { path: "secret/s.md", to: "vault/s.md" })).toEqual(REKEY);
    expect(await writes.move(alice, { path: "secret", to: "vault/all" })).toEqual(REKEY);
    // Only mixed/hidden/h.md changes key; the folder's other file is uncovered at both ends.
    expect(await writes.move(alice, { path: "mixed", to: "blend" })).toEqual(REKEY);
    expect(await writes.delete(alice, { path: "secret/s.md" })).toEqual(REKEY);
    expect(await writes.delete(alice, { path: "mixed" })).toEqual(REKEY);
    // Neither an ignored trash path nor an unset required setting changes the answer.
    await writeFile(join(top, ".gitignore"), ".trash/\n");
    git(top, "config", "--unset", "filter.git-crypt-other.required");
    expect(await writes.delete(alice, { path: "secret/s.md" })).toEqual(REKEY);
    expect(await writes.move(alice, { path: "secret/s.md", to: "vault/s.md" })).toEqual(REKEY);
    expect(writer.paths).toEqual(UNCHANGED);
    expect(new Set(audit.records.map((record) => [record.outcome, record.reason, record.rule].join(" ")))).toEqual(
      new Set(["forbidden git-crypt-rekeys git-crypt"]),
    );
    // An uncovered note may land under either key, and a covered one may be deleted once the trash is under its own.
    git(top, "config", "filter.git-crypt-other.required", "true");
    expect(await writes.delete(alice, { path: "notes/a.md" })).toMatchObject({ ok: true });
    await writeFile(join(top, ".gitattributes"), `${ATTRIBUTES}.trash/** filter=git-crypt\n`);
    expect(await writes.delete(alice, { path: "secret/s.md" })).toMatchObject({ ok: true });
  });

  it("TASK-022 AC-7: the key is asked only for files covered at both ends, and an unnamed filter there refuses as unknown", async () => {
    const risk = (rel: string): WriteRisk => (rel.startsWith("secret/") || rel.startsWith("vault/") ? "required" : "none");
    const guard = fakeCrypt(risk, () => false, (rel) => (rel.startsWith("vault/") ? "git-crypt-other" : "git-crypt"));
    const { writes, writer } = setup({ crypt: guard });
    const askedFilter: string[] = [];
    const filterOf = guard.filterOf.bind(guard);
    const spied: CryptGuard = { ...guard, filterOf: (rels) => (askedFilter.push(...rels), filterOf(rels)) };
    const viaSpy = setup({ crypt: spied });
    expect(await viaSpy.writes.move(alice, { path: "notes/a.md", to: "vault/a.md" })).toMatchObject({ ok: true });
    expect(await viaSpy.writes.move(alice, { path: "notes/sub", to: "other/sub" })).toMatchObject({ ok: true });
    expect(askedFilter).toEqual([]);
    expect(await viaSpy.writes.move(alice, { path: "secret/s.md", to: "vault/s.md" })).toEqual(REKEY);
    expect(askedFilter).toEqual(["secret/s.md", "vault/s.md"]);
    expect(await writes.move(alice, { path: "secret/s.md", to: "secret/z.md" })).toMatchObject({ ok: true });
    const silent = setup({ crypt: { ...guard, filterOf: () => Promise.resolve(new Map()) } });
    expect(await silent.writes.move(alice, { path: "secret/s.md", to: "secret/z.md" })).toEqual(UNKNOWN);
    expect(silent.writer.paths).toEqual(UNCHANGED);
    expect(writer.paths).toContain("secret/z.md");
  });

  it.each<[string, (rel: string) => WriteRisk]>([
    ["the source", (rel) => (rel.startsWith("secret/") ? "unknown" : "none")],
    ["the destination", (rel) => (rel.startsWith("secret/") ? "required" : "unknown")],
    ["one file among several", (rel) => (rel.endsWith("/t.md") ? "unknown" : "none")],
  ])("TASK-022 AC-3: unknown coverage of %s refuses the move and the delete", async (_name, risk) => {
    const { writes, writer } = setup({ crypt: fakeCrypt(risk, () => true) });
    expect(await writes.move(alice, { path: "secret", to: "open" })).toEqual(UNKNOWN);
    expect(await writes.delete(alice, { path: "secret" })).toEqual(UNKNOWN);
    expect(writer.paths).toEqual(UNCHANGED);
  });

  it("TASK-022 AC-3: a failing probe, a guard that leaves a path out, or no git binary beside a .git entry refuses", async () => {
    const ignored = (): Promise<ReadonlySet<string>> => Promise.resolve(new Set());
    const filterOf = (): Promise<ReadonlyMap<string, string | undefined>> => Promise.resolve(new Map());
    const silent = setup({ crypt: { writeRisk: () => Promise.resolve(new Map()), ignored, filterOf } });
    expect(await silent.writes.delete(alice, { path: "notes/a.md" })).toEqual(UNKNOWN);
    const failing = setup({ crypt: { writeRisk: () => Promise.reject(new Error("probe")), ignored, filterOf } });
    // A failure before the policy allowed the write answers as missing (TASK-026 AC-1).
    expect(await failing.writes.delete(alice, { path: "notes/a.md" })).toEqual(NOT_FOUND);
    const gitless = setup({ git: join(top, "no-such-git") });
    expect(await gitless.writes.delete(alice, { path: "notes/a.md" })).toEqual(UNKNOWN);
    expect(await gitless.writes.move(alice, { path: "secret/s.md", to: "notes/s.md" })).toEqual(UNKNOWN);
    const unignorable = setup({
      crypt: { writeRisk: (rels) => Promise.resolve(new Map(rels.map((rel) => [rel, rel.startsWith("secret/") ? "required" : "none"]))), ignored: () => Promise.reject(new Error("probe")), filterOf },
    });
    expect(await unignorable.writes.delete(alice, { path: "secret/s.md" })).toEqual(NOT_FOUND);
    for (const { writer } of [silent, failing, gitless, unignorable]) expect(writer.paths).toEqual(UNCHANGED);
  });

  it("TASK-022 AC-3: a repository nested at either end refuses", async () => {
    await mkdir(join(top, "inner"));
    git(join(top, "inner"), "init", "-q");
    await mkdir(join(top, "secret", "deep"), { recursive: true });
    git(join(top, "secret", "deep"), "init", "-q");
    const { writes, writer } = setup();
    expect(await writes.move(alice, { path: "secret/s.md", to: "inner/s.md" })).toEqual(UNKNOWN);
    expect(await writes.move(alice, { path: "secret/deep/t.md", to: "secret/t.md" })).toEqual(UNKNOWN);
    expect(await writes.delete(alice, { path: "secret/deep/t.md" })).toEqual(UNKNOWN);
    expect(await writes.delete(alice, { path: "secret" })).toEqual(UNKNOWN);
    await mkdir(join(top, ".trash"));
    git(join(top, ".trash"), "init", "-q");
    expect(await writes.delete(alice, { path: "notes/a.md" })).toEqual(UNKNOWN);
    expect(writer.paths).toEqual(UNCHANGED);
  });

  it("TASK-022 AC-4: each refusal names its ways out and nothing about the note", () => {
    expect(CRYPT_REKEY).toContain("change .gitattributes so both paths are under the same key or the note is no longer covered");
    expect(CRYPT_REKEY).toContain("outside this server, with an editor or git");
    expect(CRYPT_REKEY).not.toMatch(/secret|sigma|20261220|git-crypt-/u);
    for (const message of [CRYPT_MOVE_OUT, CRYPT_TRASH]) {
      expect(message).toContain("change .gitattributes so the note is no longer covered");
      expect(message).toContain("outside this server, with an editor or git");
      expect(message).not.toMatch(/secret|sigma|20261220/u);
    }
    expect(CRYPT_TRASH).toContain("cover .trash/ with git-crypt in .gitattributes or ignore it in .gitignore");
    expect(CRYPT_MOVE_OUT).not.toContain(".trash");
  });

  it("TASK-022 AC-4: the audit record hashes the paths and gives the reason git-crypt-decrypts", async () => {
    const { writes, audit } = setup();
    await writes.move(alice, { path: "secret/s.md", to: "notes/s.md" });
    await writes.delete(alice, { path: "secret/s.md" });
    const base = { time: "2026-12-20T10:20:30.000Z", identity: `${ISSUER}#alice`, pathHash: "hash(secret/s.md)", rule: "git-crypt", bytes: 0, outcome: "forbidden", reason: "git-crypt-decrypts" };
    expect(audit.records).toEqual([{ ...base, event: "move", toHash: "hash(notes/s.md)" }, { ...base, event: "delete" }]);
  });

  it("TASK-022 AC-4: a caller the access rules refuse gets the answer it got before, and coverage is not probed for it", async () => {
    const grants: Grant[] = [{ issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["notes/**"] }];
    const answers = async (crypt: CryptGuard): Promise<unknown[]> => {
      const { writes } = setup({ grants, crypt });
      return [
        await writes.move(alice, { path: "secret/s.md", to: "notes/s.md" }),
        await writes.delete(alice, { path: "secret/s.md" }),
        await writes.delete(alice, { path: "secret" }),
        await writes.delete(alice, { path: "notes/missing.md" }),
      ];
    };
    const guard = fakeCrypt((rel) => (rel.startsWith("secret/") ? "required" : "none"));
    const refused = await answers(guard);
    expect(refused).toEqual(await answers(fakeCrypt()));
    expect(refused).toEqual([NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND]);
    expect(guard.asked).toEqual([]);
    expect(guard.askedIgnored).toEqual([]);
  });

  it("TASK-022 AC-5: uncovered notes move and delete as before, and git's ignore rules are not asked", async () => {
    const guard = fakeCrypt();
    const { writes, writer } = setup({ crypt: guard });
    expect(await writes.move(alice, { path: "notes/a.md", to: "notes/z.md" })).toMatchObject({ ok: true });
    expect(await writes.delete(alice, { path: "notes/z.md" })).toMatchObject({ ok: true, value: { trash: `${STAMP}/notes/z.md` } });
    expect(await writes.delete(alice, { path: "notes/sub" })).toMatchObject({ ok: true });
    expect(guard.askedIgnored).toEqual([]);
    expect(writer.paths).toContain(`${STAMP}/notes/sub/deep/c.md`);
    const real = setup();
    expect(await real.writes.delete(alice, { path: "notes/a.md" })).toMatchObject({ ok: true });
    expect(await real.writes.move(alice, { path: "notes/sub", to: "other/sub" })).toMatchObject({ ok: true });
  });

  it("TASK-022 AC-5: reads ask nothing, and a vault in no repository moves and deletes without git", async () => {
    const guard = fakeCrypt((rel) => (rel.startsWith("secret/") ? "required" : "none"));
    const { tools } = setup({ crypt: guard });
    expect(await tools.read(alice, { path: "secret/s.md" })).toMatchObject({ ok: true });
    expect(guard.asked).toEqual([]);
    const plain = await realpath(await mkdtemp(join(tmpdir(), "trash-crypt-plain-")));
    made.push(plain);
    const free = setup({ root: plain, git: join(plain, "no-such-git") });
    expect(await free.writes.move(alice, { path: "secret/s.md", to: "notes/s.md" })).toMatchObject({ ok: true });
    expect(await free.writes.delete(alice, { path: "secret" })).toMatchObject({ ok: true });
    expect(await free.writes.delete(alice, { path: "notes/a.md" })).toMatchObject({ ok: true });
  });
});
