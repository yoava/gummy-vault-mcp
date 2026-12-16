import { describe, expect, it } from "vitest";

import type { Grant } from "../contracts.js";
import { Grants, patternProblem } from "./grants.js";

const ISSUER = "https://example.cloudflareaccess.com";
const caller = { issuer: ISSUER, subject: "alice" };

function covers(paths: string[], rel: string): boolean {
  const grant: Grant = { issuer: ISSUER, subject: "alice", tools: ["read"], paths };
  const decision = new Grants([grant]).decide(caller, "read");
  if (!decision.allowed) throw new Error("expected a grant");
  return decision.scope.covers(rel);
}

describe("PRD-001.R30: grant path globs", () => {
  it.each([
    [["**"], "a/b/c.md", true],
    [["notes/"], "notes/a.md", true],
    [["notes/"], "notesx/a.md", false],
    [["*.md"], "deep/x.md", true],
    [["/top.md"], "deep/top.md", false],
    [["**", "!private/**"], "private/x.md", false],
    [["**", "!private/"], "private/sub/x.md", false],
    [["**", "!private/"], "public/x.md", true],
    [["notes/", "!notes/drafts/"], "notes/drafts/x.md", false],
    [["notes/", "!notes/drafts/", "notes/drafts/ok.md"], "notes/drafts/ok.md", false],
    [["!private/", "**"], "private/x.md", false],
    [["**", "!\\#private/"], "#private/x.md", false],
    [["**", "!\\#private/"], "private/x.md", true],
    [["**", "!\\!bang/"], "!bang/x.md", false],
    [["\\#tag/"], "#tag/a.md", true],
    [["**", "!draft[0-9]/"], "draft1/x.md", false],
    [["**", "!\\[x/"], "[x/a.md", false],
    [[], "x.md", false],
    [["Notes/"], "notes/x.md", false],
    [["**", "!Private/"], "private/x.md", false],
  ])("PRD-001.R30: %j covers %s: %s", (paths, rel, expected) => {
    expect(covers(paths, rel)).toBe(expected);
  });

  it.each([
    "",
    "  ",
    "!",
    "#private/",
    "!#private/",
    "!!private/",
    "!private\\",
    "!priv[ate/",
    "!private/\nsecret/",
    "!\uFEFFprivate/",
    "!pri\u0007vate/",
    "!x[[:digit:]",
    "!x[[:upper:]]",
  ])(
    "PRD-001.R30: refuses the malformed path pattern %j",
    (pattern) => {
      expect(patternProblem(pattern)).toBeDefined();
      expect(() => new Grants([{ issuer: ISSUER, subject: "alice", tools: ["read"], paths: ["**", pattern] }])).toThrow(
        "grant path",
      );
    },
  );

  it("PRD-001.R30: an exclusion in any of an identity's grants wins over another grant's allow", () => {
    const grants = new Grants([
      { issuer: ISSUER, subject: "alice", tools: ["read"], paths: ["**", "!private/"] },
      { issuer: ISSUER, subject: "alice", tools: ["read"], paths: ["private/"] },
    ]);
    const read = grants.decide(caller, "read");
    if (!read.allowed) throw new Error("expected a grant");
    expect(read.scope.covers("private/x.md")).toBe(false);
    expect(read.scope.covers("Private/x.md")).toBe(false);
    expect(read.scope.covers("public/x.md")).toBe(true);
  });

  it("PRD-001.R30: any of an identity's grants holding the tool may cover the path", () => {
    const grants = new Grants([
      { issuer: ISSUER, subject: "alice", tools: ["list"], paths: ["a/"] },
      { issuer: ISSUER, subject: "alice", tools: ["read"], paths: ["b/"] },
    ]);
    const read = grants.decide(caller, "read");
    if (!read.allowed) throw new Error("expected a grant");
    expect(read.scope.covers("a/x.md")).toBe(false);
    expect(read.scope.covers("b/x.md")).toBe(true);
    expect(grants.decide(caller, "search")).toEqual({ allowed: false, reason: "tool-not-granted" });
    expect(grants.decide({ issuer: ISSUER, subject: "bob" }, "read")).toEqual({ allowed: false, reason: "no-grant" });
  });
});
