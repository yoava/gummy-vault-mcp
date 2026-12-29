import { describe, expect, it } from "vitest";

import type { AccessRules } from "../contracts.js";
import { ACTIONS, loadRules } from "./rules.js";
import { byEmail, bySubject, facts, ISSUER } from "./testing.js";

const base = {
  principals: {
    alice: { issuer: ISSUER, email: "alice@example.com" },
    bot: { issuer: ISSUER, subject: "bot-1" },
  },
  roles: { people: ["alice"], agents: ["bot"] },
};

function load(rules: unknown[], extra: Record<string, unknown> = {}): AccessRules {
  const result = loadRules({ ...base, ...extra, rules });
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.rules;
}

function problems(input: unknown): readonly string[] {
  const result = loadRules(input);
  if (result.ok) throw new Error("expected the configuration to be refused");
  return result.problems;
}

const alice = byEmail("alice@example.com");
const bot = bySubject("bot-1");

describe("TASK-051 AC-2 (PRD-001.R62, PRD-001.R63): a restriction on a property value", () => {
  it.each([{ property: { mood: "❤\uFE0F" } }, { not: { property: { mood: "❤\uFE0F" } } }])("holds for the other spelling: %j", (files) => {
    const rules = load([
      { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
      { id: "mood", files, limit: { alice: ["list"] } },
    ]);
    const other = facts("a.md", { properties: new Map([["mood", "❤"]]) });
    expect(rules.decide(alice, "read", other).allowed).toBe(false);
    expect(rules.restrictions(other)).toEqual(["mood"]);
  });
});

describe("PRD-001.R61: decisions", () => {
  it("PRD-001.R61: allows add up and name every granting rule", () => {
    const rules = load([
      { id: "b-read", files: { path: ["notes/"] }, allow: { people: ["read"] } },
      { id: "a-read", files: { path: ["**"] }, allow: { alice: ["read", "list"] } },
    ]);
    expect(rules.decide(alice, "read", facts("notes/x.md"))).toEqual({ allowed: true, rules: ["a-read", "b-read"] });
    expect(rules.decide(alice, "list", facts("notes/x.md"))).toEqual({ allowed: true, rules: ["a-read"] });
    expect(rules.decide(alice, "edit", facts("notes/x.md"))).toEqual({ allowed: false, rules: [], reason: "no-allow" });
  });

  it('PRD-001.R61: "*" grants all seven actions', () => {
    const rules = load([{ id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } }]);
    for (const action of ACTIONS) expect(rules.decide(alice, action, facts("a.md")).allowed).toBe(true);
    expect(ACTIONS).toEqual(["list", "search", "read", "create", "edit", "move", "delete"]);
  });

  it("PRD-001.R61: a principal is matched by issuer and email or subject", () => {
    const rules = load([{ id: "all", files: { path: ["**"] }, allow: { alice: ["read"], bot: ["read"] } }]);
    expect(rules.decide({ issuer: ISSUER, subject: "x", email: "alice@example.com" }, "read", facts("a.md")).allowed).toBe(true);
    expect(rules.decide({ issuer: "https://other.example.com", subject: "x", email: "alice@example.com" }, "read", facts("a.md")).allowed).toBe(false);
    expect(rules.decide({ issuer: ISSUER, subject: "alice@example.com" }, "read", facts("a.md")).allowed).toBe(false);
    expect(rules.decide({ issuer: ISSUER, subject: "bot-1", email: "x@example.com" }, "read", facts("a.md")).allowed).toBe(true);
  });

  it("PRD-001.R30: known is true only for a caller some allow names", () => {
    const rules = load([
      { id: "all", files: { path: ["**"] }, allow: { people: ["read"] } },
      { id: "no-bot", files: { path: ["**"] }, deny: { bot: ["*"] } },
    ]);
    expect(rules.known(alice)).toBe(true);
    expect(rules.known(bot)).toBe(false);
    expect(rules.known(bySubject("stranger"))).toBe(false);
  });

  it("PRD-001.R12: a deny removes only what it lists for the caller, and names the vetoing rules", () => {
    const rules = load([
      { id: "all", files: { path: ["**"] }, allow: { people: ["*"], agents: ["*"] } },
      { id: "no-moves", files: { path: ["**"] }, deny: { agents: ["move", "delete"] } },
      { id: "no-archive-moves", files: { path: ["/archive/"] }, deny: { bot: ["move"] } },
    ]);
    expect(rules.decide(bot, "move", facts("archive/a.md"))).toEqual({
      allowed: false,
      rules: ["no-archive-moves", "no-moves"],
      reason: "deny",
    });
    expect(rules.decide(bot, "edit", facts("archive/a.md"))).toEqual({ allowed: true, rules: ["all"] });
    expect(rules.decide(alice, "move", facts("archive/a.md"))).toEqual({ allowed: true, rules: ["all"] });
  });

  it("PRD-001.R61: restrictions lists every matching limit and deny; an unknown fact matches", () => {
    const rules = load([
      { id: "all", files: { path: ["**"] }, allow: { people: ["*"] } },
      { id: "secret", files: { property: { secret: true } }, limit: { people: ["list"] } },
      { id: "archive", files: { path: ["/archive/"] }, deny: { people: ["delete"] } },
    ]);
    expect(rules.restrictions(facts("a.md"))).toEqual([]);
    expect(rules.restrictions(facts("archive/a.md", { properties: "unknown" }))).toEqual(["archive", "secret"]);
    expect(rules.restrictions(facts("Archive/a.md"))).toEqual(["archive"]);
  });
});

describe("PRD-001.R9: load refuses an invalid configuration, naming every problem (ADR-003 AC-6)", () => {
  it("PRD-001.R9: names every problem at once", () => {
    const found = problems({
      principals: {
        alice: { issuer: ISSUER, email: "alice@example.com", subject: "a" },
        bob: { issuer: ISSUER },
        carol: { email: "carol@example.com", nick: "c" },
      },
      roles: { owners: ["alice", "dave"], alice: [] },
      selectors: { loop: { not: "loop" } },
      rules: [
        { id: "a", files: { path: ["**"] }, allow: { owners: ["read", "print"] } },
        { id: "a", files: { tag: ["x"] }, allow: { erin: ["read"] } },
        { id: "b", files: "nope", limit: {}, deny: {} },
        { id: "c", files: { path: ["**"] } },
        { files: { path: ["**"] }, allow: {}, when: "now" },
        { id: "d", files: { not: { path: ["x"] } }, allow: { alice: ["read"] } },
        { id: "e", files: "loop", limit: {} },
      ],
      extra: true,
    });
    expect(found).toEqual([
      'rules configuration: unknown key "extra"',
      "principals.alice: needs exactly one of email or subject",
      "principals.bob: needs exactly one of email or subject",
      'principals.carol: unknown key "nick"',
      "principals.carol: needs an issuer",
      'roles.owners[1]: unknown principal "dave"',
      'roles.alice: "alice" is also a principal id',
      'selectors.loop.not: named selectors form a cycle: "loop" -> "loop"',
      'rules[0].allow.owners[1]: unknown action "print"; expected "*" or list, search, read, create, edit, move, delete',
      'rules[1].id: duplicate rule id "a"',
      "rules[1].files: an allow may use only path, name and extension, without not; found tag",
      'rules[1].allow.erin: unknown principal or role "erin"',
      "rules[2]: needs exactly one of allow, limit or deny",
      'rules[2].files: unknown selector "nope"',
      "rules[2].deny: must name at least one principal or role; an empty deny does nothing",
      "rules[3]: needs exactly one of allow, limit or deny",
      'rules[4]: unknown key "when"',
      "rules[4].id: must be a non-empty string",
      "rules[4].allow: must name at least one principal or role; an empty allow does nothing",
      "rules[5].files: an allow may use only path, name and extension, without not; found not",
    ]);
  });

  it.each([
    [{ ...base, rules: [{ id: "x", files: "s", allow: { alice: ["read"] } }], selectors: { s: { any: [{ property: { a: 1 } }] } } }, "property"],
    [{ ...base, rules: [{ id: "x", files: { gitCrypt: false }, allow: { alice: ["read"] } }] }, "gitCrypt"],
    [{ ...base, rules: [{ id: "x", files: { all: [{ path: ["a/"] }, { tag: ["t"] }] }, allow: { alice: ["read"] } }] }, "tag"],
  ])("PRD-001.R62: an allow using a content selector, inline or through a name, is refused (%#)", (input, kind) => {
    expect(problems(input)).toEqual([
      `rules[0].files: an allow may use only path, name and extension, without not; found ${kind}`,
    ]);
  });

  it.each([
    [null, "rules configuration: must be a mapping"],
    [{ rules: [] }, "principals: must be a mapping of ids to principals"],
    [{ principals: {} }, "rules: must be a list of rules"],
    [{ principals: {}, roles: [], rules: [] }, "roles: must be a mapping of ids to lists of principals"],
    [{ principals: {}, selectors: [], rules: [] }, "selectors: must be a mapping of names to selectors"],
    [{ principals: { a: "x" }, rules: [] }, "principals.a: must be a mapping with issuer and one of email or subject"],
    [{ principals: { a: { issuer: 1, subject: "s" } }, rules: [] }, "principals.a.issuer: must be a non-empty string"],
    [{ principals: {}, roles: { r: "a" }, rules: [] }, "roles.r: must be a list of principal ids"],
    [{ principals: {}, rules: ["x"] }, "rules[0]: must be a mapping with id, files, and one of allow, limit or deny"],
    [{ principals: {}, rules: [{ id: "x", allow: {} }] }, "rules[0]: needs files"],
    [{ principals: {}, rules: [{ id: "x", files: { path: ["a"] }, deny: [] }] }, "rules[0].deny: must be a mapping"],
    [{ ...base, rules: [{ id: "x", files: { path: ["a"] }, deny: { alice: "read" } }] }, "rules[0].deny.alice: must be a list of actions"],
    [{ principals: { "odd key": { issuer: ISSUER, subject: "s" }, k: { issuer: "", subject: "s" } }, rules: [] }, 'principals.k.issuer: must be a non-empty string'],
  ])("PRD-001.R9: refuses %j", (input, problem) => {
    expect(problems(input).some((each) => each.startsWith(problem))).toBe(true);
  });

  it("PRD-001.R9: an odd id is quoted in a problem, so it cannot forge a line", () => {
    expect(problems({ principals: {}, roles: { "a\nb": ["x"] }, rules: [] })).toEqual([
      'roles["a\\nb"][0]: unknown principal "x"',
    ]);
  });
});

describe("ADR-003: load results", () => {
  it("PRD-001.R62: reports a gitCrypt selector in any rule, through named selectors too", () => {
    const plain = loadRules({ ...base, rules: [{ id: "x", files: { path: ["**"] }, allow: { alice: ["read"] } }] });
    const named = loadRules({
      ...base,
      selectors: { crypt: { any: [{ gitCrypt: true }] }, unused: { gitCrypt: true } },
      rules: [{ id: "x", files: { not: "crypt" }, limit: {} }],
    });
    const unusedOnly = loadRules({
      ...base,
      selectors: { unused: { gitCrypt: true } },
      rules: [{ id: "x", files: { path: ["**"] }, limit: {} }],
    });
    expect(plain.ok && plain.usesGitCrypt).toBe(false);
    expect(named.ok && named.usesGitCrypt).toBe(true);
    expect(unusedOnly.ok && unusedOnly.usesGitCrypt).toBe(false);
  });

  it("PRD-001.R61: a valid configuration loads without warnings", () => {
    const result = loadRules({ ...base, rules: [{ id: "x", files: { path: ["**"] }, limit: { people: ["read"], bot: ["list"] } }] });
    expect(result.ok && result.warnings).toEqual([]);
  });
});

describe("ADR-003 review fixes: rules", () => {
  it("ADR-003 review F7 (PRD-001.R12): a limit or deny names an email in any case; an allow names it exactly", () => {
    const rules = load(
      [
        { id: "all", files: { path: ["**"] }, allow: { "bob-sub": ["*"], alice: ["read"] } },
        { id: "no-move", files: { path: ["**"] }, deny: { "bob-mail": ["move"] } },
        { id: "ro", files: { path: ["/ro/"] }, limit: { "bob-mail": ["list"], "bob-sub": ["*"] } },
      ],
      {
        principals: {
          alice: { issuer: ISSUER, email: "alice@example.com" },
          "bob-sub": { issuer: ISSUER, subject: "bob" },
          "bob-mail": { issuer: ISSUER, email: "bob@example.com" },
        },
        roles: {},
      },
    );
    const bob = { issuer: ISSUER, subject: "bob", email: "Bob@Example.COM" };
    expect(rules.decide(bob, "move", facts("a.md"))).toEqual({ allowed: false, rules: ["no-move"], reason: "deny" });
    expect(rules.decide(bob, "read", facts("ro/a.md"))).toEqual({ allowed: false, rules: ["ro"], reason: "limit" });
    expect(rules.decide(bob, "read", facts("a.md")).allowed).toBe(true);
    const shouting = { issuer: ISSUER, subject: "other", email: "ALICE@example.com" };
    expect(rules.known(shouting)).toBe(false);
    expect(rules.decide(shouting, "read", facts("a.md"))).toEqual({ allowed: false, rules: [], reason: "no-allow" });
    expect(rules.decide({ issuer: ISSUER, subject: "BOB" }, "read", facts("a.md")).allowed).toBe(false);
  });

  it.each([
    ["allow", {}, "rules[0].allow: must name at least one principal or role; an empty allow does nothing"],
    ["deny", {}, "rules[0].deny: must name at least one principal or role; an empty deny does nothing"],
    ["allow", { alice: [] }, "rules[0].allow.alice: must list at least one action; an empty list grants nothing"],
    ["deny", { alice: [] }, "rules[0].deny.alice: must list at least one action; an empty list removes nothing"],
  ])("ADR-003 review F14 (PRD-001.R9): refuses an %s that does nothing: %j", (effect, entries, problem) => {
    expect(problems({ ...base, rules: [{ id: "x", files: { path: ["**"] }, [effect]: entries }] })).toEqual([problem]);
  });

  it("ADR-003 review F14 (PRD-001.R61): an empty limit or limit entry keeps its meaning: keep nothing", () => {
    const rules = load([
      { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
      { id: "hidden", files: { path: ["/archive/"] }, limit: {} },
      { id: "none", files: { path: ["/vault/"] }, limit: { alice: [] } },
    ]);
    expect(rules.decide(alice, "list", facts("archive/a.md")).allowed).toBe(false);
    expect(rules.decide(alice, "list", facts("vault/a.md")).allowed).toBe(false);
    expect(rules.decide(alice, "list", facts("a.md")).allowed).toBe(true);
  });
});

describe("TASK-027: restrictions as the kernel and the rule text read them", () => {
  it("TASK-027 AC-1 (PRD-001.R62): the reviewer's casefold spellings of a limited folder are denied", () => {
    const rules = load([
      { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
      { id: "L", files: { path: ["/passwords/"] }, limit: {} },
    ]);
    for (const spelling of ["passwords", "PassWords", "paßwords", "paẞwords", "pass\u00ADwords", "pass\u200Bwords", "pass\u200Dwords", "pass\uFE0Ewords", "pass\uFEFFwords"]) {
      expect(rules.decide(alice, "read", facts(`${spelling}/x.md`)), spelling).toEqual({ allowed: false, rules: ["L"], reason: "limit" });
    }
  });

  it("TASK-027 AC-1 (PRD-001.R62): U+0345, an ignorable, then an accent spells the limited name the kernel opens", () => {
    const rules = load([
      { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
      { id: "L", files: { path: ["/υγεία/"] }, limit: {} },
      { id: "N", files: { name: ["αῖδης.md"] }, limit: {} },
    ]);
    for (const ignorable of ["\u034F", "\u00AD", "\u200D"]) {
      const spelling = `υγε\u0345${ignorable}\u0301α/x.md`;
      expect(rules.decide(alice, "read", facts(spelling)), spelling).toEqual({ allowed: false, rules: ["L"], reason: "limit" });
    }
    expect(rules.decide(alice, "read", facts("ᾳ\u034F\u0342δης.md"))).toEqual({ allowed: false, rules: ["N"], reason: "limit" });
  });

  it("TASK-027 AC-2 (PRD-001.R61): a limit keeps nothing for a caller only a folded email match names", () => {
    const rules = loadRules({
      principals: {
        a: { issuer: "https://t.example.com", email: "strasse@example.com" },
        b: { issuer: "https://t.example.com", email: "straße@example.com" },
      },
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { a: ["*"] } },
        { id: "priv", files: { path: ["/private/"] }, limit: { b: ["list", "read"] } },
      ],
    });
    if (!rules.ok) throw new Error(rules.problems.join("\n"));
    const caller = { issuer: "https://t.example.com", subject: "s", email: "strasse@example.com" };
    for (const action of ["list", "read"] as const) {
      expect(rules.rules.decide(caller, action, facts("private/x.md"))).toEqual({ allowed: false, rules: ["priv"], reason: "limit" });
    }
    expect(rules.rules.decide(caller, "read", facts("public/x.md")).allowed).toBe(true);
  });

  it("TASK-027 AC-2 (PRD-001.R61): once an entry names the caller exactly, entries naming it by folded email still narrow", () => {
    const doc = (limit: Record<string, string[]>) => ({
      principals: {
        a: { issuer: ISSUER, email: "alice@example.com" },
        b: { issuer: ISSUER, email: "ALICE@example.com" },
      },
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { a: ["*"] } },
        { id: "priv", files: { path: ["/private/"] }, limit },
      ],
    });
    const decide = (limit: Record<string, string[]>, action: "list" | "read") => {
      const loaded = loadRules(doc(limit));
      if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
      return loaded.rules.decide(alice, action, facts("private/x.md")).allowed;
    };
    expect(decide({ a: ["list", "read"], b: ["list"] }, "list")).toBe(true);
    expect(decide({ a: ["list", "read"], b: ["list"] }, "read")).toBe(false);
    // A deny still names the caller by folded email.
    const denied = loadRules({ ...doc({}), rules: [doc({}).rules[0], { id: "d", files: { path: ["**"] }, deny: { b: ["read"] } }] });
    if (!denied.ok) throw new Error(denied.problems.join("\n"));
    expect(denied.rules.decide(alice, "read", facts("x.md"))).toEqual({ allowed: false, rules: ["d"], reason: "deny" });
  });

  it('TASK-044 AC-1 (PRD-001.R62): a path glob with more than three "**" is refused in every rule, through names and invisible characters too', () => {
    const four = "**/a*/**/b*/**/c*/**";
    const refused = (files: unknown, effect: "limit" | "deny"): readonly string[] => {
      const loaded = loadRules({ principals: { a: { issuer: "https://example.com", subject: "a" } }, rules: [{ id: "r", files, [effect]: { a: ["read"] } }] });
      return loaded.ok ? [] : loaded.problems;
    };
    for (const files of [{ path: [four] }, { not: { path: [four] } }, { path: ["ok/", "**/a/**/b/**/c/*\u200B*/d"] }, { path: ["***/a/***/b/***/c/***/d"] }]) {
      for (const effect of ["limit", "deny"] as const) {
        expect(refused(files, effect).join("\n")).toContain('must not have more than 3 "**"');
      }
    }
    const allow = (files: unknown, selectors: unknown = {}) =>
      loadRules({ principals: { a: { issuer: "https://example.com", subject: "a" } }, selectors, rules: [{ id: "r", files, allow: { a: ["list"] } }] });
    const problem = { ok: false, problems: [expect.stringContaining('must not have more than 3 "**"')] };
    expect(allow({ path: [four] })).toEqual(problem);
    expect(allow("deep", { deep: { path: [four] } })).toEqual(problem);
    // Three load, and a "**" beside other characters stays inside one segment.
    expect(allow({ path: ["**/a*/**/b*/**", "x**y**z**w**v"] }).ok).toBe(true);
  });

  it('TASK-027 AC-3 (PRD-001.R62): a limit or deny using "?" in a path or name glob is refused, through names and not too', () => {
    const refused = (files: unknown, effect: "limit" | "deny", selectors: Record<string, unknown> = {}) =>
      problems({ ...base, selectors, rules: [{ id: "r", files, [effect]: { alice: ["list"] } }] });
    for (const effect of ["limit", "deny"] as const) {
      expect(refused({ name: ["draft-?.md"] }, effect).join("\n")).toContain(`rules[0].files: a ${effect} must not use "?"`);
      expect(refused({ path: ["a/?/"] }, effect).join("\n")).toContain('use "*"');
      expect(refused({ not: { all: [{ name: ["x?.md"] }, { tag: ["t"] }] } }, effect).join("\n")).toContain('must not use "?"');
      expect(refused("drafts", effect, { drafts: { any: [{ path: ["drafts/"] }, { name: ["d?.md"] }] } }).join("\n")).toContain(
        'must not use "?"',
      );
    }
    // An allow may keep "?": missing an emoji there only grants less. An escaped "\?" is a literal question mark.
    expect(() => load([{ id: "a", files: { name: ["draft-?.md"] }, allow: { alice: ["read"] } }])).not.toThrow();
    const literal = load([
      { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
      { id: "q", files: { name: ["why\\?.md"] }, limit: {} },
    ]);
    expect(literal.decide(alice, "read", facts("why?.md")).allowed).toBe(false);
    expect(literal.decide(alice, "read", facts("whyx.md")).allowed).toBe(true);
  });
});
