/**
 * TASK-003 acceptance suite, rules side: AC-1 to AC-6, AC-15 (the limit
 * warning) and AC-16 (rule side). Facts are literals here; computing them
 * is `src/policy/facts`, and the views apply the built-in restrictions.
 */
import { describe, expect, it } from "vitest";

import type { AccessDecision, AccessRules, FileFacts, Identity, ToolName } from "../contracts.js";
import { ACTIONS, loadRules, type RulesLoad } from "./rules.js";
import { byEmail, bySubject, facts, ISSUER, props } from "./testing.js";

function load(config: unknown): AccessRules {
  const result = loadRules(config);
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.rules;
}

function refused(config: unknown): readonly string[] {
  const result = loadRules(config);
  if (result.ok) throw new Error("expected the configuration to be refused");
  return result.problems;
}

/** The ADR-003 example configuration, plus the `agents` role its deny names and an allow for it. */
const OWNER_FIXTURE = {
  principals: {
    "owner-login": { issuer: ISSUER, email: "alice@example.com" },
    assistant: { issuer: ISSUER, subject: "assistant-1" },
  },
  roles: { owner: ["owner-login"], agents: ["assistant"] },
  selectors: {
    sensitive: { any: [{ name: ["*sensitive*"] }, { property: { sensitive: true } }] },
  },
  rules: [
    { id: "owner-all", files: { path: ["**"] }, allow: { owner: ["*"] } },
    { id: "sensitive-ro", files: "sensitive", limit: { owner: ["list", "search", "read"] } },
    { id: "archive-hidden", files: { path: ["/archive/"] }, limit: {} },
    { id: "crypt-names", files: { gitCrypt: true }, limit: { owner: ["list"] } },
    { id: "no-agent-moves", files: { path: ["**"] }, deny: { agents: ["move", "delete"] } },
    {
      id: "agents-notes",
      files: { path: ["/notes/"] },
      allow: { agents: ["list", "search", "read", "create", "edit", "move", "delete"] },
    },
  ],
};

const owner = byEmail("alice@example.com");
const assistant = bySubject("assistant-1");
const stranger = bySubject("stranger");
const elsewhere: Identity = { issuer: "https://other.example.com", subject: "x", email: "alice@example.com" };

type Cell = [string, Identity, ToolName, FileFacts, boolean, string[]];

const AC1_TABLE: Cell[] = [
  ["owner reads a plain note", owner, "read", facts("notes/a.md"), true, ["owner-all"]],
  ["owner moves a plain note", owner, "move", facts("notes/a.md"), true, ["owner-all"]],
  ["owner reads a note named sensitive", owner, "read", facts("notes/my-sensitive.md"), true, ["owner-all"]],
  ["owner edits a note named sensitive", owner, "edit", facts("notes/my-sensitive.md"), false, ["sensitive-ro"]],
  ["owner edits a note named Sensitive", owner, "edit", facts("notes/My-Sensitive.md"), false, ["sensitive-ro"]],
  ["owner edits sensitive: true", owner, "edit", facts("notes/b.md", { properties: props({ sensitive: true }) }), false, ["sensitive-ro"]],
  ["owner edits sensitive: false", owner, "edit", facts("notes/b.md", { properties: props({ sensitive: false }) }), true, ["owner-all"]],
  ['owner edits sensitive: "true"', owner, "edit", facts("notes/b.md", { properties: props({ sensitive: "true" }) }), false, ["sensitive-ro"]],
  ["owner edits unparseable frontmatter", owner, "edit", facts("notes/b.md", { properties: "unknown" }), false, ["sensitive-ro"]],
  ["owner searches unparseable frontmatter", owner, "search", facts("notes/b.md", { properties: "unknown" }), true, ["owner-all"]],
  ["owner lists the archive folder", owner, "list", facts("archive/"), false, ["archive-hidden"]],
  ["owner lists in the archive", owner, "list", facts("archive/x.md"), false, ["archive-hidden"]],
  ["owner lists in Archive", owner, "list", facts("Archive/x.md"), false, ["archive-hidden"]],
  ["owner lists a nested archive folder", owner, "list", facts("notes/archive/x.md"), true, ["owner-all"]],
  ["owner lists a covered file", owner, "list", facts("vault.md", { gitCryptCovered: true }), true, ["owner-all"]],
  ["owner reads a covered file", owner, "read", facts("vault.md", { gitCryptCovered: true }), false, ["crypt-names"]],
  ["owner reads ciphertext", owner, "read", facts("vault.md", { encrypted: true }), false, ["crypt-names"]],
  ["owner reads with a failed probe", owner, "read", facts("x.md", { gitCryptCovered: undefined }), false, ["crypt-names"]],
  [
    "owner edits a covered sensitive note",
    owner,
    "edit",
    facts("notes/sensitive.md", { gitCryptCovered: true }),
    false,
    ["crypt-names", "sensitive-ro"],
  ],
  ["owner lists a covered sensitive archived note", owner, "list", facts("archive/sensitive.md", { gitCryptCovered: true }), false, ["archive-hidden"]],
  ["assistant reads a note", assistant, "read", facts("notes/a.md"), true, ["agents-notes"]],
  ["assistant edits a note", assistant, "edit", facts("notes/a.md"), true, ["agents-notes"]],
  ["assistant moves a note", assistant, "move", facts("notes/a.md"), false, ["no-agent-moves"]],
  ["assistant deletes a note", assistant, "delete", facts("notes/a.md"), false, ["no-agent-moves"]],
  ["assistant reads outside notes", assistant, "read", facts("journal/a.md"), false, []],
  ["assistant reads Notes, a case variant", assistant, "read", facts("Notes/a.md"), false, []],
  ["assistant lists a sensitive note", assistant, "list", facts("notes/sensitive.md"), false, ["sensitive-ro"]],
  ["assistant lists a covered note", assistant, "list", facts("notes/k.md", { gitCryptCovered: true }), false, ["crypt-names"]],
  ["stranger reads a note", stranger, "read", facts("notes/a.md"), false, []],
  ["owner's email from another issuer", elsewhere, "read", facts("notes/a.md"), false, []],
];

describe("ADR-003 AC-1: the owner fixture decides as its table says (PRD-001.R61, G9)", () => {
  const rules = load(OWNER_FIXTURE);

  it.each(AC1_TABLE)("ADR-003 AC-1: %s", (_name, caller, action, file, allowed, ids) => {
    const decision = rules.decide(caller, action, file);
    expect({ allowed: decision.allowed, rules: decision.rules }).toEqual({ allowed, rules: ids });
  });

  it("ADR-003 AC-1: denials carry their reason", () => {
    expect(rules.decide(assistant, "move", facts("notes/a.md")).reason).toBe("deny");
    expect(rules.decide(owner, "edit", facts("notes/sensitive.md")).reason).toBe("limit");
    expect(rules.decide(stranger, "read", facts("notes/a.md")).reason).toBe("no-allow");
    expect(rules.decide(owner, "read", facts("notes/a.md")).reason).toBeUndefined();
  });

  it("ADR-003 AC-1: known names the owner and the assistant only", () => {
    expect([owner, assistant, stranger, elsewhere].map((caller) => rules.known(caller))).toEqual([true, true, false, false]);
  });

  it("PRD-001.R63: restrictions lists every matching limit and deny", () => {
    expect(rules.restrictions(facts("notes/a.md"))).toEqual(["no-agent-moves"]);
    expect(rules.restrictions(facts("archive/sensitive.md", { gitCryptCovered: undefined }))).toEqual([
      "archive-hidden",
      "crypt-names",
      "no-agent-moves",
      "sensitive-ro",
    ]);
  });

  it("PRD-001.R9: the fixture reports its gitCrypt selector and loads without warnings", () => {
    const result = loadRules(OWNER_FIXTURE);
    expect(result.ok && { warnings: result.warnings, usesGitCrypt: result.usesGitCrypt }).toEqual({
      warnings: [],
      usesGitCrypt: true,
    });
  });
});

const people = {
  principals: {
    alice: { issuer: ISSUER, email: "alice@example.com" },
    bot: { issuer: ISSUER, subject: "bot-1" },
  },
  roles: { readers: ["alice", "bot"], writers: ["alice"] },
};
const alice = byEmail("alice@example.com");
const bot = bySubject("bot-1");

function allowed(rules: AccessRules, caller: Identity, file: FileFacts): ToolName[] {
  return ACTIONS.filter((action) => rules.decide(caller, action, file).allowed);
}

describe("ADR-003 AC-2: R5, R6, R7, R46 and R56 as configurations", () => {
  it("PRD-001.R5: a name rule matches after NFC, case folding and emoji variation selectors", () => {
    const rules = load({
      ...people,
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
        { id: "names", files: { any: [{ name: ["*café*"] }, { name: ["❤️*"] }] }, limit: { alice: ["list"] } },
      ],
    });
    for (const path of ["a/café.md", "a/CAFÉ.md", "a/Café.md", "a/❤ love.md", "a/❤️ love.md"]) {
      expect(allowed(rules, alice, facts(path.normalize("NFC")))).toEqual(["list"]);
    }
    expect(allowed(rules, alice, facts("a/coffee.md"))).toEqual(ACTIONS);
  });

  it("PRD-001.R6: git-crypt limited to nothing by attribute and by header", () => {
    const rules = load({
      ...people,
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
        { id: "crypt", files: { gitCrypt: true }, limit: {} },
      ],
    });
    expect(allowed(rules, alice, facts("k.md", { gitCryptCovered: true }))).toEqual([]);
    expect(allowed(rules, alice, facts("k.md", { encrypted: true }))).toEqual([]);
    expect(allowed(rules, alice, facts("k.md"))).toEqual(ACTIONS);
  });

  it("PRD-001.R7: properties compare typed; frontmatter and inline tags both count", () => {
    const rules = load({
      ...people,
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
        { id: "private", files: { property: { private: true } }, deny: { alice: ["read"] } },
        { id: "secret", files: { tag: ["secret"] }, deny: { alice: ["search"] } },
      ],
    });
    const read = (file: FileFacts): boolean => rules.decide(alice, "read", file).allowed;
    expect(read(facts("a.md", { properties: props({ private: true }) }))).toBe(false);
    expect(read(facts("a.md", { properties: props({ private: "true" }) }))).toBe(false);
    expect(read(facts("a.md", { properties: props({ private: 1 }) }))).toBe(false);
    expect(read(facts("a.md", { properties: props({ private: false }) }))).toBe(true);
    // facts.tags merges frontmatter `tags` with inline #tags; the rule sees one set.
    expect(rules.decide(alice, "search", facts("a.md", { tags: new Set(["secret", "inline"]) })).rules).toEqual(["secret"]);
    expect(rules.decide(alice, "search", facts("a.md", { tags: new Set(["other"]) })).allowed).toBe(true);
  });

  it("PRD-001.R46: include is an allow and exclude a limit keeping nothing over paths", () => {
    const rules = load({
      ...people,
      rules: [
        { id: "include", files: { path: ["/notes/"] }, allow: { alice: ["*"] } },
        { id: "exclude", files: { path: ["/notes/private/"] }, limit: {} },
      ],
    });
    expect(allowed(rules, alice, facts("notes/a.md"))).toEqual(ACTIONS);
    expect(allowed(rules, alice, facts("notes/private/a.md"))).toEqual([]);
    expect(allowed(rules, alice, facts("notes/Private/a.md"))).toEqual([]);
    expect(allowed(rules, alice, facts("journal/a.md"))).toEqual([]);
    expect(allowed(rules, alice, facts("Notes/a.md"))).toEqual([]);
  });

  it("PRD-001.R56: content hidden but listed: a limit keeping list and search, not read", () => {
    const rules = load({
      ...people,
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { readers: ["list", "search", "read"] } },
        { id: "hidden", files: { tag: ["hidden"] }, limit: { readers: ["list", "search"] } },
      ],
    });
    const file = facts("a.md", { tags: new Set(["hidden"]) });
    expect(allowed(rules, alice, file)).toEqual(["list", "search"]);
    expect(rules.decide(alice, "read", file)).toEqual({ allowed: false, rules: ["hidden"], reason: "limit" });
  });
});

/** Mulberry32: a small seeded generator, so a failure reproduces. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("ADR-003 AC-3: rule order never changes a decision (PRD-001.R61)", () => {
  const ALLOW_SELECTORS = [
    { path: ["**"] },
    { path: ["/notes/"] },
    { path: ["Notes/"] },
    { name: ["*secret*"] },
    { extension: ["md"] },
    { any: [{ path: ["/archive/"] }, { name: ["a*"] }] },
  ];
  const RESTRICT_SELECTORS = [
    ...ALLOW_SELECTORS,
    { property: { secret: true } },
    { tag: ["private"] },
    { gitCrypt: true },
    { not: { path: ["/notes/"] } },
    { all: [{ path: ["/archive/"] }, { not: { tag: ["keep"] } }] },
  ];
  const REFS = ["alice", "bot", "readers", "writers"];
  const ACTION_CHOICES = [...ACTIONS, "*"];
  const FILES = [
    facts("notes/a.md"),
    facts("Notes/secret.md", { tags: new Set(["private"]) }),
    facts("archive/b.md", { properties: "unknown" }),
    facts("archive/"),
    facts("notes/c.pdf", { gitCryptCovered: undefined }),
    facts("x/secret.md", { properties: props({ secret: true }), tags: "unknown" }),
    facts("archive/keep.md", { tags: new Set(["keep"]), encrypted: true }),
  ];
  const CALLERS = [alice, bot, bySubject("stranger")];

  it("ADR-003 AC-3: shuffling random rule sets keeps every decision and restriction list", () => {
    const next = random(0x5eed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const shuffle = <T>(items: readonly T[]): T[] => {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
      }
      return copy;
    };
    const outcomes = new Set<string>();
    for (let round = 0; round < 200; round++) {
      const rules = Array.from({ length: 1 + Math.floor(next() * 8) }, (_, index) => {
        const effect = pick(["allow", "allow", "limit", "deny"]);
        // An allow or deny that grants or removes nothing is refused at load (ADR-003 review F14).
        const entries = Object.fromEntries(
          REFS.filter(() => next() < 0.5)
            .map((ref) => [ref, ACTION_CHOICES.filter(() => next() < 0.3)] as const)
            .filter(([, actions]) => effect === "limit" || actions.length > 0),
        );
        if (effect !== "limit" && Object.keys(entries).length === 0) entries[pick(REFS)] = [pick(ACTION_CHOICES)];
        const files = pick(effect === "allow" ? ALLOW_SELECTORS : RESTRICT_SELECTORS);
        return { id: `r${String(index)}`, files, [effect]: entries };
      });
      const original = load({ ...people, rules });
      const shuffled = load({ ...people, rules: shuffle(rules) });
      for (const file of FILES) {
        expect(shuffled.restrictions(file)).toEqual(original.restrictions(file));
        for (const caller of CALLERS) {
          expect(shuffled.known(caller)).toBe(original.known(caller));
          for (const action of ACTIONS) {
            const decision: AccessDecision = original.decide(caller, action, file);
            expect(shuffled.decide(caller, action, file)).toEqual(decision);
            outcomes.add(decision.allowed ? "allowed" : (decision.reason ?? ""));
          }
        }
      }
    }
    expect([...outcomes].sort()).toEqual(["allowed", "deny", "limit", "no-allow"]);
  });
});

describe("ADR-003 AC-4: no allow lifts a restriction; limit entries intersect (PRD-001.R12, R61)", () => {
  const rules = load({
    ...people,
    rules: [
      { id: "all-1", files: { path: ["**"] }, allow: { alice: ["*"], bot: ["*"] } },
      { id: "all-2", files: { path: ["/notes/"] }, allow: { readers: ["*"], writers: ["*"] } },
      { id: "only-alice", files: { path: ["/notes/a/"] }, limit: { alice: ["*"] } },
      { id: "overlap", files: { path: ["/notes/b/"] }, limit: { alice: ["list", "read", "edit"], writers: ["read", "edit", "move"], readers: ["read", "edit", "list", "delete"] } },
      { id: "no-delete", files: { path: ["/notes/"] }, deny: { readers: ["delete"] } },
    ],
  });

  it("PRD-001.R12: a deny wins over every matching allow", () => {
    expect(rules.decide(alice, "delete", facts("notes/x.md"))).toEqual({ allowed: false, rules: ["no-delete"], reason: "deny" });
    expect(rules.decide(alice, "delete", facts("journal/x.md")).allowed).toBe(true);
  });

  it("PRD-001.R61: a caller named by no entry of a matching limit keeps nothing", () => {
    expect(allowed(rules, bot, facts("notes/a/x.md"))).toEqual([]);
    expect(rules.decide(bot, "list", facts("notes/a/x.md")).rules).toEqual(["only-alice"]);
    expect(allowed(rules, alice, facts("notes/a/x.md"))).toEqual(["list", "search", "read", "create", "edit", "move"]);
  });

  it("PRD-001.R61: several entries naming one caller keep their intersection", () => {
    expect(allowed(rules, alice, facts("notes/b/x.md"))).toEqual(["read", "edit"]);
    expect(allowed(rules, bot, facts("notes/b/x.md"))).toEqual(["list", "read", "edit"]);
  });
});

describe("ADR-003 AC-5: an unknown fact matches every limit and deny and no allow (PRD-001.R62, R9)", () => {
  const rules = load({
    ...people,
    rules: [
      { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
      { id: "props", files: { property: { level: 1 } }, limit: { alice: ["list"] } },
      { id: "tags", files: { tag: ["x"] }, deny: { alice: ["search"] } },
      { id: "crypt", files: { gitCrypt: true }, deny: { alice: ["read"] } },
      { id: "not-props", files: { not: { property: { level: 1 } } }, deny: { alice: ["move"] } },
    ],
  });

  it.each([
    ["unparseable frontmatter, a duplicate key or the size bound", facts("a.md", { properties: "unknown" }), ["not-props", "props"]],
    ["unknown tags", facts("a.md", { tags: "unknown" }), ["not-props", "tags"]],
    ["a failed coverage probe", facts("a.md", { gitCryptCovered: undefined }), ["crypt", "not-props"]],
  ])("PRD-001.R9: %s matches every limit and deny using it", (_name, file, ids) => {
    expect(rules.restrictions(file)).toEqual(ids);
  });

  it("PRD-001.R9: unknown frontmatter leaves only list", () => {
    expect(allowed(rules, alice, facts("a.md", { properties: "unknown" }))).toEqual(["list"]);
  });

  it("PRD-001.R9: an allow never matches an unknown path fact", () => {
    expect(rules.decide(alice, "list", facts("/"))).toEqual({ allowed: false, rules: [], reason: "no-allow" });
  });

  it("PRD-001.R9: a rule using gitCrypt is reported, so start can require the probe", () => {
    const result: RulesLoad = loadRules({ ...people, rules: [{ id: "c", files: { not: { gitCrypt: false } }, deny: { alice: ["read"] } }] });
    expect(result.ok && result.usesGitCrypt).toBe(true);
  });
});

describe("ADR-003 AC-6: load refuses, naming every problem (G8, PRD-001.R9)", () => {
  it("PRD-001.R62: a content selector or not inside an allow refuses to load", () => {
    expect(
      refused({
        ...people,
        selectors: { tagged: { tag: ["x"] } },
        rules: [
          { id: "a", files: { property: { x: 1 } }, allow: { alice: ["read"] } },
          { id: "b", files: { all: [{ path: ["**"] }, "tagged"] }, allow: { alice: ["read"] } },
          { id: "c", files: { gitCrypt: false }, allow: { alice: ["read"] } },
          { id: "d", files: { any: [{ not: { path: ["x/"] } }] }, allow: { alice: ["read"] } },
        ],
      }),
    ).toEqual([
      "rules[0].files: an allow may use only path, name and extension, without not; found property",
      "rules[1].files: an allow may use only path, name and extension, without not; found tag",
      "rules[2].files: an allow may use only path, name and extension, without not; found gitCrypt",
      "rules[3].files: an allow may use only path, name and extension, without not; found not",
    ]);
  });

  it("PRD-001.R9: unknown key, action, principal, role and selector names are all reported", () => {
    expect(
      refused({
        ...people,
        rules: [
          { id: "a", files: { path: ["**"], size: 1 }, allow: { alice: ["read", "write"], carol: ["list"] } },
          { id: "b", files: "missing", deny: { admins: ["*"] }, note: "x" },
          { id: "a", files: { path: ["**"] }, limit: {} },
        ],
      }),
    ).toEqual([
      'rules[0].files: unknown key "size"',
      'rules[0].allow.alice[1]: unknown action "write"; expected "*" or list, search, read, create, edit, move, delete',
      'rules[0].allow.carol: unknown principal or role "carol"',
      'rules[1]: unknown key "note"',
      'rules[1].files: unknown selector "missing"',
      'rules[1].deny.admins: unknown principal or role "admins"',
      'rules[2].id: duplicate rule id "a"',
    ]);
  });
});

describe("ADR-003 AC-15: load warns when one caller matches several entries of one limit", () => {
  it("PRD-001.R61: a principal named directly and through roles is warned about, per limit", () => {
    const result = loadRules({
      ...people,
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { readers: ["*"] } },
        { id: "both", files: { path: ["a/"] }, limit: { alice: ["read"], readers: ["read", "list"], writers: ["read"] } },
        { id: "single", files: { path: ["b/"] }, limit: { bot: ["read"], writers: ["list"] } },
        { id: "deny-overlap", files: { path: ["c/"] }, deny: { alice: ["read"], readers: ["list"] } },
      ],
    });
    expect(result.ok && result.warnings).toEqual([
      'limit "both": principal "alice" matches 3 entries and keeps only the actions common to all of them',
    ]);
  });
});

describe("ADR-003 AC-16: rule side", () => {
  it("PRD-001.R62: not unknown is unknown, so a negated content limit still matches", () => {
    const rules = load({
      ...people,
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
        { id: "unless-public", files: { not: { property: { public: true } } }, limit: { alice: ["list"] } },
      ],
    });
    expect(allowed(rules, alice, facts("a.md", { properties: "unknown" }))).toEqual(["list"]);
    expect(allowed(rules, alice, facts("a.md", { properties: props({ public: true }) }))).toEqual(ACTIONS);
  });

  it("PRD-001.R62: an allow must match the exact and the folded path, a limit or deny either", () => {
    const rules = load({
      ...people,
      rules: [
        { id: "notes", files: { path: ["/notes/"] }, allow: { alice: ["*"] } },
        { id: "upper", files: { path: ["/Notes/"] }, allow: { bot: ["*"] } },
        { id: "drafts", files: { path: ["/notes/drafts/"] }, deny: { alice: ["read"] } },
      ],
    });
    expect(rules.decide(alice, "read", facts("Notes/x.md")).allowed).toBe(false);
    expect(rules.decide(bot, "read", facts("notes/x.md")).allowed).toBe(false);
    expect(rules.decide(alice, "read", facts("notes/x.md")).allowed).toBe(true);
    expect(rules.restrictions(facts("notes/DRAFTS/x.md"))).toEqual(["drafts"]);
  });

  it("PRD-001.R62: nested named selectors resolve; a cycle refuses to load", () => {
    const named = {
      ...people,
      selectors: { a: { any: ["b", { tag: ["t"] }] }, b: { all: ["c"] }, c: { path: ["/x/"] } },
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
        { id: "nested", files: "a", limit: {} },
      ],
    };
    expect(load(named).restrictions(facts("x/y.md"))).toEqual(["nested"]);
    expect(refused({ ...named, selectors: { ...named.selectors, c: { not: "a" } } })).toEqual([
      'selectors.c.not: named selectors form a cycle: "a" -> "b" -> "c" -> "a"',
    ]);
  });
});
