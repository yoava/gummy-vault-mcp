import { describe, expect, it } from "vitest";

import type { RulesDocument, ToolName } from "../contracts.js";
import { type AcceptedConfig, canonicalJson, diffConfigs, diffRules, EMPTY_CONFIG, normalizeRules, type WideningKind } from "./diff.js";
import { loadRules } from "./rules.js";
import { CEILING_MS, cpuTime } from "../upload/testing.js";
import { byEmail, facts, ISSUER } from "./testing.js";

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
      d.rules.push({ id: "x", files: { any: [{ extension: [".pdf", "md"] }, { tag: ["#Private"] }, { path: ["Café/"] }] }, limit: { owners: ["list"] } });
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

describe("ADR-003 review2: diff decides callers, extensions and the hash as rules.ts does", () => {
  /** Two spellings of one email, a subject principal, and an allow naming only the lowercase spelling. */
  function variants(): Doc {
    return {
      principals: {
        a: { issuer: ISSUER, email: "alice@example.com" },
        b: { issuer: ISSUER, email: "Alice@example.com" },
        c: { issuer: ISSUER, subject: "c-1" },
      },
      roles: {},
      selectors: {},
      rules: [{ id: "all", files: { path: ["**"] }, allow: { a: ["*"] } }],
    };
  }

  function allowed(doc: Doc | RulesDocument, action: ToolName, path: string): boolean {
    const loaded = loadRules(doc);
    if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
    return loaded.rules.decide(byEmail("alice@example.com"), action, facts(path)).allowed;
  }

  function texts(before: Doc, after: Doc): readonly string[] {
    return diffRules(asDoc(before), asDoc(after)).widenings.map((w) => w.text);
  }

  it("ADR-003 review2 F1 (PRD-001.R64): a limit entry for a case variant of the caller's email gaining actions widens", () => {
    const before = variants();
    before.rules.push({ id: "secret", files: { path: ["secret/"] }, limit: { a: ["list", "read"], b: [] } });
    const after = structuredClone(before);
    rule(after, "secret").limit = { a: ["list", "read"], b: ["list", "read"] };
    expect([allowed(before, "read", "secret/x.md"), allowed(after, "read", "secret/x.md")]).toEqual([false, true]);
    expect(texts(before, after)).toEqual(['limit-action-added: limit "secret" now keeps list, read for a+b']);
  });

  it("TASK-027 AC-2 (PRD-001.R61): a limit naming only a case variant of the caller's email keeps nothing, so its actions never widen", () => {
    const before = variants();
    before.rules.push({ id: "secret", files: { path: ["secret/"] }, limit: { b: [] } });
    const after = structuredClone(before);
    rule(after, "secret").limit = { b: ["list", "read"] };
    expect([allowed(before, "read", "secret/x.md"), allowed(after, "read", "secret/x.md")]).toEqual([false, false]);
    expect(texts(before, after)).toEqual([]);
  });

  it("TASK-027 AC-2 (PRD-001.R64): diff models the reviewer's configuration as rules.ts decides it", () => {
    const before: Doc = {
      principals: {
        a: { issuer: "https://t.example.com", email: "strasse@example.com" },
        b: { issuer: "https://t.example.com", email: "straße@example.com" },
      },
      roles: {},
      selectors: {},
      rules: [
        { id: "all", files: { path: ["**"] }, allow: { a: ["*"] } },
        { id: "priv", files: { path: ["/private/"] }, limit: { b: [] } },
      ],
    };
    const after = structuredClone(before);
    rule(after, "priv").limit = { b: ["list", "read"] };
    expect(texts(before, after)).toEqual([]);
    rule(after, "priv").limit = { a: ["list"], b: ["list", "read"] };
    expect(texts(before, after)).toEqual(['limit-entry-added: limit "priv" now keeps list for a+b']);
  });

  it("ADR-003 review2 F1 (PRD-001.R64): a deny entry for a case variant of the caller's email removed widens", () => {
    const before = variants();
    before.rules.push({ id: "d", files: { path: ["secret/"] }, deny: { b: ["read"], c: ["read"] } });
    const after = structuredClone(before);
    rule(after, "d").deny = { c: ["read"] };
    expect([allowed(before, "read", "secret/x.md"), allowed(after, "read", "secret/x.md")]).toEqual([false, true]);
    expect(texts(before, after)).toEqual(['deny-entry-removed: deny "d" no longer removes read for a+b']);
  });

  it("ADR-003 review2 F2 (PRD-001.R64): an allow's extension changing case widens", () => {
    const before = variants();
    before.rules = [{ id: "md", files: { extension: ["MD"] }, allow: { a: ["read"] } }];
    const after = structuredClone(before);
    rule(after, "md").files = { extension: ["md"] };
    expect([allowed(before, "read", "notes/x.md"), allowed(after, "read", "notes/x.md")]).toEqual([false, true]);
    expect(texts(before, after)).toEqual(['allow-selector-changed: allow "md" grants read for a']);
  });

  it("ADR-003 review2 F2 (PRD-001.R64): an extension under not in a limit changing case widens", () => {
    const before = variants();
    before.rules.push({ id: "only-md", files: { not: { extension: ["MD"] } }, limit: {} });
    const after = structuredClone(before);
    rule(after, "only-md").files = { not: { extension: ["md"] } };
    expect([allowed(before, "read", "notes/x.md"), allowed(after, "read", "notes/x.md")]).toEqual([false, true]);
    expect(texts(before, after)).toEqual(['limit-selector-changed: limit "only-md" selector changed']);
  });

  it("ADR-003 review2 F2 (PRD-001.R64): normalizeRules decides as its input does for case-variant extensions", () => {
    for (const extension of ["MD", ".Md", "md", ".md"]) {
      const doc = variants();
      doc.rules = [
        { id: "ext", files: { extension: [extension] }, allow: { a: ["list", "read"] } },
        { id: "not-ext", files: { not: { extension: [extension] } }, limit: { a: ["list"] } },
      ];
      const normal = normalizeRules(asDoc(doc));
      for (const path of ["notes/x.md", "notes/x.MD", "notes/x.Md"]) {
        for (const action of ["list", "read"] as const) {
          expect([extension, path, action, allowed(normal, action, path)]).toEqual([extension, path, action, allowed(doc, action, path)]);
        }
      }
    }
  });

  it("ADR-003 review2 F6 (PRD-001.R64): the hash binds the old document, so an ack does not replay against another baseline", () => {
    const limited = (path: string): Doc => {
      const doc = variants();
      doc.rules.push({ id: "L", files: { path: [path] }, limit: {} });
      return doc;
    };
    const target = variants();
    const narrowRemoval = diffRules(asDoc(limited("drafts/")), asDoc(target));
    const wideRemoval = diffRules(asDoc(limited("**")), asDoc(target));
    expect(narrowRemoval.widenings).toEqual(wideRemoval.widenings);
    expect(narrowRemoval.hash).not.toBe(wideRemoval.hash);
  });
});

describe("PRD-001.R64 review: upload set in the diff", () => {
  const base: AcceptedConfig = { ...EMPTY_CONFIG, types: { png: "image/png", pdf: "application/pdf" }, uploads: ["png"] };

  it("PRD-001.R64 review: each extension newly uploadable is an upload-type-added widening, and the hash binds the set", () => {
    const wider = diffConfigs(base, { ...base, uploads: ["pdf", "png"] });
    expect(wider.widenings.map((w) => w.text)).toEqual(['upload-type-added: type "pdf" uploadable from bytes']);
    const narrower = diffConfigs(base, { ...base, uploads: [] });
    expect(narrower.widenings).toEqual([]);
    expect(narrower.hash).not.toBe(diffConfigs(base, base).hash);
    expect(diffConfigs(base, { ...base, uploads: ["png", "png"] }).hash).toBe(diffConfigs(base, base).hash);
  });
});

describe("ADR-003 codex F25: bounds and origins in the diff", () => {
  const base: AcceptedConfig = {
    ...EMPTY_CONFIG,
    fileBytes: 1000,
    uploadBytes: 500,
    responseBytes: 2000,
    requestBytes: 3000,
    origins: ["https://a.example.com"],
  };

  it("ADR-003 codex F25 (PRD-001.R64): a raised file or upload bound and an added origin widen; lowering or removing does not", () => {
    const wider = diffConfigs(base, { ...base, fileBytes: 2000, uploadBytes: 600, origins: ["https://a.example.com", "https://b.example.com"] });
    expect(wider.widenings.map((w) => w.text)).toEqual([
      "file-bytes-raised: fileBytes 1000 is now 2000",
      'origin-added: origin "https://b.example.com" admitted',
      "upload-bytes-raised: the upload bound 500 is now 600",
    ]);
    expect(diffConfigs(base, { ...base, fileBytes: 900, uploadBytes: 400, origins: [] }).widenings).toEqual([]);
    // The ack binds the values, so one ack cannot be reused for another raise.
    expect(diffConfigs(base, { ...base, fileBytes: 3000 }).hash).not.toBe(diffConfigs(base, { ...base, fileBytes: 2000 }).hash);
  });

  it("ADR-003 fix A2 R3 (PRD-001.R64): a raised response or request bound widens, and its ack binds the value", () => {
    const wider = diffConfigs(base, { ...base, responseBytes: 10_000, requestBytes: 4000 });
    expect(wider.widenings.map((w) => w.text)).toEqual([
      "request-bytes-raised: requestBytes 3000 is now 4000",
      "response-bytes-raised: responseBytes 2000 is now 10000",
    ]);
    expect(diffConfigs(base, { ...base, responseBytes: 1000, requestBytes: 1000 }).widenings).toEqual([]);
    expect(diffConfigs(base, { ...base, responseBytes: 20_000 }).hash).not.toBe(diffConfigs(base, { ...base, responseBytes: 10_000 }).hash);
  });
});

describe("ADR-003 codex F21: diff work stays bounded", () => {
  // A guard, not a fail-before test: the load bound (selectors.test.ts) keeps diff's input small, and the
  // principal index removes a factor that only timing shows; the subject-by-email pairs stay quadratic.
  it("ADR-003 codex F21 (PRD-001.R64): diff of selectors near the load bound and many principals stays fast", () => {
    const selectors: Record<string, unknown> = { s0: { path: ["/notes/"] } };
    for (let i = 1; i <= 11; i++) selectors[`s${String(i)}`] = { any: [`s${String(i - 1)}`, { not: `s${String(i - 1)}` }] };
    const principals: Record<string, unknown> = {};
    const names: string[] = [];
    for (let i = 0; i < 60; i++) {
      principals[`s${String(i)}`] = { issuer: ISSUER, subject: `subject-${String(i)}` };
      principals[`e${String(i)}`] = { issuer: ISSUER, email: `user-${String(i)}@example.com` };
      names.push(`s${String(i)}`, `e${String(i)}`);
    }
    const doc = (actions: string[]): RulesDocument =>
      asDoc({
        principals,
        roles: { everyone: names },
        selectors,
        rules: [
          { id: "all", files: { path: ["**"] }, allow: { everyone: actions } },
          { id: "big", files: "s11", limit: { everyone: ["list", "read"] } },
        ],
      } as unknown as Doc);
    let result = diffRules(doc(["list"]), doc(["list", "read"]));
    // CPU time, so a busy host does not fail it; the principal pairs are quadratic by design, hence an absolute ceiling only.
    expect(
      cpuTime(() => {
        result = diffRules(doc(["list"]), doc(["list", "read"]));
      }),
      "CPU ms",
    ).toBeLessThan(CEILING_MS);
    expect(result.widenings.length).toBeGreaterThan(0);
  });
});
