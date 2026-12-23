import { describe, expect, it } from "vitest";
import { MAX_SEGMENT_BYTES, segmentsOf, validSegment } from "../resolver/fd.js";
import { MAX_DEPTH, parseFolder, parsePath, parseRel } from "./path.js";

describe("ADR-003 codex F10: ill-formed Unicode never names a vault path", () => {
  it("ADR-003 codex F10 (PRD-001.R2): a lone surrogate is refused by the path parser and the resolver", () => {
    for (const bad of ["a\uD800.md", "notes/\uDC00/a.md", "\uDBFF"]) {
      expect(parseRel(bad)).toBeUndefined();
      expect(parseFolder(bad)).toBeUndefined();
      expect(segmentsOf(bad)).toBeUndefined();
    }
    expect(validSegment("x\uD83D")).toBe(false);
    // A well-formed pair is a valid name.
    expect(parseRel("notes/😀.md")).toBe("notes/😀.md");
    expect(segmentsOf("notes/😀.md")).toEqual(["notes", "😀.md"]);
  });
});

describe("TASK-026: path segment and depth bounds", () => {
  it("TASK-026 AC-1: a segment over 255 UTF-8 bytes is refused on the read and write sides", () => {
    expect(MAX_SEGMENT_BYTES).toBe(255);
    for (const name of ["x".repeat(255), `${"é".repeat(127)}x`]) {
      expect(validSegment(name), name).toBe(true);
      expect(segmentsOf(`notes/${name}`)).toEqual(["notes", name]);
    }
    // 256 bytes, in ASCII and in two-byte characters.
    for (const name of ["x".repeat(256), "é".repeat(128), "x".repeat(300)]) {
      expect(validSegment(name), name).toBe(false);
      expect(segmentsOf(`.obsidian/${name}`)).toBeUndefined();
      expect(segmentsOf(`${name}/a.md`)).toBeUndefined();
    }
  });

  it("TASK-026 AC-1: a segment that passes 255 bytes only in NFC is refused", () => {
    // U+0958 is 3 UTF-8 bytes and normalizes to two characters of 6 bytes.
    const grows = (count: number): string => "\u0958".repeat(count);
    expect(Buffer.byteLength(grows(43))).toBe(129);
    expect(Buffer.byteLength(grows(43).normalize("NFC"))).toBe(258);
    expect(parseRel(`notes/${grows(42)}`)).toBe(`notes/${grows(42).normalize("NFC")}`);
    expect(segmentsOf(`notes/${grows(42).normalize("NFC")}`)).toEqual(["notes", grows(42).normalize("NFC")]);
    // Every segment check runs on the parsed, NFC rel, so the 258-byte form is the one measured.
    const rel = parseRel(`notes/${grows(43)}`);
    expect(rel).toBe(`notes/${grows(43).normalize("NFC")}`);
    expect(segmentsOf(rel ?? "")).toBeUndefined();
    expect(validSegment(grows(43))).toBe(false);
  });

  it("TASK-026 L1: the 4096-byte path bound holds for the NFC form", () => {
    const segment = "\u0958".repeat(42);
    // 17 segments of 126 bytes in, 252 in NFC: 2158 bytes in, 4300 in NFC.
    const grown = Array.from({ length: 17 }, () => segment).join("/");
    expect(Buffer.byteLength(grown)).toBeLessThan(4096);
    expect(Buffer.byteLength(grown.normalize("NFC"))).toBeGreaterThan(4096);
    expect(parsePath(grown)).toBeUndefined();
    expect(parseRel(grown)).toBeUndefined();
    // Exactly 4096 bytes in NFC is accepted; one byte more is not.
    const at = (tail: number): string => `${Array.from({ length: 16 }, () => segment).join("/")}/${"x".repeat(tail)}.md`;
    expect(Buffer.byteLength(at(45).normalize("NFC"))).toBe(4096);
    expect(parseRel(at(45))).toBe(at(45).normalize("NFC"));
    expect(parseRel(at(46))).toBeUndefined();
  });

  it("TASK-026 AC-2: a request path deeper than 32 segments is refused; parsePath alone takes any depth", () => {
    expect(MAX_DEPTH).toBe(32);
    const deep = (depth: number): string => [...Array.from({ length: depth - 1 }, () => "d"), "x.md"].join("/");
    expect(parseRel(deep(32))).toBe(deep(32));
    expect(parseFolder(`${deep(32)}/`)).toBe(deep(32));
    expect(parseRel(deep(33))).toBeUndefined();
    expect(parseFolder(deep(33))).toBeUndefined();
    expect(parsePath(deep(34))).toBe(deep(34));
    expect(parsePath(deep(33).replace("x.md", ".."))).toBeUndefined();
  });
});

describe("TASK-027 AC-1: segment rules judge the name as a Linux casefold folder compares it", () => {
  it("TASK-027 AC-1 (PRD-001.R2): a segment whose skeleton is empty, \".\" or \"..\" is refused by the parser and the resolver", () => {
    for (const bad of ["\u200B", "a/\u00AD\u200D/b.md", "\u200B./x.md", ".\u2060./x.md", "a/\uFE0F/b.md"]) {
      expect(parseRel(bad), bad).toBeUndefined();
      expect(segmentsOf(bad), bad).toBeUndefined();
    }
  });

  it("TASK-027 AC-1 (PRD-001.R2): the refused-segment rules apply to the skeleton", () => {
    for (const bad of [".\u200B.namedfork", "note.md.\u200B", "note \u00AD", "N\u200BUL.md", "C\u00ADON", "PROG\u200BRA~1"]) {
      expect(validSegment(bad), bad).toBe(false);
    }
    for (const good of ["a\u200Bb.md", "\u{1F468}\u200D\u{1F469}.md", "café.md", "STRAẞE.md"]) expect(validSegment(good), good).toBe(true);
  });
});
