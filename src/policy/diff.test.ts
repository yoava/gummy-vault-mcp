import { describe, expect, it } from "vitest";

import type { RulesDocument } from "../contracts.js";
import { canonicalJson, diffRules, normalizeRules, type WideningKind } from "./diff.js";
import { loadRules } from "./rules.js";
import { ISSUER } from "./testing.js";

interface Doc {
  principals: Record<string, Record<string, string>>;
  roles: Record<string, string[]>;
  selectors: Record<string, unknown>;
  rules: Record<string, unknown>[];
}

/** The seed every widening case edits. */
function base(): Doc {
  return {
    principals: {
      owner: { issuer: ISSUER, email: "owner@example.com" },
      bot: { issuer: ISSUER, subject: "bot-1" },
      bob: { issuer: ISSUER, subject: "bob-1" },
    },
    roles: { owners: ["owner"], agents: ["bot"], readers: ["bot", "bob"] },
    selectors: { sensitive: { any: [{ name: ["*sensitive*"] }, { property: { sensitive: true } }] } },
    rules: [
      { id: "owner-all", files: { path: ["**"] }, allow: { owners: ["*"] } },
      { id: "readers", files: { path: ["**"] }, allow: { readers: ["list", "search", "read"] } },
      { id: "bob-notes", files: { path: ["notes/"] }, allow: { bob: ["list", "read"] } },
      { id: "sensitive-ro", files: "sensitive", limit: { owners: ["list", "search", "read"], readers: ["list"] } },
      { id: "drafts-owner", files: { path: ["drafts/"] }, limit: { owners: ["list", "read"] } },
      { id: "archive-hidden", files: { path: ["/archive/"] }, limit: {} },
      { id: "no-agent-moves", files: { path: ["**"] }, deny: { agents: ["move", "delete"], bob: ["delete"] } },
    ],
  };
}

function asDoc(doc: Doc): RulesDocument {
  const loaded = loadRules(doc);
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  return doc as unknown as RulesDocument;
}

function rule(doc: Doc, id: string): Record<string, unknown> {
  const found = doc.rules.find((r) => r.id === id);
  if (found === undefined) throw new Error(id);
  return found;
}

function widen(edit: (doc: Doc) => void, seed: (doc: Doc) => void = () => undefined): ReturnType<typeof diffRules> {
  const before = base();
  seed(before);
  const after = structuredClone(before);
  edit(after);
  return diffRules(asDoc(before), asDoc(after));
}

function kinds(edit: (doc: Doc) => void, seed?: (doc: Doc) => void): readonly WideningKind[] {
  return widen(edit, seed).widenings.map((w) => w.kind);
}

describe("PRD-001.R64: diff reports every widening kind of ADR-003 (AC-10)", () => {
  const cases: readonly (readonly [WideningKind, string, (doc: Doc) => void, ((doc: Doc) => void)?])[] = [
    ["principal-changed", "a principal's email changed", (d) => {
      d.principals.owner = { issuer: ISSUER, email: "other@example.com" };
    }],
    ["principal-changed", "a principal's issuer changed", (d) => {
      d.principals.bob = { issuer: "https://other.example.com", subject: "bob-1" };
    }],
    ["principal-changed", "a principal switched from subject to email", (d) => {
      d.principals.bot = { issuer: ISSUER, email: "bot@example.com" };
    }],
    ["role-member-added", "a member added to a role a limit names", (d) => {
      d.roles.owners?.push("bob");
    }],
    ["role-member-removed", "a member removed from a role a deny names", (d) => {
      d.roles.agents = [];
    }],
    ["allow-added", "a new allow", (d) => {
      d.rules.push({ id: "bob-edit", files: { path: ["notes/"] }, allow: { bob: ["edit"] } });
    }],
    ["allow-selector-changed", "an allow's selector changed", (d) => {
      rule(d, "bob-notes").files = { path: ["notes/", "journal/"] };
    }],
    ["allow-entry-added", "a principal added to an allow", (d) => {
      rule(d, "bob-notes").allow = { bob: ["list", "read"], bot: ["edit"] };
    }],
    ["allow-action-added", "an action added to an allow", (d) => {
      rule(d, "bob-notes").allow = { bob: ["list", "read", "edit"] };
    }],
    ["role-member-added", "a member added to a role an allow names", (d) => {
      d.principals.carol = { issuer: ISSUER, subject: "carol-1" };
      d.roles.readers?.push("carol");
    }],
    ["limit-removed", "a limit removed", (d) => {
      d.rules = d.rules.filter((r) => r.id !== "archive-hidden");
    }],
    ["limit-removed", "a limit turned into a deny", (d) => {
      const r = rule(d, "archive-hidden");
      delete r.limit;
      r.deny = { owners: ["*"] };
    }],
    ["limit-selector-changed", "a named selector a limit uses changed", (d) => {
      d.selectors.sensitive = { any: [{ name: ["*secret*"] }, { property: { sensitive: true } }] };
    }],
    ["limit-selector-changed", "a limit's inline selector narrowed", (d) => {
      rule(d, "drafts-owner").files = { path: ["drafts/private/"] };
    }],
    ["limit-entry-added", "an entry added to a limit", (d) => {
      rule(d, "archive-hidden").limit = { owners: ["list"] };
    }],
    ["limit-action-added", "an action added to a limit entry", (d) => {
      rule(d, "sensitive-ro").limit = { owners: ["list", "search", "read"], readers: ["list", "read"] };
    }],
    ["limit-entry-removed", "an entry removed from a limit that intersected another", (d) => {
      rule(d, "sensitive-ro").limit = { owners: ["list", "search", "read"], readers: ["list"] };
    }, (d) => {
      rule(d, "sensitive-ro").limit = { owners: ["list", "search", "read"], readers: ["list"], bob: [] };
    }],
    ["deny-removed", "a deny removed", (d) => {
      d.rules = d.rules.filter((r) => r.id !== "no-agent-moves");
    }],
    ["deny-selector-changed", "a deny's selector changed", (d) => {
      rule(d, "no-agent-moves").files = { path: ["notes/"] };
    }],
    ["deny-entry-removed", "a principal removed from a deny", (d) => {
      rule(d, "no-agent-moves").deny = { agents: ["move", "delete"] };
    }],
    ["deny-entry-removed", "a role removed from a deny", (d) => {
      rule(d, "no-agent-moves").deny = { bob: ["delete"] };
    }],
    ["deny-action-removed", "an action removed from a deny", (d) => {
      rule(d, "no-agent-moves").deny = { agents: ["move"], bob: ["delete"] };
    }],
  ];

  for (const [kind, title, edit, seed] of cases) {
    it(`PRD-001.R64: ${kind} — ${title}`, () => {
      expect(kinds(edit, seed)).toContain(kind);
    });
  }

  it("PRD-001.R64: names the rule, the caller and the actions gained", () => {
    const { widenings } = widen((d) => {
      rule(d, "bob-notes").allow = { bob: ["list", "read", "edit", "*"] };
    });
    expect(widenings.map((w) => w.text)).toEqual([
      'allow-action-added: allow "bob-notes" grants search, create, edit, move, delete for bob',
    ]);
  });

  it("PRD-001.R64: a member added to a role a limit names reports the limit (bob was named by no entry)", () => {
    const texts = widen((d) => {
      d.roles.owners?.push("bob");
    }).widenings.map((w) => w.text);
    expect(texts).toContain('role-member-added: limit "drafts-owner" now keeps list, read for bob');
  });

  it("PRD-001.R64: a subject and an email principal of one caller lose an intersecting limit entry", () => {
    const seed = (d: Doc): void => {
      d.principals.sub = { issuer: ISSUER, subject: "owner-1" };
      d.rules.push({ id: "sub-list", files: { path: ["**"] }, allow: { sub: ["list"] } });
      d.rules.push({ id: "pair", files: { path: ["pair/"] }, limit: { owner: ["list", "read"], sub: ["list"] } });
    };
    const texts = widen((d) => {
      rule(d, "pair").limit = { owner: ["list", "read"] };
    }, seed).widenings.map((w) => w.text);
    expect(texts).toEqual([
      'limit-entry-removed: limit "pair" now keeps read for owner+sub as one caller with subject "owner-1" and email "owner@example.com"',
    ]);
  });

  it("PRD-001.R64: removing a subject principal widens a caller whose email principal it restricted", () => {
    const texts = widen((d) => {
      d.roles.readers = ["bot"];
    }).widenings.map((w) => w.text);
    expect(texts).toEqual([
      'role-member-removed: limit "sensitive-ro" now keeps search, read for bob+owner as one caller with subject "bob-1" and email "owner@example.com"',
    ]);
  });

  it("PRD-001.R64: a new principal reaches files only through allows, which report", () => {
    expect(
      kinds((d) => {
        d.principals.eve = { issuer: ISSUER, subject: "eve-1" };
        rule(d, "owner-all").allow = { owners: ["*"], eve: ["list"] };
      }),
    ).toEqual(["allow-entry-added"]);
  });
});

describe("PRD-001.R64: narrowings and reorderings report nothing (AC-10)", () => {
  /** Only subject principals, so no caller pairs a subject with an email (pairs are tested above). */
  const subjectsOnly = (d: Doc): void => {
    d.principals.owner = { issuer: ISSUER, subject: "owner-1" };
  };
  const narrowings: readonly (readonly [string, (doc: Doc) => void, ((doc: Doc) => void)?])[] = [
    ["an allow removed", (d) => {
      d.rules = d.rules.filter((r) => r.id !== "bob-notes");
    }],
    ["an action removed from an allow", (d) => {
      rule(d, "bob-notes").allow = { bob: ["list"] };
    }],
    ["a limit added", (d) => {
      d.rules.push({ id: "new-limit", files: { tag: ["private"] }, limit: { owners: ["list"] } });
    }],
    ["a deny added", (d) => {
      d.rules.push({ id: "new-deny", files: { path: ["**"] }, deny: { bob: ["read"] } });
    }],
    ["an action added to a deny", (d) => {
      rule(d, "no-agent-moves").deny = { agents: ["move", "delete", "edit"], bob: ["delete"] };
    }],
    ["an action removed from a limit entry", (d) => {
      rule(d, "sensitive-ro").limit = { owners: ["list", "read"], readers: ["list"] };
    }],
    ["an entry added to a limit for an already named caller", (d) => {
      rule(d, "sensitive-ro").limit = { owners: ["list", "search", "read"], readers: ["list"], bob: ["list", "read"] };
    }],
    ["the only entry naming a caller removed from a limit", (d) => {
      rule(d, "drafts-owner").limit = {};
    }],
    ["a member added to a role a deny names", (d) => {
      d.roles.agents?.push("bob");
    }],
    ["a member removed from a role an allow names", (d) => {
      d.roles.readers = ["bot"];
    }, subjectsOnly],
    ["a principal and its rules removed", (d) => {
      delete d.principals.bob;
      d.roles.readers = ["bot"];
      d.rules = d.rules.filter((r) => r.id !== "bob-notes");
      rule(d, "no-agent-moves").deny = { agents: ["move", "delete"] };
    }, subjectsOnly],
    ["a named selector replaced by the same inline selector", (d) => {
      rule(d, "sensitive-ro").files = { any: [{ property: { sensitive: true } }, { name: ["*sensitive*"] }] };
    }],
  ];
  for (const [title, edit, seed] of narrowings) {
    it(`PRD-001.R64: ${title}`, () => {
      expect(widen(edit, seed).widenings).toEqual([]);
    });
  }

  it("PRD-001.R64: reordering rules, roles, principals, actions and selector lists changes nothing, hash included", () => {
    const before = base();
    const after: Doc = {
      principals: Object.fromEntries(Object.entries(before.principals).reverse()),
      roles: Object.fromEntries(Object.entries(before.roles).reverse().map(([id, list]) => [id, [...list].reverse()])),
      selectors: { sensitive: { any: [{ property: { sensitive: true } }, { all: [{ name: ["*sensitive*"] }] }] } },
      rules: [...before.rules].reverse().map((r) => structuredClone(r)),
    };
    rule(after, "owner-all").allow = { owners: ["delete", "move", "edit", "create", "read", "search", "list"] };
    rule(after, "readers").allow = { readers: ["read", "list", "search", "read"] };
    const plain = diffRules(asDoc(before), asDoc(before));
    const reordered = diffRules(asDoc(before), asDoc(after));
    expect(reordered.widenings).toEqual([]);
    expect(reordered.hash).toBe(plain.hash);
  });

  it("PRD-001.R64: extensions, tags and paths compare after normalization", () => {
    const seed = (d: Doc): void => {
      d.rules.push({ id: "x", files: { any: [{ extension: [".PDF", "md"] }, { tag: ["#Private"] }, { path: ["Café/"] }] }, limit: { owners: ["list"] } });
    };
    expect(
      widen((d) => {
        rule(d, "x").files = { any: [{ path: ["Café/"] }, { tag: ["private"] }, { extension: ["md", "pdf"] }] };
      }, seed).widenings,
    ).toEqual([]);
  });
});

describe("PRD-001.R64: the ack hash", () => {
  it("PRD-001.R64: is sha256 hex, stable, and changes with the widenings or the new document", () => {
    const a = widen((d) => {
      d.rules = d.rules.filter((r) => r.id !== "archive-hidden");
    });
    const again = widen((d) => {
      d.rules = d.rules.filter((r) => r.id !== "archive-hidden");
    });
    const other = widen((d) => {
      d.rules = d.rules.filter((r) => r.id !== "drafts-owner");
    });
    const sameWideningOtherDoc = widen((d) => {
      d.rules = d.rules.filter((r) => r.id !== "archive-hidden");
      d.rules.push({ id: "extra", files: { path: ["**"] }, deny: { bob: ["edit"] } });
    });
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(again.hash).toBe(a.hash);
    expect(other.hash).not.toBe(a.hash);
    expect(sameWideningOtherDoc.widenings).toEqual(a.widenings);
    expect(sameWideningOtherDoc.hash).not.toBe(a.hash);
  });

  it("PRD-001.R64: the normalized document loads and is order-independent", () => {
    const doc = asDoc(base());
    const normal = normalizeRules(doc);
    expect(loadRules(normal).ok).toBe(true);
    const reversed = { ...doc, rules: [...doc.rules].reverse() };
    expect(canonicalJson(normalizeRules(reversed))).toBe(canonicalJson(normal));
    expect(normalizeRules(normal)).toEqual(normal);
  });

  it("canonicalJson sorts keys at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 3 } })).toBe('{"a":{"c":3,"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});
