import { describe, expect, it } from "vitest";
import { segmentsOf, validSegment } from "../resolver/fd.js";
import { parseFolder, parseRel } from "./path.js";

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
