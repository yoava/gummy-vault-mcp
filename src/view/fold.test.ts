import { describe, expect, it } from "vitest";

import { caseVariants, codePoints, ignorables } from "../policy/testing.js";
import { fold, looseFold, skeleton } from "./fold.js";

const IGNORABLES = ignorables();
/** Spellings ending in U+0345 or a letter holding it, with the kernel's folded form. */
const IOTA_SPELLINGS: readonly (readonly [string, string])[] = [
  ["ε\u0345", "ει"],
  ["α\u0345", "αι"],
  ["ᾳ", "αι"],
  ["ῃ", "ηι"],
  ["ῳ", "ωι"],
];
/** The combining diacritical marks block: the marks NFC composes or reorders with Latin, Greek and Cyrillic letters. */
const MARKS = Array.from({ length: 0x70 }, (_, i) => String.fromCodePoint(0x300 + i));
/** Whole-Unicode sweeps take a second or two alone and longer beside other test files. */
const SWEEP_MS = 60_000;

describe("TASK-041: folding long runs of combining marks", () => {
  // U+0301 (class 230) before U+0316 (class 220): NFC moves every second mark past every first one.
  const outOfOrder = (marks: number): string => `a${"\u0301".repeat(marks / 2)}${"\u0316".repeat(marks / 2)}`;

  it("PRD-001.R52: 256 KiB of out-of-order marks folds in well under a second", () => {
    const start = performance.now();
    fold(outOfOrder(128 * 1024));
    // Plain NFC takes over ten seconds here; this takes tens of milliseconds.
    expect(performance.now() - start).toBeLessThan(2000);
  }, SWEEP_MS);

  it("TASK-053 (PRD-001.R52): marks that only NFKC makes of other characters fold as fast", () => {
    const start = performance.now();
    looseFold(`a${"\uFF9E\u0334".repeat(64 * 1024)}`);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(looseFold("\uFF76\uFF9E")).toBe("\u30AC");
  }, SWEEP_MS);

  it("PRD-001.R46: a run no name can exceed is still folded as NFC orders it", () => {
    for (const marks of [2, 64, 126]) {
      const text = outOfOrder(marks);
      expect(fold(text)).toBe(text.normalize("NFC").toUpperCase().toLowerCase());
      expect(fold(text)).toBe(fold(text.normalize("NFD")));
    }
  });

  it("PRD-001.R46: text around a long run folds as it does alone", () => {
    const folded = fold(`STRAẞE E\u0301\n${outOfOrder(1000)}\nSTRAẞE E\u0301`);
    expect(folded.startsWith("strasse \u00E9\n")).toBe(true);
    expect(folded.endsWith("\nstrasse \u00E9")).toBe(true);
    expect(folded.split("\n")).toHaveLength(3);
  });
});

describe("TASK-027 AC-1: folding as a Linux casefold folder compares names", () => {
  it("TASK-027 AC-1 (PRD-001.R62): fold is a fixpoint for every code point", () => {
    const unstable = [...codePoints()].filter((c) => fold(fold(c)) !== fold(c));
    expect(unstable).toEqual([]);
    expect(fold("ẞ")).toBe("ss");
    expect(fold("paẞwords")).toBe(fold("passwords"));
  }, SWEEP_MS);

  it("TASK-027 AC-1 (PRD-001.R62): pair sweep: every code point and each of its case variants share one skeleton", () => {
    const pairs: string[] = [];
    const differ: string[] = [];
    for (const c of codePoints()) {
      for (const variant of caseVariants(c)) {
        pairs.push(c);
        if (skeleton(variant) !== skeleton(c)) differ.push(`U+${c.codePointAt(0)?.toString(16) ?? ""} ${variant}`);
      }
    }
    expect(differ).toEqual([]);
    // Unicode's full case folding maps about 1,560 code points; their variants make thousands of pairs.
    expect(pairs.length).toBeGreaterThan(2000);
  }, SWEEP_MS);

  it("TASK-027 AC-1 (PRD-001.R62): the skeleton drops every default-ignorable code point, U+FE0F included", () => {
    expect(IGNORABLES.length).toBeGreaterThan(4000);
    for (const c of ["\u00AD", "\u200B", "\u200C", "\u200D", "\u2060", "\uFEFF", "\uFE00", "\uFE0E", "\uFE0F", "\u{E0001}"]) {
      expect(IGNORABLES).toContain(c);
    }
    const kept = IGNORABLES.filter((c) => skeleton(`pass${c}words`) !== "passwords");
    expect(kept).toEqual([]);
    expect(skeleton("\u200B.Obsidian")).toBe(".obsidian");
    // The exact form, which allows also need, keeps them.
    expect(fold("pass\u00ADwords")).not.toBe(fold("passwords"));
  }, SWEEP_MS);
  it("TASK-027 AC-1 (PRD-001.R62): fold is a fixpoint for every folding code point followed by a combining mark", () => {
    const folding = [...codePoints()].filter((c) => fold(c) !== c);
    const unstable: string[] = [];
    for (const c of folding) {
      for (const mark of MARKS) {
        const once = fold(c + mark);
        if (fold(once) !== once) unstable.push(`U+${c.codePointAt(0)?.toString(16) ?? ""} U+${mark.codePointAt(0)?.toString(16) ?? ""}`);
      }
    }
    expect(unstable).toEqual([]);
    expect(folding.length).toBeGreaterThan(1000);
    // Four steps: "ẞ\u0301", "ß\u0301", "ss\u0301", "sś".
    expect(fold("ẞ\u0301")).toBe("sś");
  }, SWEEP_MS);

  it("TASK-027 AC-1 (PRD-001.R62): U+0345 folds to iota before an ignorable drops, so a following mark lands on the iota", () => {
    const differ: string[] = [];
    for (const ignorable of IGNORABLES) {
      if (skeleton(`ε\u0345${ignorable}\u0301`) !== skeleton("εί")) differ.push(`U+${ignorable.codePointAt(0)?.toString(16) ?? ""}`);
    }
    for (const mark of MARKS) {
      for (const [spelling, folded] of IOTA_SPELLINGS) {
        if (skeleton(`${spelling}\u034F${mark}`) !== skeleton(`${folded}${mark}`)) differ.push(`${spelling} U+${mark.codePointAt(0)?.toString(16) ?? ""}`);
      }
    }
    expect(differ).toEqual([]);
    expect(skeleton("ᾳ\u034F\u0342δης")).toBe(skeleton("αῖδης"));
  }, SWEEP_MS);
});
