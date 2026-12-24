import { describe, expect, it } from "vitest";
import { FakeAudit } from "../audit/testing.js";
import { DEFAULT_BOUNDS, DEFAULT_TYPES } from "../config/config.js";
import type { Identity, WriteTools } from "../contracts.js";
import { fakeCrypt, rulesFromGrants } from "../policy/testing.js";
import { isTextPath, mediaTypeOf, TypeVault } from "../policy/vault.js";
import type { StatusResolver } from "../resolver/resolver.js";
import { revisionOf } from "../write/revision.js";
import type { Writer } from "../write/writer.js";
import { createTools } from "./tools.js";
import { OLD_ABSENT, OLD_SEVERAL } from "./write-view.js";

const ISSUER = "https://example.cloudflareaccess.com";
const alice: Identity = { issuer: ISSUER, subject: "alice", email: "alice@example.com" };

/** The write tools over a writer that holds one note, `text`, in memory and judges and changes it as the Linux writer does. */
function setup(text: string): { writes: WriteTools; audit: FakeAudit; revision: string; note: () => string } {
  let current = new TextEncoder().encode(text);
  const unused = (): Promise<never> => Promise.reject(new Error("unused"));
  const writer: Writer = {
    create: unused,
    move: unused,
    trash: unused,
    update: (_rel, _revision, _maxBytes, change, judge) => {
      const refusal = judge?.(current);
      if (refusal !== undefined) return Promise.resolve({ ok: false, reason: "refused", refusal });
      const next = change(current);
      if (typeof next === "string") return Promise.resolve({ ok: false, reason: "refused", refusal: next });
      current = Uint8Array.from(next);
      return Promise.resolve({ ok: true, revision: revisionOf(current) });
    },
  };
  const audit = new FakeAudit();
  const tools = createTools({
    vault: new TypeVault({ types: DEFAULT_TYPES }, {} as StatusResolver),
    audit,
    access: rulesFromGrants([{ issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**"] }]),
    bounds: DEFAULT_BOUNDS,
    writes: { writer, crypt: fakeCrypt(), textPath: (rel) => isTextPath(DEFAULT_TYPES, rel), mediaType: (rel) => mediaTypeOf(DEFAULT_TYPES, rel) },
  });
  return { writes: tools.writes as WriteTools, audit, revision: revisionOf(current), note: () => new TextDecoder().decode(current) };
}

describe("PRD-001.R36: an edit's result is text, whatever it reads", () => {
  it.each(["absent", "several"])("PRD-001.R36: an edit whose result is the text %j is written in every mode", async (word) => {
    const path = "notes/a.md";
    for (const [before, change] of [
      ["x", { content: word }],
      [word.slice(0, 3), { append: word.slice(3) }],
      [`${word}!`, { old: "!", new: "" }],
    ] as const) {
      const { writes, audit, revision, note } = setup(before);
      expect(await writes.edit(alice, { path, revision, ...change }), JSON.stringify(change)).toMatchObject({ ok: true });
      expect(note()).toBe(word);
      expect(audit.records).toMatchObject([{ outcome: "ok", path, bytes: word.length }]);
    }
  });

  it("PRD-001.R36: a passage found nowhere or twice is still refused, the note unchanged", async () => {
    const { writes, revision, note } = setup("one two two");
    expect(await writes.edit(alice, { path: "a.md", revision, old: "three", new: "x" })).toMatchObject({ ok: false, message: OLD_ABSENT });
    expect(await writes.edit(alice, { path: "a.md", revision, old: "two", new: "x" })).toMatchObject({ ok: false, message: OLD_SEVERAL });
    expect(note()).toBe("one two two");
  });
});
