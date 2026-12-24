import { describe, expect, it } from "vitest";
import { FakeAudit } from "../audit/testing.js";
import { DEFAULT_BOUNDS, DEFAULT_TYPES } from "../config/config.js";
import type { Grant, Identity, Verdict, WriteTools } from "../contracts.js";
import { fakeCrypt, rulesFromGrants } from "../policy/testing.js";
import { isTextPath, mediaTypeOf, TypeVault } from "../policy/vault.js";
import type { StatusResolver } from "../resolver/resolver.js";
import type { Approve, ApproveFolders, Inspection, Writer, Written } from "../write/writer.js";
import { LimitError } from "./deadline.js";
import { createTools } from "./tools.js";

const ISSUER = "https://example.cloudflareaccess.com";
const alice: Identity = { issuer: ISSUER, subject: "alice", email: "alice@example.com" };
/** alice may do anything outside `secret/` and `gone/`; only `secret/` exists. */
const GRANT: Grant = { issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**", "!secret/", "!gone/"] };
const NOT_FOUND = { ok: false, outcome: "unavailable", message: "not found" };
const INTERNAL = { ok: false, outcome: "error", message: "internal error" };
const LONG = "x".repeat(300);

const nameTooLong = (): Error => Object.assign(new Error("name too long"), { code: "ENAMETOOLONG" });

/**
 * A writer that opens paths as the Linux writer does before any decision:
 * a path under the existing folder `under` fails with what the kernel
 * raised there (`failure`), any other path is missing. With `after`, the
 * policy is asked instead and, once it allows, `after` is thrown.
 */
class ProbingWriter implements Writer {
  readonly calls: string[] = [];

  constructor(
    private readonly failure: () => Error | Written<never> = nameTooLong,
    private readonly after?: Error,
    private readonly under = "secret/",
  ) {}

  #open<T>(...rels: string[]): Written<T> {
    this.calls.push(...rels);
    if (!rels.some((rel) => rel.startsWith(this.under))) return { ok: false, reason: "missing" };
    const failure = this.failure();
    if (failure instanceof Error) throw failure;
    return failure;
  }

  async create(rel: string, _bytes: Uint8Array, approve: ApproveFolders): Promise<Written<{ revision: string }>> {
    if (this.after === undefined) return this.#open(rel);
    if ((await approve([], "notes/.gvm-0.md")) === undefined) throw this.after;
    return { ok: false, reason: "missing" };
  }

  update(rel: string): Promise<Written<{ revision: string }>> {
    return Promise.resolve(this.#open(rel));
  }

  async move(from: string, to: string, approve: Approve, inspection: Inspection = {}): Promise<Written<object>> {
    if (this.after !== undefined) return this.#approved(from, approve, inspection);
    return this.#open(from, to);
  }

  async trash(rel: string, approve: Approve, _now?: Date, inspection: Inspection = {}): Promise<Written<{ trash: string }>> {
    if (this.after !== undefined) return this.#approved(rel, approve, inspection);
    return this.#open(rel);
  }

  /** Inspects `rel` as one servable file, asks the policy, and throws `after` once it allows. */
  async #approved<T>(rel: string, approve: Approve, inspection: Inspection): Promise<Written<T>> {
    this.calls.push(rel);
    const bytes = new TextEncoder().encode("x");
    const status = { ok: true, file: { rel, bytes, stat: { dev: 1n, ino: 2n, size: 1n, mtimeNs: 3n, ctimeNs: 4n } } } as const;
    const judged = new Map(inspection.judge === undefined ? [] : [[rel, inspection.judge(status)]]);
    const refusal = await approve({ kind: "file", entries: [], made: [], judged, trash: `.trash/20261223T000000Z-00000000/${rel}` });
    if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
    throw this.after ?? new Error("allowed");
  }
}

/** The write tools over `writer` and a type vault whose resolver finds nothing, as alice under GRANT. */
function setup(writer: Writer, vault?: TypeVault): { writes: WriteTools; audit: FakeAudit; read: (path: string) => Promise<unknown> } {
  const audit = new FakeAudit();
  const resolver = { openStatus: () => Promise.resolve({ ok: false, reason: "missing" }) } as unknown as StatusResolver;
  const textPath = (rel: string): boolean => isTextPath(DEFAULT_TYPES, rel);
  const tools = createTools({
    vault: vault ?? new TypeVault({ types: DEFAULT_TYPES }, resolver),
    audit,
    access: rulesFromGrants([GRANT]),
    bounds: DEFAULT_BOUNDS,
    now: () => new Date("2026-12-23T10:20:30.000Z"),
    writes: { writer, crypt: fakeCrypt(), textPath, mediaType: (rel) => mediaTypeOf(DEFAULT_TYPES, rel) },
  });
  return { writes: tools.writes as WriteTools, audit, read: (path) => tools.read(alice, { path }) };
}

describe("TASK-026 AC-1: a failure before the decision tells nothing of what is at a path", () => {
  it("TASK-026 AC-1: move and delete under an existing hidden folder answer byte-equal to a missing one, audited with the path hash", async () => {
    const { writes, audit } = setup(new ProbingWriter());
    const pairs: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["delete", () => writes.delete(alice, { path: "secret/a.md" }), () => writes.delete(alice, { path: "gone/a.md" })],
      ["move source", () => writes.move(alice, { path: "secret/a.md", to: "m.md" }), () => writes.move(alice, { path: "gone/a.md", to: "m.md" })],
      ["move target", () => writes.move(alice, { path: "notes/a.md", to: "secret/x/a.md" }), () => writes.move(alice, { path: "notes/a.md", to: "gone/x/a.md" })],
    ];
    for (const [name, present, absent] of pairs) {
      const answer = JSON.stringify(await present());
      expect(answer, name).toBe(JSON.stringify(await absent()));
      expect(JSON.parse(answer), name).toEqual(NOT_FOUND);
    }
    expect(audit.records.map((record) => [record.outcome, record.reason, record.pathHash !== undefined])).toEqual([
      ["unavailable", "error", true],
      ["unavailable", "missing", true],
      ["unavailable", "error", true],
      ["unavailable", "missing", true],
      ["unavailable", "error", true],
      ["unavailable", "missing", true],
    ]);
  });

  it("TASK-026 AC-1: create and edit before their decision answer alike too", async () => {
    const { writes } = setup(new ProbingWriter(() => Object.assign(new Error("permission denied"), { code: "EACCES" }), undefined, "notes/"));
    expect(await writes.create(alice, { path: "notes/n.md", content: "x" })).toEqual(NOT_FOUND);
    expect(await writes.edit(alice, { path: "notes/a.md", revision: "0".repeat(64), append: "x" })).toEqual(NOT_FOUND);
  });

  it("TASK-026 AC-1: a dot segment or a segment over 255 bytes is refused before the writer opens anything", async () => {
    const writer = new ProbingWriter();
    const { writes, audit } = setup(writer);
    for (const answer of [
      await writes.delete(alice, { path: `.obsidian/${LONG}` }),
      await writes.delete(alice, { path: `notes/${LONG}` }),
      await writes.delete(alice, { path: ".git/config" }),
      await writes.move(alice, { path: "notes/a.md", to: `secret/${LONG}/a.md` }),
      await writes.move(alice, { path: "notes/a.md", to: ".obsidian/a.md" }),
      await writes.move(alice, { path: `.obsidian/${LONG}`, to: "a.md" }),
      await writes.create(alice, { path: `notes/${LONG}.md`, content: "x" }),
    ]) {
      expect(answer).toEqual(NOT_FOUND);
    }
    expect(writer.calls).toEqual([]);
    expect(audit.records.filter((record) => record.pathHash === undefined)).toEqual([]);
  });

  it("TASK-026 L1: a path past 4096 bytes only in NFC answers not found from every tool", async () => {
    const writer = new ProbingWriter();
    const { writes, read } = setup(writer);
    // 17 segments of 42 x U+0958: 2158 bytes as sent, 4300 in NFC.
    const grown = `${Array.from({ length: 16 }, () => "\u0958".repeat(42)).join("/")}/${"\u0958".repeat(41)}.md`;
    expect(Buffer.byteLength(grown)).toBeLessThan(4096);
    expect(Buffer.byteLength(grown.normalize("NFC"))).toBeGreaterThan(4096);
    for (const answer of [
      await read(grown),
      await writes.create(alice, { path: grown, content: "x" }),
      await writes.edit(alice, { path: grown, revision: "0".repeat(64), append: "x" }),
      await writes.move(alice, { path: grown, to: "m.md" }),
      await writes.move(alice, { path: "notes/a.md", to: grown }),
      await writes.delete(alice, { path: grown }),
    ]) {
      expect(answer).toEqual(NOT_FOUND);
    }
    expect(writer.calls).toEqual([]);
  });

  it("TASK-026 AC-1: a limit before the decision stays a limit", async () => {
    const { writes } = setup(new ProbingWriter(() => new LimitError("time")));
    expect(await writes.delete(alice, { path: "secret/a.md" })).toEqual({ ok: false, outcome: "limit", message: "time limit reached" });
  });

  it("TASK-026 AC-1, I2: an error once the policy allowed is an internal error, audited with both path hashes", async () => {
    const { writes, audit } = setup(new ProbingWriter(nameTooLong, new Error("mv failed")));
    expect(await writes.move(alice, { path: "notes/a.md", to: "notes/b.md" })).toEqual(INTERNAL);
    expect(await writes.delete(alice, { path: "notes/a.md" })).toEqual(INTERNAL);
    expect(await writes.create(alice, { path: "notes/c.md", content: "x" })).toEqual(INTERNAL);
    expect(audit.records.map((record) => [record.reason, record.pathHash !== undefined, record.toHash !== undefined])).toEqual([
      ["error", true, true],
      ["error", true, false],
      ["error", true, false],
    ]);
  });

  it("TASK-026 I2: an error in a read is audited with the path hash", async () => {
    class Failing extends TypeVault {
      override get(): Promise<Verdict> {
        return Promise.reject(new Error("boom"));
      }
    }
    const resolver = {} as StatusResolver;
    const { read, audit } = setup(new ProbingWriter(), new Failing({ types: DEFAULT_TYPES }, resolver));
    expect(await read("notes/a.md")).toEqual(INTERNAL);
    expect(audit.records).toMatchObject([{ outcome: "error", reason: "error", pathHash: expect.any(String) as string }]);
  });
});

describe("TASK-026 AC-4: past the entry bound a move or delete answers not found", () => {
  it("TASK-026 AC-4: a walk over the bound answers as missing, audited as file-limit with the path hash", async () => {
    const { writes, audit } = setup(new ProbingWriter(() => ({ ok: false, reason: "too-large" }), undefined, "notes/"));
    expect(await writes.move(alice, { path: "notes/box", to: "m" })).toEqual(NOT_FOUND);
    expect(await writes.delete(alice, { path: "notes/box" })).toEqual(NOT_FOUND);
    expect(audit.records.map((record) => [record.reason, record.pathHash !== undefined])).toEqual([
      ["file-limit", true],
      ["file-limit", true],
    ]);
  });
});
