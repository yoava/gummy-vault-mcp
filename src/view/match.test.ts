import { describe, expect, it } from "vitest";
import type { SearchHit } from "../contracts.js";
import { fold } from "./fold.js";
import { collectHits, nameMatcher } from "./match.js";

/** The line-by-line matcher before the whole-text check (0.4.0), the reference the fast path must equal. */
function lineByLine(rel: string, text: string, needle: string, hits: SearchHit[], limit: number): void {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length && hits.length < limit; index++) {
    const raw = lines[index] ?? "";
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fold(line).includes(needle)) {
      hits.push({ path: rel, line: index + 1, snippet: Array.from(line.trim().slice(0, 400)).slice(0, 200).join("") });
    }
  }
}

/** Deterministic: a fixed-seed generator, so a failure replays. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    // Math.imul: a float product of this size loses its low bits and the sequence collapses.
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state / 2147483648;
  };
}

// Code points whose folding is unusual: multi-step (ẞ), context-free sigma, combining marks beside a newline, U+FE0F, ligatures, dotted I.
const ALPHABET = ["a", "A", "s", "S", "ẞ", "ß", "Σ", "σ", "ς", "e", "\u0301", "\u030A", "Å", "\uFE0F", "İ", "i", "ﬀ", "f", " ", "\n", "\r", "#", "1", "\uD83D", "\uDE00"];

describe("TASK-036: full-scan matching", () => {
  it("PRD-001.R46: a matching file name is folded once per request however often it is asked, and a rejected one is not kept", () => {
    let calls = 0;
    const counting = (text: string): string => {
      calls++;
      return fold(text);
    };
    const matches = nameMatcher(fold("NOTE"), counting);
    expect([matches("a/Note-1.md"), matches("a/Note-1.md"), matches("a/Note-1.md")]).toEqual([true, true, true]);
    expect(matches("note/other.md")).toBe(false);
    expect(matches("note/other.md")).toBe(false);
    expect(calls).toBe(3);
  });

  it("PRD-001.R46: the chunked check finds exactly the line-by-line hits, on texts mixing case, sigma, combining marks, lone surrogates and newlines", () => {
    const next = generator(20261224);
    const pick = (): string => ALPHABET[Math.floor(next() * ALPHABET.length)] ?? "a";
    for (let round = 0; round < 4000; round++) {
      const text = Array.from({ length: 1 + Math.floor(next() * 40) }, pick).join("");
      const start = Math.floor(next() * text.length);
      // Half the needles come from the text itself (often a hit), half are random (often none); some hold a newline.
      const raw = next() < 0.5 ? text.slice(start, start + 1 + Math.floor(next() * 4)) : Array.from({ length: 1 + Math.floor(next() * 3) }, pick).join("");
      const needle = fold(raw);
      if (needle === "") continue;
      const limit = 1 + Math.floor(next() * 5);
      // Chunks of 0 to 12 characters put chunk cuts at every position; the default leaves the text whole.
      const chunk = next() < 0.8 ? Math.floor(next() * 13) : undefined;
      const fast: SearchHit[] = [];
      const reference: SearchHit[] = [];
      collectHits("n.md", text, needle, fast, limit, chunk);
      lineByLine("n.md", text, needle, reference, limit);
      expect({ text, needle, chunk, hits: fast }).toEqual({ text, needle, chunk, hits: reference });
    }
  });

  it.each([
    ["an empty text", "", "", 3, 0],
    ["an empty needle", "a\n\nb\n", "", 10, 0],
    ["a lone high surrogate", "x\uD800\ny\uD800", "\uD800", 10, 1],
    ["a lone low surrogate at a cut", "ab\n\uDC00c\n", "\udc00", 10, 1],
    ["hits already collected", "aa\naa\naa", "a", 4, 3],
    ["a trailing newline and CRLF", "A\r\nA\r\n", "a", 10, 2],
  ])("PRD-001.R46: %s gives the line-by-line hits at every chunk size", (_name, text, needle, limit, prior) => {
    for (const chunk of [0, 1, 2, 3, 5, undefined]) {
      const before = Array.from({ length: prior }, (_, i): SearchHit => ({ path: "p.md", line: i + 1, snippet: "" }));
      const fast = [...before];
      const reference = [...before];
      collectHits("n.md", text, needle, fast, limit, chunk);
      lineByLine("n.md", text, needle, reference, limit);
      expect({ chunk, hits: fast }).toEqual({ chunk, hits: reference });
    }
  });

  it("PRD-001.R46: a multi-step fold and a final sigma split by a newline match only within their line", () => {
    const hits: SearchHit[] = [];
    collectHits("n.md", "STRAẞE\r\nΟΔΟΣ\nend", fold("strasse"), hits, 10);
    collectHits("n.md", "STRAẞE\r\nΟΔΟΣ\nend", fold("οδος"), hits, 10);
    collectHits("n.md", "ab\ncd", "b\nc", hits, 10);
    expect(hits).toEqual([
      { path: "n.md", line: 1, snippet: "STRAẞE" },
      { path: "n.md", line: 2, snippet: "ΟΔΟΣ" },
    ]);
  });
});
