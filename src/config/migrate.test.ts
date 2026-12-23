import { describe, expect, it } from "vitest";

import type { AccessRules, FileFacts, Grant, Identity } from "../contracts.js";
import { pathFacts } from "../policy/facts.js";
import { ACTIONS, loadRules } from "../policy/rules.js";
import { Grants } from "../view/grants.js";
import { CONVERTED_WARNING, migrateGrants } from "./migrate.js";

const ISSUER = "https://example.cloudflareaccess.com";
const alice: Identity = { issuer: ISSUER, subject: "alice" };
const bob: Identity = { issuer: ISSUER, subject: "bob" };
const mail: Identity = { issuer: ISSUER, subject: "opaque-id", email: "alice@example.com" };
const CALLERS: readonly Identity[] = [
  alice,
  bob,
  mail,
  { issuer: ISSUER, subject: "alice@example.com" },
  { ...mail, email: "mallory@example.com" },
  { ...alice, issuer: "https://other.example.com" },
  { issuer: ISSUER, subject: "user-1" },
  { issuer: ISSUER, subject: "00000000-0000-0000-0000-000000000000" },
  { issuer: ISSUER, subject: "opaque-2", email: "editor@example.com" },
];

/** The path patterns of every `covers` case in src/view/grants.test.ts, with the path each case checks. */
const COVERS_CASES: readonly (readonly [readonly string[], string])[] = [
  [["**"], "a/b/c.md"],
  [["notes/"], "notes/a.md"],
  [["notes/"], "notesx/a.md"],
  [["*.md"], "deep/x.md"],
  [["/top.md"], "deep/top.md"],
  [["**", "!private/**"], "private/x.md"],
  [["**", "!private/"], "private/sub/x.md"],
  [["**", "!private/"], "public/x.md"],
  [["notes/", "!notes/drafts/"], "notes/drafts/x.md"],
  [["notes/", "!notes/drafts/", "notes/drafts/ok.md"], "notes/drafts/ok.md"],
  [["!private/", "**"], "private/x.md"],
  [["**", "!\\#private/"], "#private/x.md"],
  [["**", "!\\#private/"], "private/x.md"],
  [["**", "!\\!bang/"], "!bang/x.md"],
  [["\\#tag/"], "#tag/a.md"],
  [["**", "!\\[x"], "[x"],
  [["**", "!\\[x/"], "[x/a.md"],
  [["Notes/"], "notes/x.md"],
  [["**", "!Private/"], "private/x.md"],
];

const EXTRA_PATHS = [
  "top.md",
  "x.md",
  "a/x.md",
  "a/y.md",
  "b/x.md",
  "b/sub/x.md",
  "b/locked/x.md",
  "inbox/new.md",
  "Inbox/new.md",
  "garden/tools/shed.md",
  "public/private/x.md",
  "PRIVATE/X.MD",
  "notes/Drafts/x.md",
  "İstanbul/x.md",
  "straße/x.md",
];

/** Every checked path, its case variants and every folder above it, so each grant set is compared on all of them. */
function corpus(): string[] {
  const paths = new Set<string>(["/"]);
  for (const rel of [...COVERS_CASES.map(([, rel]) => rel), ...EXTRA_PATHS]) {
    for (const variant of [rel, rel.toUpperCase(), rel.toLowerCase(), rel.charAt(0).toUpperCase() + rel.slice(1)]) {
      paths.add(variant);
      const segments = variant.split("/");
      for (let i = 1; i < segments.length; i += 1) paths.add(`${segments.slice(0, i).join("/")}/`);
    }
  }
  return [...paths];
}
const PATHS = corpus();

/** Path facts as the views will build them; a trailing "/" marks a folder, "/" alone the root. */
function factsOf(rel: string): FileFacts {
  const folder = rel.endsWith("/");
  return {
    ...pathFacts(folder ? rel.slice(0, -1) : rel, folder ? "folder" : "file"),
    properties: new Map(),
    tags: new Set(),
    gitCryptCovered: false,
    encrypted: false,
  };
}

function convert(grants: readonly Grant[]): AccessRules {
  const migration = migrateGrants(grants);
  if (!migration.ok) throw new Error(migration.problems.join("\n"));
  const loaded = loadRules(migration.rules);
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  expect(loaded.warnings).toEqual([]);
  return loaded.rules;
}

/** Every (identity, action, path) cell where the converted rules decide differently from 0.1 grants. */
function disagreements(grants: readonly Grant[]): string[] {
  const before = new Grants(grants);
  const after = convert(grants);
  const out: string[] = [];
  for (const caller of CALLERS) {
    if (before.has(caller) !== after.known(caller)) out.push(`${JSON.stringify(caller)} known`);
    for (const action of ACTIONS) {
      const decision = before.decide(caller, action);
      for (const rel of PATHS) {
        const was = decision.allowed && decision.scope.covers(rel === "/" ? "" : rel);
        const now = after.decide(caller, action, factsOf(rel)).allowed;
        if (was !== now) out.push(`${JSON.stringify(caller)} ${action} ${rel}: 0.1 ${String(was)}, rules ${String(now)}`);
      }
    }
  }
  return out;
}

const grant = (paths: readonly string[], tools: Grant["tools"] = ["read"], subject = "alice"): Grant => ({
  issuer: ISSUER,
  subject,
  tools,
  paths,
});

describe("ADR-003 AC-12 and PRD-001.R30: converted 0.1 grants decide as the grants did", () => {
  it.each(COVERS_CASES.map(([paths, rel]) => [paths, rel] as const))(
    "AC-12: the grant-path case %j (checking %s) decides the same on every identity, action and path",
    (paths) => {
      expect(disagreements([grant(paths)])).toEqual([]);
      expect(disagreements([grant(paths, ["*"])])).toEqual([]);
      expect(disagreements([grant(paths, ["list", "read", "move"]), grant(["**"], ["list"], "bob")])).toEqual([]);
    },
  );

  it.each([
    [
      "an exclusion in any of an identity's grants wins over another grant's allow",
      [grant(["**", "!private/"]), grant(["private/"])],
    ],
    ["any of an identity's grants holding the tool may cover the path", [grant(["a/"], ["list"]), grant(["b/"], ["read"])]],
    ["an action only when a grant lists it or *", [grant(["**"], ["read", "edit"]), grant(["**"], ["*"], "bob")]],
    ["a grant naming the token's email", [{ issuer: ISSUER, email: "alice@example.com", tools: ["read"], paths: ["**"] }]],
    ["per-path cells of the several-paths case", [grant(["a/**"], ["move"]), grant(["b/**", "!b/locked/"], ["move"])]],
    ["an exclusion only for the excluding grant's tools", [grant(["**", "!private/"], ["list"]), grant(["**"], ["read"])]],
    [
      "a subject grant and an email grant naming one caller",
      [
        { issuer: ISSUER, subject: "opaque-id", tools: ["list", "read"], paths: ["**", "!private/"] },
        { issuer: ISSUER, email: "alice@example.com", tools: ["read", "edit"], paths: ["**", "!notes/drafts/"] },
      ],
    ],
    ["another identity's exclusion", [grant(["**", "!private/"], ["*"], "bob"), grant(["**"], ["*"])]],
    ["the end-to-end and configuration test grant", [grant(["**"], ["list", "search", "read"], "user-1")]],
    [
      "the 0.1 example configuration's grants",
      [
        grant(["**"], ["list", "search", "read"], "00000000-0000-0000-0000-000000000000"),
        { issuer: ISSUER, email: "editor@example.com", tools: ["read", "create", "edit"], paths: ["inbox/**"] },
      ],
    ],
  ] as const)("AC-12: %s decides the same on every identity, action and path", (_name, grants) => {
    expect(disagreements(grants)).toEqual([]);
  });
});

describe("PRD-001.R30: the 0.1 conversion", () => {
  it("R30: each grant becomes an allow, each exclusion a limit keeping every other principal's actions", () => {
    const migration = migrateGrants([
      grant(["notes/", "!notes/drafts/"], ["list", "read"]),
      { issuer: ISSUER, email: "editor@example.com", tools: ["*"], paths: ["inbox/", "!inbox/locked/"] },
      grant(["archive/"], ["list"]),
    ]);
    expect(migration).toEqual({
      ok: true,
      rules: {
        principals: {
          "principal-0": { issuer: ISSUER, subject: "alice" },
          "principal-1": { issuer: ISSUER, email: "editor@example.com" },
        },
        roles: {},
        selectors: {},
        rules: [
          { id: "grant-0", files: { path: ["notes/"] }, allow: { "principal-0": ["list", "read"] } },
          {
            id: "grant-0-path-1",
            files: { path: ["notes/drafts/"] },
            limit: { "principal-0": ["search", "create", "edit", "move", "delete"], "principal-1": ["*"] },
          },
          { id: "grant-1", files: { path: ["inbox/"] }, allow: { "principal-1": ["*"] } },
          { id: "grant-1-path-1", files: { path: ["inbox/locked/"] }, limit: { "principal-0": ["*"], "principal-1": [] } },
          { id: "grant-2", files: { path: ["archive/"] }, allow: { "principal-0": ["list"] } },
        ],
      },
      warnings: [],
    });
  });

  it("R30: no grants convert to no rules", () => {
    expect(migrateGrants([])).toEqual({ ok: true, rules: { principals: {}, roles: {}, selectors: {}, rules: [] }, warnings: [] });
  });

  it("R30: refuses, naming each, a pattern or identity the rules cannot express exactly", () => {
    const migration = migrateGrants([
      grant(["**", "!cafe\u0301/"]),
      grant(["\u2764\uFE0F/"], ["read"], "bob"),
      grant(["!private/"], ["read"], "carol"),
      grant(["!other/"], ["list"], "carol"),
    ]);
    expect(migration.ok).toBe(false);
    if (migration.ok) return;
    expect(migration.problems).toHaveLength(3);
    expect(migration.problems[0]).toMatch(/^grants\[0\]\.paths\[1\]: .* is not in Unicode NFC/u);
    expect(migration.problems[1]).toMatch(/^grants\[1\]\.paths\[0\]: .* contains U\+FE0F/u);
    expect(migration.problems[2]).toMatch(/^grants\[2\]: no grant for this identity allows any path/u);
  });

  it('TASK-027 AC-3 (PRD-001.R30): a "?" in a 0.1 exclusion refuses the conversion, as the limit it becomes would be refused', () => {
    const migration = migrateGrants([{ issuer: ISSUER, subject: "alice", tools: ["read"], paths: ["**", "!draft-?.md", "notes/?.md"] }]);
    if (migration.ok) throw new Error("expected the conversion to be refused");
    expect(migration.problems).toEqual([
      'grants[0].paths[1]: "!draft-?.md" uses "?" in an exclusion, which converts to a limit, and a limit may not use "?"; write "*"',
    ]);
  });

  it("AC-15: the conversion warning names migrate-config", () => {
    expect(CONVERTED_WARNING).toContain("migrate-config");
  });

  it("ADR-003 review2 F7 (PRD-001.R62): the conversion warning names the accepted difference for U+FE0F and normalization variants", () => {
    const grants: Grant[] = [{ issuer: ISSUER, subject: "alice", tools: ["read"], paths: ["\u{1F600}/**", "caf\u00E9/**"] }];
    const scope = new Grants(grants).decide(alice, "read");
    const migration = migrateGrants(grants);
    if (!scope.allowed || !migration.ok) throw new Error("setup");
    const loaded = loadRules(migration.rules);
    if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
    for (const path of ["\u{1F600}\uFE0F/x.md", "cafe\u0301/x.md"]) {
      expect([path, scope.scope.covers(path), loaded.rules.decide(alice, "read", factsOf(path)).allowed]).toEqual([path, false, true]);
    }
    expect(CONVERTED_WARNING).toContain("names that differ only by U+FE0F or Unicode normalization are one name (R62)");
  });

  it("ADR-003 G10 and PRD-001.R30: a 0.1 write grant without list or read converts narrower, with a warning", () => {
    const migration = migrateGrants([
      { issuer: "https://id.example.com", subject: "writer", tools: ["create", "edit"], paths: ["notes/"] },
      { issuer: "https://id.example.com", subject: "full", tools: ["*"], paths: ["**"] },
      { issuer: "https://id.example.com", subject: "editor", tools: ["list", "read", "edit"], paths: ["**"] },
    ]);
    if (!migration.ok) throw new Error("conversion failed");
    expect(migration.warnings).toEqual([
      expect.stringMatching(/^grants\[0\]: gives create, edit without list and read; /u),
    ]);
  });

  it("ADR-003 codex F26 (PRD-001.R30): a move between two grants, refused in 0.1, is allowed after conversion, with a warning", () => {
    const grants: Grant[] = [
      { issuer: ISSUER, subject: "alice", tools: ["list", "read", "move"], paths: ["a/**"] },
      { issuer: ISSUER, subject: "alice", tools: ["list", "read", "move"], paths: ["b/**"] },
      { issuer: ISSUER, subject: "bob", tools: ["*"], paths: ["c/**"] },
    ];
    const migration = migrateGrants(grants);
    if (!migration.ok) throw new Error("conversion failed");
    const loaded = loadRules(migration.rules);
    if (!loaded.ok) throw new Error("load failed");
    // 0.1: one grant had to cover both ends of the move.
    const old = new Grants(grants).decide(alice, "move");
    if (!old.allowed) throw new Error("0.1 refused move");
    expect(old.scope.covers("a/x.md") && old.scope.covers("b/x.md")).toBe(true);
    expect(old.scope.coversAll(["a/x.md", "b/x.md"])).toBe(false);
    // Access rules: move needs move on each end from any allow (ADR-003 G7), so the whole operation is now allowed.
    const decide = (path: string) => loaded.rules.decide(alice, "move", factsOf(path)).allowed;
    expect(decide("a/x.md") && decide("b/x.md")).toBe(true);
    expect(migration.warnings).toEqual([expect.stringMatching(/^grants\[0\], grants\[1\]: .*move between them/u)]);
    // One grant per identity: nothing to warn about.
    const single = migrateGrants([grants[0] as Grant, grants[2] as Grant]);
    expect(single.ok && single.warnings).toEqual([]);
  });
});
