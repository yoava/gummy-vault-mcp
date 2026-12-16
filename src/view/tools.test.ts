import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type {
  Bounds,
  Grant,
  Identity,
  RuleType,
  Tools,
  Vault,
  Verdict,
} from "../contracts.js";
import { FakeAudit } from "../audit/testing.js";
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
    return Promise.resolve(
      "text" in file
        ? { servable: true, rel, mediaType: file.mediaType ?? "text/markdown", text: file.text, bytes }
        : { servable: true, rel, mediaType: file.mediaType, bytes },
    );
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
  responseBytes: 1_000_000,
  searchFiles: 10_000,
  searchBytes: 100_000_000,
  listEntries: 1000,
  timeMs: 10_000,
};

const ALL: Grant = { issuer: ISSUER, subject: "alice", tools: ["list", "search", "read"], paths: ["**"] };

function setup(
  files: Record<string, FakeFile>,
  options: { grants?: Grant[]; bounds?: Partial<Bounds> } = {},
): { tools: Tools; vault: FakeVault; audit: FakeAudit } {
  const vault = new FakeVault(files);
  const audit = new FakeAudit();
  const tools = createTools({
    vault,
    audit,
    grants: options.grants ?? [ALL],
    bounds: { ...BOUNDS, ...options.bounds },
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  return { tools, vault, audit };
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
    expect(vault.gets).toEqual(["missing.md", "private/diary.md", "garden/secret-plan.md", "garden/tools/shed.md"]);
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

  it("PRD-001.R52: denied files opened count toward searchFiles", async () => {
    const files: Record<string, FakeFile> = { "a.md": { text: "x" }, "b.md": { text: "x" } };
    const denied: Record<string, FakeFile> = { "a1.md": { denied: "tag" }, "a2.md": { denied: "frontmatter" } };
    const bounds = { searchFiles: 3 };
    expect(await setup(files, { bounds }).tools.search(alice, { query: "x" })).toMatchObject({ ok: true });
    expect(await setup({ ...files, ...denied }, { bounds }).tools.search(alice, { query: "x" })).toEqual(SEARCH_LIMIT);
  });

  it("PRD-001.R52: a search reading more than searchBytes fails whole", async () => {
    const files: Record<string, FakeFile> = {
      "a.md": { text: "0123456789" },
      "b.md": { text: "0123456789" },
      "c.md": { text: "0123456789" },
    };
    expect(await setup(files, { bounds: { searchBytes: 25 } }).tools.search(alice, { query: "5" })).toEqual(SEARCH_LIMIT);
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
});
