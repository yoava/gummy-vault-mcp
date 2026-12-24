import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type {
  AccessRules,
  Bounds,
  Grant,
  Identity,
  RuleType,
  Tools,
  Vault,
  Verdict,
} from "../contracts.js";
import { FakeAudit } from "../audit/testing.js";
import { FactStore, type FactsEntry } from "../policy/facts.js";
import { FakeFacts, rulesFromGrants, rulesOf } from "../policy/testing.js";
import { isTextPath, TypeVault } from "../policy/vault.js";
import { FakeResolver, statOf } from "../resolver/testing.js";
import { MAX_HELD_BYTES } from "../write/writer.js";
import { createTools } from "./tools.js";

type FakeFile =
  | { readonly text: string; readonly mediaType?: string }
  | { readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly denied: RuleType };

const PATH_RULES = new Set<RuleType>(["outside-root", "dot", "not-included", "excluded", "type", "git-crypt"]);

/** In-memory vault: rel -> content or the rule that denies it. */
class FakeVault implements Vault {
  readonly gets: string[] = [];
  candidateCalls = 0;
  /** Paths whose get never settles. */
  readonly hang = new Set<string>();
  hangCandidates = false;
  readonly #files: Map<string, FakeFile>;

  constructor(files: Record<string, FakeFile>) {
    this.#files = new Map(Object.entries(files));
  }

  pathRule(rel: string): RuleType | undefined {
    const file = this.#files.get(rel);
    return file !== undefined && "denied" in file && PATH_RULES.has(file.denied) ? file.denied : undefined;
  }

  folderRule(): RuleType | undefined {
    return undefined;
  }

  get(rel: string, maxBytes: number): Promise<Verdict> {
    this.gets.push(rel);
    if (this.hang.has(rel)) return new Promise<Verdict>(() => undefined);
    const file = this.#files.get(rel);
    if (file === undefined) return Promise.resolve({ servable: false, rule: "missing" });
    if ("denied" in file) return Promise.resolve({ servable: false, rule: file.denied });
    const bytes = "text" in file ? new TextEncoder().encode(file.text) : file.bytes;
    if (bytes.length > maxBytes) return Promise.resolve({ servable: false, rule: "too-large" });
    const stat = statOf(bytes);
    return Promise.resolve(
      "text" in file
        ? { servable: true, rel, mediaType: file.mediaType ?? "text/markdown", text: file.text, bytes, stat }
        : { servable: true, rel, mediaType: file.mediaType, bytes, stat },
    );
  }

  /** The read tools never judge a file opened elsewhere; only moves and deletes do. */
  judge(): Verdict {
    throw new Error("not used by the read tools");
  }

  async *candidates(): AsyncIterable<string> {
    this.candidateCalls++;
    await (this.hangCandidates ? new Promise<void>(() => undefined) : Promise.resolve());
    for (const rel of [...this.#files.keys()].sort()) {
      if (this.pathRule(rel) === undefined) yield rel;
    }
  }
}

const ISSUER = "https://example.cloudflareaccess.com";
const alice: Identity = { issuer: ISSUER, subject: "alice" };
const stranger: Identity = { issuer: ISSUER, subject: "stranger" };

const BOUNDS: Bounds = {
  requestBytes: 65536,
  fileBytes: 1_000_000,
  uploadBytes: 1_000_000,
  responseBytes: 1_000_000,
  searchFiles: 10_000,
  searchBytes: 100_000_000,
  listEntries: 1000,
  timeMs: 10_000,
};

const ALL: Grant = { issuer: ISSUER, subject: "alice", tools: ["list", "search", "read"], paths: ["**"] };

/**
 * The 0.1 tests run on 0.1 grants converted as a 0.1 configuration is at
 * load (AC-12); `access` sets access rules directly.
 */
function setup(
  files: Record<string, FakeFile>,
  options: { grants?: Grant[]; access?: AccessRules; bounds?: Partial<Bounds>; covered?: (rel: string) => boolean } = {},
): { tools: Tools; vault: FakeVault; audit: FakeAudit; facts: FakeFacts } {
  const vault = new FakeVault(files);
  const audit = new FakeAudit();
  const facts = new FakeFacts(options.covered);
  const tools = createTools({
    vault,
    audit,
    access: options.access ?? rulesFromGrants(options.grants ?? [ALL]),
    facts,
    bounds: { ...BOUNDS, ...options.bounds },
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  return { tools, vault, audit, facts };
}

const PUBLIC_FILES: Record<string, FakeFile> = {
  "index.md": { text: "# Index\nSee the garden notes.\n" },
  "garden/roses.md": { text: "Roses need sun.\r\n  The GARDEN is quiet.  \n" },
  "garden/tools/shed.md": { text: "Shed inventory: spade, garden fork\n" },
  "garden/photo.png": { bytes: new Uint8Array([137, 80, 78, 71]), mediaType: "image/png" },
  "recipes/soup.txt": { text: "Soup: water, salt.\n", mediaType: "text/plain" },
};

/** Files only the denying vault has: every denial reason, including folders with nothing servable. */
const DENIED_FILES: Record<string, FakeFile> = {
  ".obsidian/workspace.json": { denied: "dot" },
  "garden/secret-plan.md": { denied: "frontmatter" },
  "garden/tools/locked.md": { denied: "tag" },
  "private/diary.md": { denied: "excluded" },
  "private/garden-diary.md": { denied: "tag" },
  "taxes/garden-receipts.pdf": { denied: "type" },
  "vault-crypt/garden.md": { denied: "git-crypt" },
  "zz-big/garden.md": { denied: "too-large" },
  "aa-broken.md": { denied: "unparseable" },
};

describe("PRD-001.R30: per-identity grants", () => {
  it("PRD-001.R30: an identity with no grant is forbidden without touching the vault", async () => {
    const { tools, vault, audit } = setup(PUBLIC_FILES);
    expect(await tools.read(stranger, { path: "index.md" })).toEqual({
      ok: false,
      outcome: "forbidden",
      message: "forbidden",
    });
    expect(await tools.list(stranger, {})).toMatchObject({ ok: false, outcome: "forbidden" });
    expect(await tools.search(stranger, { query: "garden" })).toMatchObject({ ok: false, outcome: "forbidden" });
    expect(await tools.read({ issuer: "https://other.example.com", subject: "alice" }, { path: "index.md" })).toMatchObject({
      ok: false,
      outcome: "forbidden",
    });
    expect(vault.gets).toEqual([]);
    expect(vault.candidateCalls).toBe(0);
    expect(audit.records.map((r) => [r.outcome, r.reason])).toEqual([
      ["forbidden", "no-grant"],
      ["forbidden", "no-grant"],
      ["forbidden", "no-grant"],
      ["forbidden", "no-grant"],
    ]);
  });

  it("PRD-001.R30: a grant without the tool is forbidden", async () => {
    const { tools, vault, audit } = setup(PUBLIC_FILES, {
      grants: [{ ...ALL, tools: ["list"] }],
    });
    expect(await tools.read(alice, { path: "index.md" })).toMatchObject({ ok: false, outcome: "forbidden" });
    expect(vault.gets).toEqual([]);
    expect(audit.records[0]).toMatchObject({ outcome: "forbidden", reason: "tool-not-granted" });
  });

  it("PRD-001.R30: grant path globs limit every tool, and reads outside them never open the file", async () => {
    const { tools, vault } = setup(PUBLIC_FILES, { grants: [{ ...ALL, paths: ["garden/", "!garden/tools/"] }] });
    expect(await tools.read(alice, { path: "garden/roses.md" })).toMatchObject({ ok: true });
    for (const path of ["index.md", "garden/tools/shed.md", "recipes/soup.txt"]) {
      expect(await tools.read(alice, { path })).toEqual({ ok: false, outcome: "unavailable", message: "not found" });
    }
    expect(vault.gets).toEqual(["garden/roses.md"]);
    const root = await tools.list(alice, {});
    expect(root).toMatchObject({ ok: true, value: { entries: [{ path: "garden", kind: "folder" }] } });
    const garden = await tools.list(alice, { path: "garden" });
    expect(garden).toMatchObject({
      ok: true,
      value: {
        entries: [
          { path: "garden/photo.png", kind: "file" },
          { path: "garden/roses.md", kind: "file" },
        ],
      },
    });
    expect(await tools.list(alice, { path: "garden/tools" })).toMatchObject({ ok: false, outcome: "unavailable" });
    const hits = await tools.search(alice, { query: "garden" });
    expect(hits).toMatchObject({ ok: true, value: { hits: [{ path: "garden/roses.md", line: 2 }] } });
  });

  it("PRD-001.R30: an exclusion wins over every allow, earlier or later, in list, search and read", async () => {
    const files: Record<string, FakeFile> = {
      "notes/a.md": { text: "needle" },
      "notes/drafts/b.md": { text: "needle" },
      "notes/drafts/keep.md": { text: "needle" },
      "#private/c.md": { text: "needle" },
      "!bang/d.md": { text: "needle" },
    };
    const paths = ["**", "!notes/drafts/", "notes/drafts/keep.md", "!\\#private/", "!\\!bang/"];
    const { tools, vault } = setup(files, { grants: [{ ...ALL, paths }] });
    const visible = ["notes/a.md"];
    expect(await tools.list(alice, {})).toMatchObject({ ok: true, value: { entries: [{ path: "notes", kind: "folder" }] } });
    expect(await tools.list(alice, { path: "notes" })).toMatchObject({
      ok: true,
      value: { entries: [{ path: "notes/a.md", kind: "file" }] },
    });
    const search = await tools.search(alice, { query: "needle" });
    expect(search.ok && search.value.hits.map((hit) => hit.path)).toEqual(visible);
    for (const path of ["notes/drafts/b.md", "notes/drafts/keep.md", "#private/c.md", "!bang/d.md"]) {
      expect(await tools.read(alice, { path })).toEqual({ ok: false, outcome: "unavailable", message: "not found" });
    }
    expect(new Set(vault.gets)).toEqual(new Set(visible));
  });

  it("PRD-001.R30: neither a case variant nor a folded negation widens a grant", async () => {
    const files: Record<string, FakeFile> = {
      "public/a.md": { text: "a" },
      "PUBLIC/b.md": { text: "b" },
      "public/Private/c.md": { text: "c" },
    };
    const { tools } = setup(files, { grants: [{ ...ALL, paths: ["public/", "!public/private/"] }] });
    expect(await tools.read(alice, { path: "public/a.md" })).toMatchObject({ ok: true });
    expect(await tools.read(alice, { path: "PUBLIC/b.md" })).toMatchObject({ outcome: "unavailable" });
    expect(await tools.read(alice, { path: "public/Private/c.md" })).toMatchObject({ outcome: "unavailable" });
  });

  it("PRD-001.R12: a grant never overrides a denial", async () => {
    const { tools } = setup({ ...PUBLIC_FILES, ...DENIED_FILES });
    for (const path of Object.keys(DENIED_FILES)) {
      expect(await tools.read(alice, { path })).toEqual({ ok: false, outcome: "unavailable", message: "not found" });
    }
  });
});

describe("PRD-001.R13: list", () => {
  it("PRD-001.R13: lists servable files and folders holding one, sorted", async () => {
    const { tools } = setup({ ...PUBLIC_FILES, ...DENIED_FILES });
    expect(await tools.list(alice, {})).toMatchObject({
      ok: true,
      value: {
        entries: [
          { path: "garden", kind: "folder" },
          { path: "index.md", kind: "file" },
          { path: "recipes", kind: "folder" },
        ],
      },
    });
    expect(await tools.list(alice, { path: "garden/" })).toMatchObject({
      ok: true,
      value: {
        entries: [
          { path: "garden/photo.png", kind: "file" },
          { path: "garden/roses.md", kind: "file" },
          { path: "garden/tools", kind: "folder" },
        ],
      },
    });
  });

  it("PRD-001.R13: a missing folder, a file and a folder with nothing servable are not found", async () => {
    const { tools } = setup({ ...PUBLIC_FILES, ...DENIED_FILES });
    for (const path of ["nowhere", "private", "index.md", "garden/tools/locked.md"]) {
      expect(await tools.list(alice, { path })).toEqual({ ok: false, outcome: "unavailable", message: "not found" });
    }
  });

  it("PRD-001.R52: pages by listEntries with a cursor derived from visible entries", async () => {
    const files: Record<string, FakeFile> = {};
    for (const name of ["a.md", "b.md", "c/x.md", "c-d.md", "e.md"]) files[name] = { text: name };
    const { tools } = setup({ ...files, "b0.md": { denied: "tag" } }, { bounds: { listEntries: 2 } });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const result = await tools.list(alice, cursor === undefined ? {} : { cursor });
      if (!result.ok) throw new Error(result.message);
      expect(result.value.entries.length).toBeLessThanOrEqual(2);
      seen.push(...result.value.entries.map((e) => e.path));
      cursor = result.value.cursor;
      pages++;
    } while (cursor !== undefined);
    expect(seen).toEqual(["a.md", "b.md", "c", "c-d.md", "e.md"]);
    expect(pages).toBe(3);
  });

  it("TASK-041 (PRD-001.R52): a page over responseBytes is cut to fit, and its cursor reaches every entry", async () => {
    const names = Array.from({ length: 50 }, (_, i) => `${"n".repeat(100)}-${String(i).padStart(2, "0")}.md`);
    const files = Object.fromEntries(names.map((name): [string, FakeFile] => [name, { text: "x" }]));
    const { tools } = setup(files, { bounds: { responseBytes: 2000 } });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await tools.list(alice, cursor === undefined ? {} : { cursor });
      if (!result.ok) throw new Error(result.message);
      expect(result.bytes).toBeLessThanOrEqual(2000);
      seen.push(...result.value.entries.map((entry) => entry.path));
      cursor = result.value.cursor;
    } while (cursor !== undefined);
    expect(seen).toEqual(names);
    // One entry alone over the bound still fails as a whole.
    const small = setup(files, { bounds: { responseBytes: 100 } });
    expect(await small.tools.list(alice, {})).toMatchObject({ ok: false, message: "response limit reached" });
  });

  it("PRD-001.R51: a malformed cursor or one for another folder is invalid", async () => {
    const { tools } = setup(PUBLIC_FILES, { bounds: { listEntries: 1 } });
    const first = await tools.list(alice, {});
    if (!first.ok || first.value.cursor === undefined) throw new Error("expected a cursor");
    expect(await tools.list(alice, { path: "garden", cursor: first.value.cursor })).toEqual({
      ok: false,
      outcome: "invalid",
      message: "invalid arguments",
    });
    expect(await tools.list(alice, { cursor: "not-a-cursor" })).toMatchObject({ outcome: "invalid" });
  });
});

describe("PRD-001.R14: search", () => {
  it("PRD-001.R14: literal case-insensitive matches in servable text, sorted by path then line", async () => {
    const { tools } = setup({ ...PUBLIC_FILES, ...DENIED_FILES });
    expect(await tools.search(alice, { query: "GaRdEn" })).toEqual({
      ok: true,
      bytes: expect.any(Number) as number,
      value: {
        hits: [
          { path: "garden/roses.md", line: 2, snippet: "The GARDEN is quiet." },
          { path: "garden/tools/shed.md", line: 1, snippet: "Shed inventory: spade, garden fork" },
          { path: "index.md", line: 2, snippet: "See the garden notes." },
        ],
      },
    });
    expect(await tools.search(alice, { query: "garden", path: "garden/tools" })).toMatchObject({
      ok: true,
      value: { hits: [{ path: "garden/tools/shed.md" }] },
    });
    expect(await tools.search(alice, { query: ".*" })).toMatchObject({ ok: true, value: { hits: [] } });
  });

  it("PRD-001.R14: honors limit, defaulting to 50, and cuts snippets to 200 characters", async () => {
    const long = `  ${"x".repeat(150)}needle${"y".repeat(300)}`;
    const text = Array.from({ length: 60 }, () => long).join("\n");
    const { tools } = setup({ "a.md": { text } });
    const all = await tools.search(alice, { query: "NEEDLE" });
    if (!all.ok) throw new Error(all.message);
    expect(all.value.hits).toHaveLength(50);
    expect(all.value.hits[0]?.snippet).toBe(long.trim().slice(0, 200));
    expect(all.value.hits.map((h) => h.line)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    const three = await tools.search(alice, { query: "needle", limit: 3 });
    expect(three).toMatchObject({ ok: true, value: { hits: [{ line: 1 }, { line: 2 }, { line: 3 }] } });
  });

  it("PRD-001.R14: rejects an empty query or a bad limit, and scopes to a known folder", async () => {
    const { tools } = setup({ ...PUBLIC_FILES, ...DENIED_FILES });
    for (const args of [{ query: "" }, { query: "a", limit: 0 }, { query: "a", limit: 1.5 }]) {
      expect(await tools.search(alice, args)).toEqual({ ok: false, outcome: "invalid", message: "invalid arguments" });
    }
    for (const path of ["private", "nowhere", "../x"]) {
      expect(await tools.search(alice, { query: "garden", path })).toEqual({
        ok: false,
        outcome: "unavailable",
        message: "not found",
      });
    }
  });
});

describe("PRD-001.R15: read", () => {
  it("PRD-001.R15: returns text, or bytes as base64", async () => {
    const { tools } = setup(PUBLIC_FILES);
    const text = await tools.read(alice, { path: "recipes/soup.txt" });
    const revision = createHash("sha256").update("Soup: water, salt.\n").digest("hex");
    const value = { kind: "text", path: "recipes/soup.txt", mediaType: "text/plain", text: "Soup: water, salt.\n", revision };
    expect(text).toEqual({ ok: true, value, bytes: Buffer.byteLength(JSON.stringify(value)) });
    expect(await tools.read(alice, { path: "garden/photo.png" })).toMatchObject({
      ok: true,
      value: { kind: "bytes", path: "garden/photo.png", mediaType: "image/png", base64: "iVBORw==" },
    });
  });

  it("PRD-001.R10: every unavailable reason answers the same not found", async () => {
    const { tools, vault } = setup({ ...PUBLIC_FILES, ...DENIED_FILES }, { bounds: { fileBytes: 30 } });
    const notFound = { ok: false, outcome: "unavailable", message: "not found" };
    const paths: unknown[] = [
      "missing.md",
      "private/diary.md",
      "garden/secret-plan.md",
      "garden/roses.md/",
      "/index.md",
      "../index.md",
      "garden//roses.md",
      "./index.md",
      "garden\\roses.md",
      "a\u0000b",
      "",
      42,
      "garden/tools/shed.md",
    ];
    for (const path of paths) {
      expect(await tools.read(alice, { path } as { path: string })).toEqual(notFound);
    }
    // A path a built-in restriction refuses (private/diary.md) is never opened.
    expect(vault.gets).toEqual(["missing.md", "garden/secret-plan.md", "garden/tools/shed.md"]);
  });
});

describe("PRD-001.R45: paired vaults differing only in denied files", () => {
  async function transcript(files: Record<string, FakeFile>, bounds: Partial<Bounds>): Promise<string> {
    const { tools } = setup(files, { bounds });
    const out: unknown[] = [];
    const folders = [undefined, "garden", "garden/tools", "private", "taxes", "vault-crypt", "zz-big", ".obsidian", "nowhere"];
    for (const path of folders) {
      let cursor: string | undefined;
      let guard = 0;
      do {
        const args = { ...(path === undefined ? {} : { path }), ...(cursor === undefined ? {} : { cursor }) };
        const result = await tools.list(alice, args);
        out.push(result);
        cursor = result.ok ? result.value.cursor : undefined;
      } while (cursor !== undefined && ++guard < 50);
    }
    for (const query of ["garden", "diary", "e", "zzz-no-hit"]) {
      for (const path of folders) {
        out.push(await tools.search(alice, { query, ...(path === undefined ? {} : { path }) }));
        out.push(await tools.search(alice, { query, limit: 1, ...(path === undefined ? {} : { path }) }));
      }
    }
    for (const path of [...Object.keys(PUBLIC_FILES), ...Object.keys(DENIED_FILES), "missing.md", "bad//path"]) {
      out.push(await tools.read(alice, { path }));
    }
    return JSON.stringify(out);
  }

  it("PRD-001.R45: list, search, read and errors are byte-identical", async () => {
    for (const bounds of [{}, { listEntries: 1 }, { listEntries: 2 }]) {
      const withDenied = await transcript({ ...PUBLIC_FILES, ...DENIED_FILES }, bounds);
      const without = await transcript(PUBLIC_FILES, bounds);
      expect(withDenied).toBe(without);
    }
  });
});

describe("PRD-001.R19: one audit record per call", () => {
  it("PRD-001.R19: records path for servable, hash and rule for denied, neither for invalid input", async () => {
    const { tools, audit } = setup({ ...PUBLIC_FILES, ...DENIED_FILES });
    const ok = await tools.read(alice, { path: "index.md" });
    await tools.read(alice, { path: "garden/secret-plan.md" });
    await tools.read(alice, { path: "missing.md" });
    await tools.read(alice, { path: "../etc/passwd" });
    await tools.search(alice, { query: "very private words" });
    await tools.list(alice, { path: "garden" });
    expect(audit.records).toEqual([
      {
        time: "2026-01-01T00:00:00.000Z",
        identity: `${ISSUER}#alice`,
        event: "read",
        path: "index.md",
        bytes: ok.ok ? ok.bytes : -1,
        outcome: "ok",
        reason: "ok",
      },
      {
        time: "2026-01-01T00:00:00.000Z",
        identity: `${ISSUER}#alice`,
        event: "read",
        pathHash: "hash(garden/secret-plan.md)",
        rule: "frontmatter",
        bytes: 0,
        outcome: "unavailable",
        reason: "denied",
      },
      {
        time: "2026-01-01T00:00:00.000Z",
        identity: `${ISSUER}#alice`,
        event: "read",
        pathHash: "hash(missing.md)",
        bytes: 0,
        outcome: "unavailable",
        reason: "missing",
      },
      {
        time: "2026-01-01T00:00:00.000Z",
        identity: `${ISSUER}#alice`,
        event: "read",
        bytes: 0,
        outcome: "unavailable",
        reason: "invalid-path",
      },
      {
        time: "2026-01-01T00:00:00.000Z",
        identity: `${ISSUER}#alice`,
        event: "search",
        bytes: expect.any(Number) as number,
        outcome: "ok",
        reason: "ok",
      },
      {
        time: "2026-01-01T00:00:00.000Z",
        identity: `${ISSUER}#alice`,
        event: "list",
        path: "garden",
        bytes: expect.any(Number) as number,
        outcome: "ok",
        reason: "ok",
      },
    ]);
    expect(JSON.stringify(audit.records)).not.toContain("very private");
  });

  it("PRD-001.R19: returns no result when the audit append fails", async () => {
    const { tools, audit } = setup(PUBLIC_FILES);
    audit.failing = true;
    const failed = { ok: false, outcome: "error", message: "internal error" };
    expect(await tools.read(alice, { path: "index.md" })).toEqual(failed);
    expect(await tools.list(alice, {})).toEqual(failed);
    expect(await tools.search(alice, { query: "garden" })).toEqual(failed);
    expect(await tools.read(stranger, { path: "index.md" })).toEqual(failed);
    expect(audit.attempts).toBe(4);
  });

  it("PRD-001.R19: audits a call refused for invalid arguments, without the arguments", async () => {
    const { tools, audit, vault } = setup(PUBLIC_FILES);
    await tools.invalid(alice, "search");
    expect(audit.records).toEqual([
      {
        time: "2026-01-01T00:00:00.000Z",
        identity: `${ISSUER}#alice`,
        event: "search",
        bytes: 0,
        outcome: "invalid",
        reason: "invalid-arguments",
      },
    ]);
    expect(vault.gets).toEqual([]);
    audit.failing = true;
    await expect(tools.invalid(alice, "read")).rejects.toThrow("disk full");
  });
});

describe("PRD-001.R52: bounds", () => {
  const SEARCH_LIMIT = { ok: false, outcome: "limit", message: "search limit reached; narrow the path" };

  it("PRD-001.R52: a search opening more than searchFiles fails whole, with the documented error", async () => {
    const { tools, audit } = setup(PUBLIC_FILES, { bounds: { searchFiles: 3 } });
    expect(await tools.search(alice, { query: "garden" })).toEqual(SEARCH_LIMIT);
    expect(await tools.search(alice, { query: "garden" })).toEqual(SEARCH_LIMIT);
    expect(await tools.search(alice, { query: "garden", path: "garden" })).toMatchObject({ ok: true });
    expect(audit.records[0]).toMatchObject({ outcome: "limit", reason: "search-limit", bytes: 0 });
  });

  it("PRD-001.R52 and ADR-003 AC-8: only files the caller may search and list count toward searchFiles", async () => {
    // 0.1 counted denied files too; a hidden file now adds nothing to limits (TASK-003 plan, R51).
    const files: Record<string, FakeFile> = { "a.md": { text: "x" }, "b.md": { text: "x" } };
    const denied: Record<string, FakeFile> = { "a1.md": { denied: "tag" }, "a2.md": { denied: "frontmatter" } };
    expect(await setup({ ...files, ...denied }, { bounds: { searchFiles: 2 } }).tools.search(alice, { query: "x" })).toMatchObject({
      ok: true,
      value: { hits: [{ path: "a.md" }, { path: "b.md" }] },
    });
    const three = { ...files, "c.md": { text: "x" } };
    expect(await setup(three, { bounds: { searchFiles: 2 } }).tools.search(alice, { query: "." })).toMatchObject({ ok: false, outcome: "limit" });
  });

  it("PRD-001.R52: a search reading more than searchBytes fails whole", async () => {
    const files: Record<string, FakeFile> = {
      "a.md": { text: "0123456789" },
      "b.md": { text: "0123456789" },
      "c.md": { text: "0123456789" },
    };
    expect(await setup(files, { bounds: { searchBytes: 25 } }).tools.search(alice, { query: "." })).toMatchObject({ ok: false, outcome: "limit" });
    expect(await setup(files, { bounds: { searchBytes: 30 } }).tools.search(alice, { query: "5" })).toMatchObject({
      ok: true,
      value: { hits: [{ path: "a.md" }, { path: "b.md" }, { path: "c.md" }] },
    });
  });

  it("PRD-001.R52: a search that reaches its hit limit stops opening files", async () => {
    const files: Record<string, FakeFile> = { "a.md": { text: "hit" }, "b.md": { text: "hit" }, "c.md": { text: "hit" } };
    const { tools, vault } = setup(files, { bounds: { searchFiles: 1 } });
    expect(await tools.search(alice, { query: "hit", limit: 1 })).toMatchObject({
      ok: true,
      value: { hits: [{ path: "a.md", line: 1 }] },
    });
    expect(vault.gets).toEqual(["a.md"]);
    expect(await tools.search(alice, { query: "hit", limit: 2 })).toEqual(SEARCH_LIMIT);
  });

  it("PRD-001.R52: files over fileBytes are not served", async () => {
    const { tools } = setup(PUBLIC_FILES, { bounds: { fileBytes: 10 } });
    expect(await tools.read(alice, { path: "garden/photo.png" })).toMatchObject({ ok: true });
    expect(await tools.read(alice, { path: "index.md" })).toEqual({ ok: false, outcome: "unavailable", message: "not found" });
  });

  it("PRD-001.R52: a response over responseBytes returns the limit error instead", async () => {
    const { tools, audit } = setup({ "big.md": { text: "x".repeat(500) } }, { bounds: { responseBytes: 400 } });
    expect(await tools.read(alice, { path: "big.md" })).toEqual({
      ok: false,
      outcome: "limit",
      message: "response limit reached",
    });
    expect(await tools.list(alice, {})).toMatchObject({ ok: true });
    expect(audit.records[0]).toMatchObject({ path: "big.md", outcome: "limit", reason: "response-limit", bytes: 0 });
  });

  it("PRD-001.R52: a call past timeMs fails with the time limit", async () => {
    const timeLimit = { ok: false, outcome: "limit", message: "time limit reached" };
    const { tools, vault, audit } = setup(PUBLIC_FILES, { bounds: { timeMs: 20 } });
    vault.hang.add("index.md");
    expect(await tools.read(alice, { path: "index.md" })).toEqual(timeLimit);
    expect(await tools.search(alice, { query: "garden" })).toEqual(timeLimit);
    vault.hangCandidates = true;
    expect(await tools.list(alice, {})).toEqual(timeLimit);
    expect(audit.records.map((r) => r.reason)).toEqual(["time-limit", "time-limit", "time-limit"]);
  });

  // Each vault answers without waiting, so only the loop named can let the deadline's timer run; each loop needs seconds of work.
  it("TASK-041 (PRD-001.R52): the time limit stops a search while it matches content", async () => {
    // The worst query shape for a text of one letter: a mismatch in the middle at every position.
    const query = `${"a".repeat(500)}b${"a".repeat(499)}`;
    const text = "a".repeat(400_000);
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, i): [string, FakeFile] => [`n${String(i)}.md`, { text }]));
    const { tools } = setup(files, { bounds: { timeMs: 1 } });
    expect(await tools.search(alice, { query })).toMatchObject({ ok: false, message: "time limit reached" });
  }, 60_000);

  it("TASK-041 (PRD-001.R52): the time limit stops a search while it judges paths", async () => {
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
        { id: "slow", files: { path: Array.from({ length: 20 }, (_, i) => `**/n*/**/n*/**/x${String(i)}`) }, limit: {} },
      ],
    });
    const folder = Array.from({ length: 20 }, () => "n".repeat(20)).join("/");
    // The first chunk alone, and none servable, so nothing else takes time.
    const files = Object.fromEntries(Array.from({ length: 256 }, (_, i): [string, FakeFile] => [`${folder}/${String(i)}.md`, { denied: "too-large" }]));
    const { tools, vault } = setup(files, { access, bounds: { timeMs: 1 } });
    expect(await tools.search(alice, { query: "x" })).toMatchObject({ ok: false, message: "time limit reached" });
    expect(vault.gets).toEqual([]);
  }, 60_000);

  it("TASK-041 (PRD-001.R52): the time limit stops a list while it decides on content facts", async () => {
    const rules = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
        { id: "slow", files: { property: { secret: true } }, limit: {} },
      ],
    });
    let slow = false;
    const access: AccessRules = {
      known: (caller) => rules.known(caller),
      grantsAction: (caller, action) => rules.grantsAction(caller, action),
      needsContent: rules.needsContent,
      propertyKeys: rules.propertyKeys,
      pathVeto: (caller, action, file) => rules.pathVeto(caller, action, file),
      restrictions: (file) => rules.restrictions(file),
      decide: (caller, action, file) => {
        for (const start = performance.now(); slow && performance.now() - start < 5; );
        return rules.decide(caller, action, file);
      },
    };
    const files = Object.fromEntries(Array.from({ length: 200 }, (_, i): [string, FakeFile] => [`${String(i)}.md`, { text: "x" }]));
    const { tools, facts } = setup(files, { access, bounds: { timeMs: 400 } });
    const read = facts.facts.bind(facts);
    // From the first facts on, only the loop that decides on them is left: 200 decisions of 5 ms.
    facts.facts = async (...args) => {
      const found = await read(...args);
      slow = true;
      return found;
    };
    expect(await tools.list(alice, {})).toMatchObject({ ok: false, message: "time limit reached" });
  }, 60_000);

  it("TASK-041 (PRD-001.R52): the time limit stops a walk that never waits", async () => {
    const { tools, vault } = setup({}, { bounds: { timeMs: 1 } });
    let walked = 0;
    vault.candidates = async function* (): AsyncIterable<string> {
      await Promise.resolve();
      // Bounded, so a walk the limit misses ends.
      for (; walked < 3_000_000; walked++) yield "skipped.png";
    };
    expect(await tools.list(alice, { path: "elsewhere" })).toMatchObject({ ok: false, message: "time limit reached" });
    expect(walked).toBeLessThan(3_000_000);
  }, 60_000);
});

const GIT_CRYPT_HEADER = new Uint8Array([0, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54, 0]);
const NOT_FOUND = { ok: false, outcome: "unavailable", message: "not found" };

/** Rules for alice over the G10 action table: one folder per combination of list, search and read. */
const TABLE_RULES = rulesOf({
  principals: { alice: { issuer: ISSUER, subject: "alice" } },
  rules: [
    { id: "alice-all", files: { path: ["**"] }, allow: { alice: ["list", "search", "read"] } },
    { id: "names-only", files: { path: ["names/"] }, limit: { alice: ["list", "search"] } },
    { id: "listed-only", files: { path: ["listed/"] }, limit: { alice: ["list"] } },
    { id: "unlisted", files: { path: ["unlisted/"] }, limit: { alice: ["search", "read"] } },
    { id: "hidden", files: { path: ["hidden/"] }, limit: {} },
    { id: "secret-prop", files: { property: { secret: true } }, limit: {} },
    { id: "no-read-tag", files: { tag: ["draft"] }, deny: { alice: ["read"] } },
  ],
});

/** Files alice may see in some way under TABLE_RULES. */
const SEEN: Record<string, FakeFile> = {
  "index.md": { text: "garden index\n" },
  "names/garden-plan.md": { text: "the garden plan, private\n" },
  "listed/garden-list.md": { text: "garden list\n" },
  "notes/open.md": { text: "---\nsecret: false\n---\ngarden open\n" },
  "notes/draft.md": { text: "a garden draft #draft\n" },
  // Read without list: absent from list and search, but read by its path (G10: read needs only read).
  "unlisted/garden.md": { text: "garden unlisted\n" },
};

/** Files alice may not list under TABLE_RULES, several named or holding what she searches for. */
const UNSEEN: Record<string, FakeFile> = {
  "hidden/garden.md": { text: "garden hidden\n" },
  "notes/secret.md": { text: "---\nsecret: true\n---\ngarden secret\n" },
  "notes/broken.md": { text: "---\nsecret: [\n---\ngarden broken\n" },
  "notes/aaa-garden.md": { text: "---\nsecret: true\n---\n" },
  "zz/garden.md": { text: "---\nsecret: true\n---\ngarden\n" },
};

describe("ADR-003 G10 and PRD-001.R56: the action table in the read tools", () => {
  it("PRD-001.R56: list needs list; a name hit needs list and search; content and snippets need read", async () => {
    const { tools } = setup({ ...SEEN, ...UNSEEN }, { access: TABLE_RULES });
    expect(await tools.list(alice, {})).toMatchObject({
      ok: true,
      value: {
        entries: [
          { path: "index.md", kind: "file" },
          { path: "listed", kind: "folder" },
          { path: "names", kind: "folder" },
          { path: "notes", kind: "folder" },
        ],
      },
    });
    expect(await tools.list(alice, { path: "notes" })).toMatchObject({
      ok: true,
      value: { entries: [{ path: "notes/draft.md" }, { path: "notes/open.md" }] },
    });
    expect(await tools.search(alice, { query: "GARDEN" })).toMatchObject({
      ok: true,
      value: {
        hits: [
          { path: "index.md", line: 1, snippet: "garden index" },
          { path: "names/garden-plan.md", line: 0, snippet: "" },
          { path: "notes/open.md", line: 4, snippet: "garden open" },
        ],
      },
    });
    // A file without read is found by its name only, never by its content.
    expect(await tools.search(alice, { query: "private" })).toMatchObject({ ok: true, value: { hits: [] } });
    expect(await tools.search(alice, { query: "draft" })).toMatchObject({ ok: true, value: { hits: [{ path: "notes/draft.md", line: 0 }] } });
    for (const path of ["names/garden-plan.md", "listed/garden-list.md", "notes/draft.md", ...Object.keys(UNSEEN)]) {
      expect(await tools.read(alice, { path })).toEqual(NOT_FOUND);
    }
    for (const path of ["notes/open.md", "unlisted/garden.md"]) expect(await tools.read(alice, { path })).toMatchObject({ ok: true });
    for (const path of ["hidden", "unlisted", "zz"]) {
      expect(await tools.list(alice, { path })).toEqual(NOT_FOUND);
      expect(await tools.search(alice, { query: "garden", path })).toEqual(NOT_FOUND);
    }
    // A folder the caller may list but not search in is not found to search.
    expect(await tools.search(alice, { query: "garden", path: "listed" })).toEqual(NOT_FOUND);
  });

  it("PRD-001.R30: a caller no allow names, or no allow grants the tool, is forbidden before any file is touched", async () => {
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [{ id: "alice-list", files: { path: ["notes/"] }, allow: { alice: ["list"] } }],
    });
    const { tools, vault, audit } = setup(SEEN, { access });
    expect(await tools.read(alice, { path: "notes/open.md" })).toMatchObject({ ok: false, outcome: "forbidden" });
    expect(await tools.list(stranger, {})).toMatchObject({ ok: false, outcome: "forbidden" });
    expect(vault.gets).toEqual([]);
    expect(audit.records.map((r) => [r.outcome, r.reason, r.rules])).toEqual([
      ["forbidden", "tool-not-granted", []],
      ["forbidden", "no-grant", []],
    ]);
  });

  it("ADR-003 step 2: no file content is parsed when no rule reads content, and only undecided files otherwise", async () => {
    const plain = setup({ ...SEEN, ...UNSEEN });
    await plain.tools.list(alice, {});
    await plain.tools.search(alice, { query: "garden" });
    await plain.tools.read(alice, { path: "notes/open.md" });
    expect(plain.facts.calls).toBe(0);
    const ruled = setup({ ...SEEN, ...UNSEEN }, { access: TABLE_RULES });
    await ruled.tools.read(alice, { path: "notes/open.md" });
    expect(ruled.vault.gets).toEqual(["notes/open.md"]);
    expect(ruled.facts.calls).toBe(1);
    await ruled.tools.list(alice, { path: "notes" });
    expect(ruled.facts.calls).toBe(2);
    expect(ruled.facts.reads).toBe(6);
  });
});

describe("ADR-003 AC-8 and PRD-001.R10, R11, R51: paired vaults differing only in files the caller may not list", () => {
  async function transcript(files: Record<string, FakeFile>, bounds: Partial<Bounds>): Promise<string> {
    const { tools } = setup(files, { access: TABLE_RULES, bounds });
    const out: unknown[] = [];
    const folders = [undefined, "notes", "names", "listed", "hidden", "unlisted", "zz", "nowhere"];
    for (const path of folders) {
      let cursor: string | undefined;
      let guard = 0;
      do {
        const args = { ...(path === undefined ? {} : { path }), ...(cursor === undefined ? {} : { cursor }) };
        const result = await tools.list(alice, args);
        out.push(result);
        cursor = result.ok ? result.value.cursor : undefined;
      } while (cursor !== undefined && ++guard < 50);
    }
    for (const query of ["garden", "secret", "broken", "aaa", "zzz-no-hit"]) {
      for (const path of folders) {
        out.push(await tools.search(alice, { query, ...(path === undefined ? {} : { path }) }));
        out.push(await tools.search(alice, { query, limit: 1, ...(path === undefined ? {} : { path }) }));
      }
    }
    for (const path of [...Object.keys(SEEN), ...Object.keys(UNSEEN), "missing.md"]) {
      out.push(await tools.read(alice, { path }));
    }
    return JSON.stringify(out);
  }

  it("AC-8: list, search, counts, cursors, limits and errors are byte-identical", async () => {
    for (const bounds of [{}, { listEntries: 1 }, { listEntries: 2 }, { searchFiles: 1 }, { searchFiles: 2 }, { searchBytes: 30 }]) {
      const withHidden = await transcript({ ...SEEN, ...UNSEEN }, bounds);
      const without = await transcript(SEEN, bounds);
      expect(withHidden).toBe(without);
    }
  });
});

describe("ADR-003 AC-14: denials in the audit carry the deciding rule ids", () => {
  it("AC-14: a limit, a deny and a missing allow each name their rules", async () => {
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [
        { id: "alice-notes", files: { path: ["notes/", "names/", "hidden/"] }, allow: { alice: ["list", "search", "read"] } },
        { id: "names-only", files: { path: ["names/"] }, limit: { alice: ["list", "search"] } },
        { id: "hidden", files: { path: ["hidden/"] }, limit: {} },
        { id: "no-read-tag", files: { tag: ["draft"] }, deny: { alice: ["read"] } },
      ],
    });
    const { tools, audit, vault } = setup({ ...SEEN, ...UNSEEN }, { access });
    for (const path of ["hidden/garden.md", "names/garden-plan.md", "notes/draft.md", "index.md", "notes/open.md"]) {
      await tools.read(alice, { path });
    }
    // A missing allow is final from the path alone, even with content rules: that file is never opened.
    expect(vault.gets).not.toContain("index.md");
    expect(audit.records.map(({ pathHash, path, outcome, reason, rules }) => ({ pathHash, path, outcome, reason, rules }))).toEqual([
      { pathHash: "hash(hidden/garden.md)", path: undefined, outcome: "unavailable", reason: "limit", rules: ["hidden"] },
      { pathHash: "hash(names/garden-plan.md)", path: undefined, outcome: "unavailable", reason: "limit", rules: ["names-only"] },
      { pathHash: "hash(notes/draft.md)", path: undefined, outcome: "unavailable", reason: "deny", rules: ["no-read-tag"] },
      { pathHash: "hash(index.md)", path: undefined, outcome: "unavailable", reason: "no-allow", rules: [] },
      { pathHash: undefined, path: "notes/open.md", outcome: "ok", reason: "ok", rules: undefined },
    ]);
  });
});

describe("ADR-003 AC-7 and PRD-001.R6: ciphertext is never served or searched, whatever the rules", () => {
  const crypt = (text: string): FakeFile => ({
    bytes: new Uint8Array([...GIT_CRYPT_HEADER, ...new TextEncoder().encode(text)]),
    mediaType: "text/markdown",
  });

  it("AC-7: an allow-all caller sees the name, never the content", async () => {
    const { tools, audit } = setup({ "crypt/needle.md": crypt("needle inside"), "plain.md": { text: "needle" } });
    expect(await tools.list(alice, { path: "crypt" })).toMatchObject({ ok: true, value: { entries: [{ path: "crypt/needle.md" }] } });
    expect(await tools.read(alice, { path: "crypt/needle.md" })).toEqual(NOT_FOUND);
    expect(audit.records.at(-1)).toMatchObject({ pathHash: "hash(crypt/needle.md)", rule: "git-crypt", reason: "denied" });
    expect(await tools.search(alice, { query: "inside" })).toMatchObject({ ok: true, value: { hits: [] } });
    expect(await tools.search(alice, { query: "needle" })).toMatchObject({
      ok: true,
      value: { hits: [{ path: "crypt/needle.md", line: 0, snippet: "" }, { path: "plain.md", line: 1 }] },
    });
  });

  it("PRD-001.R62: a gitCrypt limit matches by coverage or by header and keeps only list", async () => {
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [
        { id: "alice-all", files: { path: ["**"] }, allow: { alice: ["list", "search", "read"] } },
        { id: "crypt-names", files: { gitCrypt: true }, limit: { alice: ["list"] } },
      ],
    });
    const files = { "covered/a.md": { text: "plain text under a git-crypt attribute" }, "b.md": crypt("x"), "c.md": { text: "c" } };
    const { tools, audit } = setup(files, { access, covered: (rel) => rel.startsWith("covered/") });
    expect(await tools.list(alice, {})).toMatchObject({ ok: true, value: { entries: [{ path: "b.md" }, { path: "c.md" }, { path: "covered" }] } });
    expect(await tools.read(alice, { path: "covered/a.md" })).toEqual(NOT_FOUND);
    expect(audit.records.at(-1)).toMatchObject({ reason: "limit", rules: ["crypt-names"] });
    expect(await tools.search(alice, { query: "plain" })).toMatchObject({ ok: true, value: { hits: [] } });
    expect(await tools.read(alice, { path: "c.md" })).toMatchObject({ ok: true });
  });
});

describe("ADR-003 AC-17: built-in restrictions hold under any rules", () => {
  it("AC-17: dot segments, the trash and types outside the allowlist stay hidden from an allow-all caller", async () => {
    const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
    const resolver = new FakeResolver({
      ".obsidian/garden.md": encode("garden"),
      ".trash/20260101T000000Z-0a1b2c3d/garden.md": encode("garden"),
      "notes/.garden.md": encode("garden"),
      "notes/garden.exe": encode("garden"),
      "notes/garden.md": encode("garden"),
    });
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [{ id: "alice-all", files: { any: [{ path: ["**", ".*", "**/.*"] }, { name: ["*"] }] }, allow: { alice: ["*"] } }],
    });
    const tools = createTools({
      vault: new TypeVault({ types: { md: "text/markdown" } }, resolver),
      audit: new FakeAudit(),
      access,
      bounds: BOUNDS,
    });
    expect(await tools.list(alice, {})).toMatchObject({ ok: true, value: { entries: [{ path: "notes", kind: "folder" }] } });
    expect(await tools.list(alice, { path: "notes" })).toMatchObject({ ok: true, value: { entries: [{ path: "notes/garden.md" }] } });
    expect(await tools.search(alice, { query: "garden" })).toMatchObject({ ok: true, value: { hits: [{ path: "notes/garden.md" }] } });
    for (const path of [".obsidian/garden.md", ".trash/20260101T000000Z-0a1b2c3d/garden.md", "notes/.garden.md", "notes/garden.exe"]) {
      expect(await tools.read(alice, { path })).toEqual(NOT_FOUND);
    }
    for (const path of [".obsidian", ".trash"]) expect(await tools.list(alice, { path })).toEqual(NOT_FOUND);
  });
});

describe("ADR-003 review3: bounded work per list or search", () => {
  /** alice may list, search and read everything; a note with `sensitive: true` keeps nothing for her. */
  const SENSITIVE = rulesOf({
    principals: { alice: { issuer: ISSUER, subject: "alice" }, bob: { issuer: ISSUER, subject: "bob" } },
    rules: [
      { id: "all", files: { path: ["**"] }, allow: { alice: ["list", "search", "read"] } },
      { id: "sensitive", files: { property: { sensitive: true } }, limit: { bob: ["list", "read"] } },
    ],
  });
  const numbered = (count: number, name: (i: number) => string, file: (i: number) => FakeFile): Record<string, FakeFile> =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [name(i), file(i)]));
  const pad = (i: number): string => String(i).padStart(4, "0");

  /** FakeFacts that records, per facts call, the files and bytes it was handed. */
  class RecordingFacts extends FakeFacts {
    readonly batches: { files: number; bytes: number }[] = [];
    override facts(entries: readonly FactsEntry[]): ReturnType<FakeFacts["facts"]> {
      const files = entries.filter((entry) => entry.kind === "file");
      this.batches.push({ files: files.length, bytes: files.reduce((sum, entry) => sum + Number(entry.stat.size), 0) });
      return super.facts(entries);
    }
  }

  let dir: string;
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "review3-")));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("ADR-003 review3 V1 (PRD-001.R51, R45): a hidden path over 4096 bytes changes no list or search answer", async () => {
    const deep = Array.from({ length: 20 }, (_, i) => `${"d".repeat(240)}${String(i)}`).join("/");
    const rel = `private/${deep}/x.md`;
    expect(Buffer.byteLength(rel)).toBeGreaterThan(4096);
    const rules = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" }, bob: { issuer: ISSUER, subject: "bob" } },
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { alice: ["list", "search", "read"] } },
        { id: "sensitive", files: { property: { sensitive: true } }, limit: { bob: ["list", "read"] } },
        { id: "private", files: { path: ["private/"] }, limit: { bob: ["list", "read"] } },
      ],
    });
    const transcript = async (extra: Record<string, string>): Promise<string> => {
      const files = Object.fromEntries(
        Object.entries({ "notes/open.md": "hello\n", ...extra }).map(([path, text]) => [path, new TextEncoder().encode(text)]),
      );
      const tools = createTools({
        vault: new TypeVault({ types: { md: "text/markdown" } }, new FakeResolver(files)),
        audit: new FakeAudit(),
        access: rules,
        facts: new FakeFacts(),
        bounds: BOUNDS,
      });
      return JSON.stringify([
        await tools.list(alice, {}),
        await tools.list(alice, { path: "private" }),
        await tools.search(alice, { query: "hello" }),
        await tools.search(alice, { query: "x" }),
      ]);
    };
    expect(await transcript({ [rel]: "x\n" })).toBe(await transcript({}));
  });

  it("ADR-003 review3 F4 (PRD-001.R52): search probes git-crypt coverage once per request, even right after the index changed", async () => {
    const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (...args: string[]): void => {
      execFileSync(realGit, ["-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env, stdio: "ignore" });
    };
    git("init", "-q");
    await writeFile(join(dir, "seed.txt"), "x");
    git("add", "seed.txt");
    const log = join(dir, "git.log");
    const wrapper = join(dir, "git-wrapper");
    // Logs each git invocation's first argument, then runs the real git.
    await writeFile(wrapper, `#!/bin/sh\necho "$1" >> '${log}'\nexec '${realGit}' "$@"\n`);
    await chmod(wrapper, 0o755);
    const files = numbered(200, (i) => `notes/n${pad(i)}.md`, (i) => ({ text: `note ${String(i)}\n` }));
    const tools = createTools({
      vault: new FakeVault(files),
      audit: new FakeAudit(),
      access: SENSITIVE,
      facts: new FactStore({ root: dir, maxContentBytes: BOUNDS.fileBytes, git: wrapper }),
      bounds: BOUNDS,
    });
    for (let round = 0; round < 2; round++) {
      // Written in the last 2 s, as a git status or commit does: coverage is answered but not cached.
      const now = new Date();
      await utimes(join(dir, ".git", "index"), now, now);
      await writeFile(log, "");
      expect(await tools.search(alice, { query: "zzz" })).toMatchObject({ ok: true, value: { hits: [] } });
      const spawned = (await readFile(log, "utf8")).split("\n").filter((line) => line === "check-attr");
      expect(spawned).toHaveLength(1);
    }
  });

  it("ADR-003 review3 F5 (PRD-001.R52): list holds at most MAX_HELD_BYTES of opened files for one facts call", async () => {
    const shared = new Uint8Array(900_000);
    const files = numbered(300, (i) => `f${pad(i)}.pdf`, () => ({ bytes: shared, mediaType: "application/pdf" }));
    const facts = new RecordingFacts();
    const tools = createTools({ vault: new FakeVault(files), audit: new FakeAudit(), access: SENSITIVE, facts, bounds: BOUNDS });
    const result = await tools.list(alice, {});
    if (!result.ok) throw new Error("expected a listing");
    expect(result.value.entries).toHaveLength(300);
    expect(facts.batches.reduce((sum, batch) => sum + batch.files, 0)).toBe(300);
    expect(Math.max(...facts.batches.map((batch) => batch.bytes))).toBeLessThanOrEqual(MAX_HELD_BYTES);
  });

  it("ADR-003 review3 F5 (PRD-001.R13, R52): list stops judging a folder's files once one is listable", async () => {
    const hidden = { text: "---\nsensitive: true\n---\nx\n" };
    const files = {
      ...numbered(300, (i) => `a/n${pad(i)}.md`, () => ({ text: "open\n" })),
      ...numbered(300, (i) => `b/n${pad(i)}.md`, (i) => (i === 299 ? { text: "open\n" } : hidden)),
      ...numbered(50, (i) => `c/n${pad(i)}.md`, () => hidden),
    };
    const facts = new RecordingFacts();
    const vault = new FakeVault(files);
    const tools = createTools({ vault, audit: new FakeAudit(), access: SENSITIVE, facts, bounds: BOUNDS });
    expect(await tools.list(alice, {})).toMatchObject({
      ok: true,
      value: {
        entries: [
          { path: "a", kind: "folder" },
          { path: "b", kind: "folder" },
        ],
      },
    });
    // One file of a/, every file of b/ and c/ (none of them listable until the last of b/).
    expect(facts.batches.reduce((sum, batch) => sum + batch.files, 0)).toBe(1 + 300 + 50);
    expect(vault.gets).toHaveLength(1 + 300 + 50);
    // Rounds double per folder: far fewer facts calls than files.
    expect(facts.batches.length).toBeLessThanOrEqual(12);
  });
});

describe("ADR-003 codex fixes: the read tools over the type vault", () => {
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  const TYPES = { md: "text/markdown", pdf: "application/pdf", png: "image/png" };

  function typed(files: Record<string, Uint8Array>, access: AccessRules, bounds: Partial<Bounds> = {}): { tools: Tools; audit: FakeAudit } {
    const audit = new FakeAudit();
    const tools = createTools({
      vault: new TypeVault({ types: TYPES }, new FakeResolver(files)),
      audit,
      access,
      facts: new FakeFacts(),
      bounds: { ...BOUNDS, ...bounds },
      searchable: (rel) => isTextPath(TYPES, rel),
    });
    return { tools, audit };
  }

  it("ADR-003 codex F14 (PRD-001.R56): search finds an attachment by name, with or without read, and only by name", async () => {
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [
        { id: "alice-all", files: { path: ["**"] }, allow: { alice: ["list", "search", "read"] } },
        { id: "names-only", files: { path: ["docs/"] }, limit: { alice: ["list", "search"] } },
      ],
    });
    const { tools } = typed(
      { "docs/report.pdf": encode("%PDF report"), "img/report.png": encode("report"), "notes/a.md": encode("no match") },
      access,
    );
    expect(await tools.search(alice, { query: "report" })).toMatchObject({
      ok: true,
      value: { hits: [{ path: "docs/report.pdf", line: 0, snippet: "" }, { path: "img/report.png", line: 0, snippet: "" }] },
    });
    // A folder holding only name-searchable attachments is searchable; bytes are never searched.
    expect(await tools.search(alice, { query: "report", path: "docs" })).toMatchObject({
      ok: true,
      value: { hits: [{ path: "docs/report.pdf" }] },
    });
    expect(await tools.search(alice, { query: "%PDF" })).toMatchObject({ ok: true, value: { hits: [] } });
  });

  it("ADR-003 fix A2 R5 (PRD-001.R52): the bytes of a file found only by name count toward searchBytes", async () => {
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [{ id: "alice-all", files: { path: ["**"] }, allow: { alice: ["list", "search", "read"] } }],
    });
    const files = { "a.png": new Uint8Array(20), "b.png": new Uint8Array(20) };
    expect(await typed(files, access, { searchBytes: 39 }).tools.search(alice, { query: "." })).toMatchObject({ ok: false, outcome: "limit" });
    expect(await typed(files, access, { searchBytes: 40 }).tools.search(alice, { query: "." })).toMatchObject({
      ok: true,
      value: { hits: [{ path: "a.png" }, { path: "b.png" }] },
    });
  });

  it("ADR-003 codex F15 (ADR-003 step 1): a read a built-in restriction refuses is audited as the built-in, not as a rule", async () => {
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [{ id: "alice-notes", files: { path: ["notes/"] }, allow: { alice: ["list", "search", "read"] } }],
    });
    const { tools, audit } = typed({ "tool.exe": encode("x"), ".obsidian/a.md": encode("x") }, access);
    expect(await tools.read(alice, { path: "tool.exe" })).toEqual(NOT_FOUND);
    expect(await tools.read(alice, { path: ".obsidian/a.md" })).toEqual(NOT_FOUND);
    expect(audit.records.map((r) => [r.rule, r.reason, r.rules])).toEqual([
      ["type", "denied", undefined],
      ["dot", "denied", undefined],
    ]);
  });

  it("ADR-003 codex F19 (PRD-001.R6): ciphertext that is not UTF-8 is listed where the rules keep list, and never read", async () => {
    const access = rulesOf({
      principals: { alice: { issuer: ISSUER, subject: "alice" } },
      rules: [
        { id: "alice-all", files: { path: ["**"] }, allow: { alice: ["list", "search", "read"] } },
        { id: "crypt-names", files: { gitCrypt: true }, limit: { alice: ["list"] } },
      ],
    });
    const ciphertext = new Uint8Array([...GIT_CRYPT_HEADER, 0xff, 0xfe, 0x80]);
    const { tools, audit } = typed({ "vault/secret.md": ciphertext }, access);
    expect(await tools.list(alice, { path: "vault" })).toMatchObject({ ok: true, value: { entries: [{ path: "vault/secret.md" }] } });
    expect(await tools.read(alice, { path: "vault/secret.md" })).toEqual(NOT_FOUND);
    expect(audit.records.at(-1)).toMatchObject({ rule: "git-crypt", reason: "denied" });
  });
});

describe("TASK-006 AC-2 (PRD-001.R2): refused segments in the read tools", () => {
  const REFUSED_FOLDERS = ["fork.md/..namedfork", "a:b", "garden/CON", "PROGRA~1", "garden."];

  it("TASK-006 AC-2: list and search refuse an explicit folder with a refused segment before the vault walk", async () => {
    const { tools, vault, audit } = setup(PUBLIC_FILES);
    vault.candidates = () => {
      throw new Error("the vault was walked");
    };
    for (const path of REFUSED_FOLDERS) {
      expect(await tools.list(alice, { path }), path).toEqual(NOT_FOUND);
      expect(await tools.list(alice, { path: `${path}/` }), path).toEqual(NOT_FOUND);
      expect(await tools.search(alice, { query: "garden", path }), path).toEqual(NOT_FOUND);
    }
    expect(audit.records.map((record) => record.reason)).toEqual(REFUSED_FOLDERS.flatMap(() => Array<string>(3).fill("invalid-path")));
  });

  it("TASK-006 AC-2: read refuses a path with a refused segment before the resolver is asked", async () => {
    const paths = ["a:b.md", "CON.md", "garden/PROGRA~1.md", "garden./x.md", "fork.md/..namedfork/rsrc.md", "x.md "];
    const resolver = new FakeResolver(Object.fromEntries(paths.map((path) => [path, new TextEncoder().encode("x")])));
    const openStatus = vi.spyOn(resolver, "openStatus");
    const tools = createTools({
      vault: new TypeVault({ types: { md: "text/markdown" } }, resolver),
      audit: new FakeAudit(),
      access: rulesFromGrants([ALL]),
      bounds: BOUNDS,
    });
    for (const path of paths) expect(await tools.read(alice, { path }), path).toEqual(NOT_FOUND);
    expect(openStatus).not.toHaveBeenCalled();
  });
});
