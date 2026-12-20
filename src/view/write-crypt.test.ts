import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAudit } from "../audit/testing.js";
import { DEFAULT_BOUNDS, DEFAULT_TYPES } from "../config/config.js";
import type { FileStat, Grant, Identity, Tools, WriteTools } from "../contracts.js";
import { FactStore, type WriteRisk } from "../policy/facts.js";
import { fakeCrypt, rulesFromGrants } from "../policy/testing.js";
import { isTextPath, mediaTypeOf, TypeVault } from "../policy/vault.js";
import type { OpenStatus, StatusResolver } from "../resolver/resolver.js";
import { revisionOf } from "../write/revision.js";
import type { Approve, ApproveFolders, Inspection, Judgment, Writer, Written } from "../write/writer.js";
import { createTools } from "./tools.js";
import { CRYPT_UNKNOWN, CRYPT_UNREQUIRED, STALE, type CryptGuard } from "./write-view.js";

const ISSUER = "https://example.cloudflareaccess.com";
const alice: Identity = { issuer: ISSUER, subject: "alice", email: "alice@example.com" };
const ALL: Grant = { issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**"] };
const NOT_FOUND = { ok: false, outcome: "unavailable", message: "not found" };
const UNREQUIRED = { ok: false, outcome: "forbidden", message: CRYPT_UNREQUIRED };
const UNKNOWN = { ok: false, outcome: "forbidden", message: CRYPT_UNKNOWN };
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

  constructor(files: Record<string, string>) {
    this.files = new Map(Object.entries(files).map(([rel, text]) => [rel, utf8(text)]));
  }

  get paths(): string[] {
    return [...this.files.keys()].sort();
  }

  async create(rel: string, bytes: Uint8Array, approve: ApproveFolders = () => Promise.resolve(undefined)): Promise<Written<{ revision: string }>> {
    const refusal = await approve([]);
    if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
    if (this.files.has(rel)) return { ok: false, reason: "exists" };
    this.files.set(rel, bytes);
    return { ok: true, revision: revisionOf(bytes) };
  }

  update(
    rel: string,
    revision: string,
    _maxBytes: number,
    change: (current: Uint8Array) => Uint8Array | string,
    judge: (current: Uint8Array) => string | undefined = () => undefined,
  ): Promise<Written<{ revision: string }>> {
    const current = this.files.get(rel);
    if (current === undefined) return Promise.resolve({ ok: false, reason: "missing" });
    const refusal = judge(current);
    if (refusal !== undefined) return Promise.resolve({ ok: false, reason: "refused", refusal });
    if (revisionOf(current) !== revision) return Promise.resolve({ ok: false, reason: "conflict" });
    const next = change(current);
    if (typeof next === "string") return Promise.resolve({ ok: false, reason: "refused", refusal: next });
    this.files.set(rel, next);
    return Promise.resolve({ ok: true, revision: revisionOf(next) });
  }

  move(from: string, to: string, approve: Approve, inspection: Inspection = {}): Promise<Written<object>> {
    return this.#rename(from, to, approve, inspection);
  }

  async trash(rel: string, approve: Approve, _now?: Date, inspection: Inspection = {}): Promise<Written<{ trash: string }>> {
    const trash = `.trash/20261220T000000Z-00000000/${rel}`;
    const moved = await this.#rename(rel, trash, approve, inspection);
    return moved.ok ? { ok: true, trash } : moved;
  }

  async #rename(from: string, to: string, approve: Approve, inspection: Inspection): Promise<Written<object>> {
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
    const refusal = await approve({ kind, entries, made: [], judged });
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
    const silent = setup({ crypt: { writeRisk: () => Promise.resolve(new Map()) } });
    expect(await silent.writes.create(alice, { path: "notes/new.md", content: "x" })).toEqual(UNKNOWN);
    const failing = setup({ crypt: { writeRisk: () => Promise.reject(new Error("probe")) } });
    expect(await failing.writes.create(alice, { path: "notes/new.md", content: "x" })).toMatchObject({ ok: false, outcome: "error" });
    expect(await failing.writes.move(alice, { path: "notes/a.md", to: "notes/z.md" })).toMatchObject({ ok: false, outcome: "error" });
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
    // Only the path content lands at is judged: a move out of coverage is as before.
    expect(await writes.move(alice, { path: "secret/s.md", to: "notes/s.md" })).toMatchObject({ ok: true });
    expect(writer.paths).toEqual(["notes/moved.md", "notes/new.md", "notes/s.md", "other/sub/b.md", "other/sub/deep/c.md"]);
  });

  it("TASK-020 AC-6: reads and a delete never ask the guard, and with writes off there is no write tool", async () => {
    const guard = fakeCrypt((rel) => (rel.startsWith("secret/") ? "unrequired" : "none"));
    const { tools, writes } = setup({ crypt: guard });
    expect(await tools.read(alice, { path: "secret/s.md" })).toMatchObject({ ok: true, value: { text: "sigma" } });
    expect(await writes.delete(alice, { path: "secret/s.md" })).toMatchObject({ ok: true });
    expect(guard.asked).toEqual([]);
    const off = createTools({
      vault: new TypeVault({ types: DEFAULT_TYPES }, {} as StatusResolver),
      audit: new FakeAudit(),
      access: rulesFromGrants([ALL]),
      bounds: DEFAULT_BOUNDS,
    });
    expect(off.writes).toBeUndefined();
  });
});
