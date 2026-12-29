import ignore, { type Ignore } from "ignore";
import { describe, expect, it } from "vitest";

import type { FileFacts, Tri } from "../contracts.js";
import { contentFacts } from "./facts.js";
import {
  and,
  boundedMatcher,
  cacheCost,
  MATCHER_BYTES,
  MAX_SELECTOR_DEPTH,
  MAX_SELECTOR_SIZE,
  not,
  or,
  type Selector,
  Selectors,
} from "./selectors.js";
import { parseRel } from "../view/path.js";
import { caseVariants, codePoints, facts, ignorables, props } from "./testing.js";

function parse(input: unknown, named?: unknown): { selector: Selector | undefined; problems: string[] } {
  const problems: string[] = [];
  const selector = new Selectors(named, problems).parse(input, "files");
  return { selector, problems };
}

function compile(input: unknown, named?: unknown): Selector {
  const { selector, problems } = parse(input, named);
  expect(problems).toEqual([]);
  if (selector === undefined) throw new Error("expected a selector");
  return selector;
}

/** [allow mode, restriction mode] */
function both(input: unknown, file: FileFacts): [Tri, Tri] {
  const selector = compile(input);
  return [selector.match(file, false), selector.match(file, true)];
}

describe("PRD-001.R62: three-valued logic", () => {
  const values: Tri[] = [true, false, undefined];

  it("PRD-001.R62: all and any follow Kleene logic; not unknown is unknown (ADR-003 AC-16)", () => {
    for (const a of values) {
      for (const b of values) {
        const conj = a === false || b === false ? false : a === undefined || b === undefined ? undefined : true;
        const disj = a === true || b === true ? true : a === undefined || b === undefined ? undefined : false;
        expect(and([a, b])).toBe(conj);
        expect(or([a, b])).toBe(disj);
      }
    }
    expect(not(undefined)).toBeUndefined();
    expect(not(true)).toBe(false);
    expect(not(false)).toBe(true);
  });

  it("PRD-001.R62: a not over an unknown fact stays unknown (ADR-003 AC-16)", () => {
    const selector = compile({ not: { property: { sensitive: true } } });
    expect(selector.match(facts("a.md", { properties: "unknown" }), true)).toBeUndefined();
  });

  it("PRD-001.R62: all and any combine facts with unknowns", () => {
    const unknownTag = facts("a.md", { tags: "unknown" });
    expect(compile({ any: [{ path: ["a.md"] }, { tag: ["x"] }] }).match(unknownTag, true)).toBe(true);
    expect(compile({ any: [{ path: ["b.md"] }, { tag: ["x"] }] }).match(unknownTag, true)).toBeUndefined();
    expect(compile({ all: [{ path: ["b.md"] }, { tag: ["x"] }] }).match(unknownTag, true)).toBe(false);
    expect(compile({ all: [{ path: ["a.md"] }, { tag: ["x"] }] }).match(unknownTag, true)).toBeUndefined();
  });
});

describe("PRD-001.R62: path and name selectors", () => {
  it.each([
    [["**"], "a/b/c.md", true],
    [["/archive/"], "archive/x.md", true],
    [["/archive/"], "archive/", true],
    [["/archive/"], "deep/archive/x.md", false],
    [["archive/"], "deep/archive/x.md", true],
    [["*.md"], "deep/x.md", true],
    [["notes/"], "notesx/a.md", false],
  ])("PRD-001.R62: path %j matches %s: %s", (path, rel, expected) => {
    expect(both({ path }, facts(rel))).toEqual([expected, expected]);
  });

  it("PRD-001.R62: a restriction matches the exact or folded path, an allow needs both (ADR-003 AC-16)", () => {
    expect(both({ path: ["/archive/"] }, facts("Archive/x.md"))).toEqual([false, true]);
    expect(both({ path: ["/Archive/"] }, facts("archive/x.md"))).toEqual([false, true]);
    expect(both({ name: ["*sensitive*"] }, facts("notes/My-Sensitive.md"))).toEqual([false, true]);
  });

  it("PRD-001.R62: paths and names compare after NFC", () => {
    const decomposed = "Café/";
    expect(both({ path: [decomposed] }, facts("Café/x.md"))).toEqual([true, true]);
    expect(both({ name: ["café.md"] }, facts("n/café.md"))).toEqual([true, true]);
  });

  it("PRD-001.R62: an emoji matches with or without a variation selector, in both modes", () => {
    expect(both({ path: ["❤️/"] }, facts("❤/x.md"))).toEqual([true, true]);
    expect(both({ path: ["❤/"] }, facts("❤️/x.md"))).toEqual([true, true]);
    expect(both({ name: ["*❤*"] }, facts("a/❤️.md"))).toEqual([true, true]);
  });

  it("TASK-051 AC-2 (PRD-001.R62): a property value in another spelling is unknown, also under not, so a restriction applies", () => {
    for (const [rule, note] of [
      ["❤\uFE0F", "❤"],
      ["❤", "❤\uFE0F"],
      ["❤", "❤\uFE0E"],
      ["caf\u00E9", "cafe\u0301"],
      ["cafe\u0301", "caf\u00E9"],
      ["caf\u00E9", "cafe\uFE0F\u0301"],
    ] as const) {
      const note1 = facts("a.md", { properties: props({ mood: note }) });
      expect(both({ property: { mood: rule } }, note1), rule).toEqual([undefined, undefined]);
      expect(both({ not: { property: { mood: rule } } }, note1), rule).toEqual([undefined, undefined]);
    }
    expect(both({ property: { mood: "❤" } }, facts("a.md", { properties: props({ mood: "❤" }) }))).toEqual([true, true]);
    expect(both({ property: { mood: "❤" } }, facts("a.md", { properties: props({ mood: "☺" }) }))).toEqual([false, false]);
    expect(both({ property: { mood: "Low" } }, facts("a.md", { properties: props({ mood: "low" }) }))).toEqual([undefined, undefined]);
    const marks = ["\u0301", "\u0316"].map((mark) => mark.repeat(70));
    const reversed = `a${marks.toReversed().join("")}`;
    for (const mood of [reversed, `${reversed}\uFE0E`, `${reversed}\uFE0F`]) {
      expect(both({ property: { mood: `a${marks.join("")}` } }, facts("a.md", { properties: props({ mood }) })), JSON.stringify(mood.slice(-1))).toEqual([undefined, undefined]);
    }
  });

  it("TASK-053 AC-1 (PRD-001.R62): a property name or tag in another spelling is unknown, also under not, so a restriction applies", () => {
    for (const [rule, note] of [
      ["❤", "❤\uFE0E"],
      ["❤\uFE0E", "❤"],
      ["❤\uFE0F", "❤\uFE0E"],
      ["caf\u00E9", "cafe\uFE0E\u0301"],
      ["secret", "secret\u200B"],
      ["secret", "sec\u00ADret"],
      ["Secret", "\u2060SECRET\uFE00"],
      ["α\u0345\u0301", "α\u0345\uFE0E\u0301"],
    ] as const) {
      // Through the facts a note gives, so nothing is lost between them.
      const read = (text: string): FileFacts => ({ ...facts("a.md"), ...contentFacts(new TextEncoder().encode(text), true, 1 << 20) });
      const held = read(`---\n${JSON.stringify(note)}: true\ntags: [${JSON.stringify(note)}]\n---\n`);
      const nested = read(`---\ntags: [${JSON.stringify(`${note}/x`)}]\n---\n`);
      for (const [selector, file] of [
        [{ property: { [rule]: true } }, held],
        [{ tag: [rule] }, held],
        [{ tag: [rule] }, nested],
      ] as const) {
        expect(both(selector, file), JSON.stringify([selector, note])).toEqual([undefined, undefined]);
        expect(both({ not: selector }, file), JSON.stringify([selector, note])).toEqual([undefined, undefined]);
      }
    }
    const exact = facts("a.md", { properties: props({ "❤": true }), tags: new Set(["❤"]) });
    expect(both({ all: [{ property: { "❤": true } }, { tag: ["❤"] }] }, exact)).toEqual([true, true]);
    expect(both({ property: { "❤": false } }, facts("a.md", { properties: props({ "❤\uFE0E": true }) }))).toEqual([false, false]);
    expect(both({ any: [{ property: { "☺": true } }, { tag: ["☺"] }] }, exact)).toEqual([false, false]);
  });

  it("PRD-001.R5: a name selector tests only the final segment", () => {
    expect(both({ name: ["*sensitive*"] }, facts("sensitive/x.md"))).toEqual([false, false]);
    expect(both({ name: ["*sensitive*"] }, facts("sensitive/"))).toEqual([true, true]);
    expect(both({ name: ["x.md"] }, facts("a/b/x.md"))).toEqual([true, true]);
  });

  it("PRD-001.R62: the root folder is unknown to a path selector", () => {
    expect(both({ path: ["**"] }, facts("/"))).toEqual([undefined, undefined]);
  });

  it("PRD-001.R62: a not inside a restriction reads its path narrowly, so a case variant stays restricted", () => {
    const selector = compile({ not: { path: ["/public/"] } });
    expect(selector.match(facts("public/x.md"), true)).toBe(false);
    expect(selector.match(facts("Public/x.md"), true)).toBe(true);
    expect(selector.match(facts("private/x.md"), true)).toBe(true);
  });
});

describe("PRD-001.R62: extension, property, tag and gitCrypt selectors", () => {
  it("PRD-001.R62: an extension matches with or without the dot; a restriction case-folded", () => {
    expect(both({ extension: [".pdf"] }, facts("a/b.pdf"))).toEqual([true, true]);
    expect(both({ extension: [".PDF"] }, facts("a/b.pdf"))).toEqual([false, true]);
    expect(both({ extension: ["md"] }, facts("a/b.pdf"))).toEqual([false, false]);
    expect(both({ extension: ["md"] }, facts("a/"))).toEqual([false, false]);
  });

  it("PRD-001.R7: properties compare typed; another type is unknown; an absent key is false", () => {
    const selector = compile({ property: { sensitive: true } });
    expect(selector.match(facts("a.md", { properties: props({ sensitive: true }) }), true)).toBe(true);
    expect(selector.match(facts("a.md", { properties: props({ sensitive: false }) }), true)).toBe(false);
    expect(selector.match(facts("a.md", { properties: props({ sensitive: "true" }) }), true)).toBeUndefined();
    expect(selector.match(facts("a.md", { properties: props({ sensitive: [true] }) }), true)).toBeUndefined();
    expect(selector.match(facts("a.md", { properties: props({ other: 1 }) }), true)).toBe(false);
    expect(selector.match(facts("a.md"), true)).toBe(false);
    expect(selector.match(facts("a.md", { properties: "unknown" }), true)).toBeUndefined();
  });

  it("PRD-001.R7: several keys in one property selector must all hold", () => {
    const selector = compile({ property: { kind: "journal", level: 2 } });
    expect(selector.match(facts("a.md", { properties: props({ kind: "journal", level: 2 }) }), true)).toBe(true);
    expect(selector.match(facts("a.md", { properties: props({ kind: "journal", level: 3 }) }), true)).toBe(false);
    expect(selector.match(facts("a.md", { properties: props({ kind: "journal", level: null }) }), true)).toBeUndefined();
  });

  it("PRD-001.R7: a tag matches case-folded, written with or without #; unknown tags are unknown", () => {
    const selector = compile({ tag: ["#Private", "secret"] });
    expect(selector.match(facts("a.md", { tags: new Set(["private"]) }), true)).toBe(true);
    expect(selector.match(facts("a.md", { tags: new Set(["public"]) }), true)).toBe(false);
    expect(selector.match(facts("a.md", { tags: "unknown" }), true)).toBeUndefined();
  });

  it("PRD-001.R6: gitCrypt is coverage by attribute or the ciphertext header", () => {
    const crypt = compile({ gitCrypt: true });
    const plain = compile({ gitCrypt: false });
    const cases: [Tri, Tri, Tri][] = [
      [true, false, true],
      [false, true, true],
      [false, false, false],
      [undefined, false, undefined],
      [undefined, true, true],
    ];
    for (const [covered, encrypted, expected] of cases) {
      const file = facts("a.md", { gitCryptCovered: covered, encrypted });
      expect(crypt.match(file, true)).toBe(expected);
      expect(plain.match(file, true)).toBe(not(expected));
    }
  });

  it("PRD-001.R62: uses lists every kind, through names and negation", () => {
    const selector = compile({ any: ["s", { extension: ["md"] }] }, { s: { not: { tag: ["x"] } } });
    expect([...selector.uses].sort()).toEqual(["extension", "not", "tag"]);
  });
});

describe("PRD-001.R62: named selectors", () => {
  it("PRD-001.R62: a rule names a selector, which may nest names in all, any and not, defined before or after", () => {
    const named = {
      outer: { any: ["inner", { not: "plain" }] },
      inner: { all: ["plain", { name: ["*secret*"] }] },
      plain: { path: ["notes/"] },
    };
    const selector = compile("outer", named);
    expect(selector.match(facts("notes/secret.md"), true)).toBe(true);
    expect(selector.match(facts("journal/a.md"), true)).toBe(true);
    expect(selector.match(facts("notes/a.md"), true)).toBe(false);
  });

  it("PRD-001.R62: a cycle among named selectors is refused (ADR-003 AC-16)", () => {
    const { problems } = parse("a", { a: { any: ["b"] }, b: { not: "a" }, c: "c" });
    expect(problems).toEqual([
      'selectors.b.not: named selectors form a cycle: "a" -> "b" -> "a"',
      'selectors.c: named selectors form a cycle: "c" -> "c"',
    ]);
  });

  it("PRD-001.R9: an unknown selector name is refused", () => {
    expect(parse("missing").problems).toEqual(['files: unknown selector "missing"']);
    expect(parse("a", { a: { any: ["missing"] } }).problems).toEqual(['selectors.a.any[0]: unknown selector "missing"']);
  });
});

describe("PRD-001.R9: malformed selectors are refused, naming every problem", () => {
  it.each([
    [{}, "files: must have exactly one of path, name, extension, property, tag, gitCrypt, all, any, not"],
    [{ path: ["a"], name: ["b"] }, "files: must have exactly one of"],
    [{ glob: ["a"] }, 'files: unknown key "glob"'],
    [{ path: [] }, "files.path: must be a non-empty list of strings"],
    [{ path: "a" }, "files.path: must be a non-empty list of strings"],
    [{ path: [""] }, "files.path[0]: must be a non-empty string"],
    [{ path: ["!a"] }, 'files.path[0]: "!a" must not start with "!"'],
    [{ path: ["a[b"] }, 'files.path[0]: "a[b" must not use a "[" character class'],
    [{ path: ["#a"] }, 'files.path[0]: "#a" must not start with "#"'],
    [{ name: ["a/b"] }, 'files.name[0]: "a/b" must not contain "/"'],
    [{ extension: ["tar.gz"] }, 'files.extension[0]: "tar.gz" must be one extension'],
    [{ property: {} }, "files.property: must be a non-empty mapping"],
    [{ property: { a: { b: 1 } } }, "files.property.a: must be a string, number, boolean or null"],
    [{ tag: ["#"] }, 'files.tag[0]: "#" must be one tag'],
    [{ gitCrypt: "yes" }, "files.gitCrypt: must be true or false"],
    [{ all: [] }, "files.all: must be a non-empty list of selectors"],
    [{ not: [{ path: ["a"] }] }, "files.not: must be a selector or the name of one"],
    [7, "files: must be a selector or the name of one"],
  ])("PRD-001.R9: refuses %j", (input, problem) => {
    const { selector, problems } = parse(input);
    expect(selector).toBeUndefined();
    expect(problems.some((each) => each.startsWith(problem))).toBe(true);
  });

  it("PRD-001.R9: reports every problem in one selector, not only the first", () => {
    const { problems } = parse({ any: [{ path: ["!a", "b["] }, { tag: [""] }, { colour: 1 }, "nope"] });
    expect(problems).toEqual([
      'files.any[0].path[0]: "!a" must not start with "!"; use "not", or escape a literal one as "\\!"',
      'files.any[0].path[1]: "b[" must not use a "[" character class; escape a literal one as "\\["',
      "files.any[1].tag[0]: must be a non-empty string",
      'files.any[2]: unknown key "colour"',
      'files.any[3]: unknown selector "nope"',
    ]);
  });
});

describe("ADR-003 review fixes: selectors", () => {
  it("ADR-003 review F1 (PRD-001.R7): a property names every frontmatter key that folds as it does", () => {
    const selector = compile({ property: { sensitive: true } });
    const on = (values: Record<string, unknown>): Tri => selector.match(facts("a.md", { properties: props(values) }), true);
    expect(on({ Sensitive: true })).toBe(true);
    expect(on({ sensitive: false, SENSITIVE: true })).toBe(true);
    expect(on({ sensitive: false, Sensitive: false })).toBe(false);
    expect(on({ sensitive: false, Sensitive: "yes" })).toBeUndefined();
    expect(on({ sensitive: "yes", Sensitive: true })).toBe(true);
    expect(compile({ property: { Sensitive: true } }).match(facts("a.md", { properties: props({ sensitive: true }) }), true)).toBe(
      true,
    );
    const note = contentFacts(new TextEncoder().encode("---\nSensitive: true\n---\nx\n"), true, 4096);
    expect(selector.match(facts("n.md", { properties: note.properties }), true)).toBe(true);
  });

  it("ADR-003 review F2 (PRD-001.R46): folding is context-free, so a final sigma cannot escape a path limit", () => {
    const selector = compile({ path: ["/ΟΔΟΣ*"] });
    expect(selector.match(facts("ΟΔΟΣΑΚΙ.md"), true)).toBe(true);
    expect(selector.match(facts("οδοσακι.md"), true)).toBe(true);
    expect(selector.match(facts("οδος.md"), true)).toBe(true);
    expect(compile({ name: ["οδος.md"] }).match(facts("ΟΔΟΣ.md"), true)).toBe(true);
  });

  it("ADR-003 review F2 (PRD-001.R46): a sharp s under a wildcard cannot escape a path limit", () => {
    const selector = compile({ path: ["/STRA?E/"] });
    expect(selector.match(facts("STRAßE/a.md"), true)).toBe(true);
    expect(selector.match(facts("straße/a.md"), true)).toBe(true);
    expect(selector.match(facts("strasse/a.md"), true)).toBe(false);
  });

  it("ADR-003 review F4 (PRD-001.R7): a tag matches itself and every tag nested under it", () => {
    const selector = compile({ tag: ["private"] });
    const on = (...tags: string[]): Tri => selector.match(facts("a.md", { tags: new Set(tags) }), true);
    expect(on("private/finance")).toBe(true);
    expect(on("private/a/b")).toBe(true);
    expect(on("private")).toBe(true);
    expect(on("privatefinance")).toBe(false);
    expect(on("other/private")).toBe(false);
    expect(compile({ tag: ["private/finance"] }).match(facts("a.md", { tags: new Set(["private"]) }), true)).toBe(false);
  });

  it("ADR-003 review F8 (PRD-001.R62): an allow's extension must match exactly and folded, a restriction either", () => {
    expect(both({ extension: ["md"] }, facts("X.MD"))).toEqual([false, true]);
    expect(both({ extension: ["MD"] }, facts("x.md"))).toEqual([false, true]);
    expect(both({ extension: ["MD"] }, facts("x.MD"))).toEqual([true, true]);
    const negated = compile({ not: { extension: ["md"] } });
    expect(negated.match(facts("x.MD"), true)).toBe(true);
  });

  it.each(["/", "./archive/", "archive/./x", "a/../b", "..", "/./"])(
    "ADR-003 review F12 (PRD-001.R9): refuses the never-matching path pattern %j, suggesting **",
    (pattern) => {
      const { selector, problems } = parse({ path: [pattern] });
      expect(selector).toBeUndefined();
      expect(problems).toEqual([
        `files.path[0]: ${JSON.stringify(pattern)} never matches: a path pattern must not be "/" or have a "." or ".." segment; use "**" for every path`,
      ]);
    },
  );

  it("ADR-003 review F12 (PRD-001.R9): dots inside a segment are fine", () => {
    expect(parse({ path: ["a.b/", "/.../", "**/x.md"] }).problems).toEqual([]);
  });

  it.each(["##private", "a,b", "a b", "a.b", "a*", "#", "", "a\u200bb"])(
    "ADR-003 review F13 (PRD-001.R9): refuses the tag item %j, which the facts would strip or split",
    (item) => {
      const { selector, problems } = parse({ tag: [item] });
      expect(selector).toBeUndefined();
      expect(problems).toHaveLength(1);
    },
  );

  it("ADR-003 review F13 (PRD-001.R9): accepts every tag the facts can hold", () => {
    expect(parse({ tag: ["#private", "work/project", "a_b-c", "café", "❤️", "2024", "Ünïcode"] }).problems).toEqual([]);
  });
});

describe("ADR-003 codex fixes: selectors", () => {
  it("ADR-003 codex F3 (PRD-001.R52): a glob matcher is rebuilt once its tests' cache cost reaches the budget", () => {
    const made: Ignore[] = [];
    const budget = 20 * cacheCost("missing-100/x.md");
    const matcher = boundedMatcher(() => {
      const created = ignore().add(["/secret/"]);
      made.push(created);
      return created;
    }, budget);
    for (let i = 0; i < 350; i++) {
      expect(matcher.ignores(`missing-${String(i)}/x.md`)).toBe(false);
      // The live matcher holds less than the budget between tests; a replaced one is garbage.
      expect(retained(made[made.length - 1])).toBeLessThan(budget);
    }
    expect(matcher.ignores("secret/a.md")).toBe(true);
    expect(made.length).toBeGreaterThan(10);
    expect(Object.keys(cacheOf(made[0])).length).toBeGreaterThan(0);
  });

  it("ADR-003 fix A2 R1 (PRD-001.R52): unique deep 4 KiB paths keep a glob matcher's cache under its byte budget", () => {
    const made: Ignore[] = [];
    const matcher = boundedMatcher(() => {
      const created = ignore().add(["/secret/"]);
      made.push(created);
      return created;
    });
    const deep = (top: string): string => `${top}/${"a/".repeat(2030)}z.md`;
    for (let i = 0; i < 20; i++) {
      expect(matcher.ignores(deep(`x${String(i)}`))).toBe(false);
      expect(retained(made[made.length - 1])).toBeLessThan(MATCHER_BYTES);
    }
    expect(Buffer.byteLength(deep("x0"))).toBeGreaterThan(4000);
    expect(matcher.ignores(deep("secret"))).toBe(true);
  });

  it("ADR-003 fix A2 R1: cacheCost bounds what the library caches for one path", () => {
    for (const rel of ["n.md", "a/b/c.md", "日本/語/ノート.md", `x/${"a/".repeat(2030)}z.md`, "folder/"]) {
      const created = ignore().add(["/secret/"]);
      created.ignores(rel);
      expect(retained(created)).toBeLessThanOrEqual(cacheCost(rel));
    }
  });

  it("ADR-003 codex F3 (PRD-001.R52): a path selector tested on many distinct paths keeps deciding correctly", () => {
    const selector = compile({ path: ["/secret/"] });
    const tests = Math.ceil((3 * MATCHER_BYTES) / cacheCost("n0.md"));
    for (let i = 0; i < tests; i++) expect(selector.match(facts(`n${String(i)}.md`), true)).toBe(false);
    expect(selector.match(facts("Secret/a.md"), true)).toBe(true);
    expect(selector.match(facts("Secret/a.md"), false)).toBe(false);
  });

  it("ADR-003 codex F21 (PRD-001.R62): a name used twice is evaluated once per file and mode", () => {
    const named: Record<string, unknown> = { s0: { path: ["/notes/"] } };
    for (let i = 1; i <= 11; i++) named[`s${String(i)}`] = { any: [`s${String(i - 1)}`, { not: `s${String(i - 1)}` }] };
    const selector = compile("s11", named);
    let reads = 0;
    const file = { ...facts("other/a.md"), get path() {
      reads++;
      return "other/a.md";
    } };
    expect(selector.match(file, true)).toBe(true);
    // Unshared, the leaf would run 2^11 times; shared, once in each mode.
    expect(reads).toBeLessThanOrEqual(4);
  });

  it("ADR-003 codex F21 (PRD-001.R9): a selector nesting too deep or expanding too far is refused at load", () => {
    const chain: Record<string, unknown> = { s0: { path: ["/notes/"] } };
    for (let i = 1; i <= MAX_SELECTOR_DEPTH + 5; i++) chain[`s${String(i)}`] = { not: `s${String(i - 1)}` };
    const deep = parse({ path: ["/x/"] }, chain);
    expect(deep.problems.some((problem) => problem.includes("deeper than"))).toBe(true);
    // Defined last-first, so resolution recurses through every name.
    const reversed = Object.fromEntries(Object.entries(chain).reverse());
    expect(parse({ path: ["/x/"] }, reversed).problems.some((problem) => problem.includes("deeper than"))).toBe(true);
    const wide: Record<string, unknown> = { s0: { path: ["/notes/"] } };
    for (let i = 1; i <= 20; i++) wide[`s${String(i)}`] = { all: [`s${String(i - 1)}`, `s${String(i - 1)}`] };
    const big = parse("s20", wide);
    expect(big.selector).toBeUndefined();
    expect(big.problems.some((problem) => problem.includes(`more than ${String(MAX_SELECTOR_SIZE)}`))).toBe(true);
    const fine: Record<string, unknown> = { s0: { path: ["/notes/"] } };
    for (let i = 1; i < MAX_SELECTOR_DEPTH; i++) fine[`s${String(i)}`] = { not: `s${String(i - 1)}` };
    expect(parse(`s${String(MAX_SELECTOR_DEPTH - 1)}`, fine).problems).toEqual([]);
  });

  it("ADR-003 codex F22 (PRD-001.R46): a restriction's ? covers a letter that lowercases to two, in every case", () => {
    const selector = compile({ path: ["/X?Y/"] });
    for (const path of ["XİY/a.md", "xİy/a.md", "xiy/a.md"]) expect(selector.match(facts(path), true)).toBe(true);
    // An allow still needs the exact and folded forms.
    expect(selector.match(facts("xİy/a.md"), false)).toBe(false);
  });

  it("ADR-003 codex F23 (PRD-001.R9): a property selector refuses infinite and NaN values", () => {
    for (const value of [Infinity, -Infinity, NaN]) {
      expect(parse({ property: { level: value } }).problems).toEqual(['files.property.level: must be a finite number']);
    }
    expect(parse({ property: { level: 1e308 } }).problems).toEqual([]);
  });

  it("ADR-003 codex F24 (PRD-001.R9): a pattern whose normalized form starts with ! is refused, so order never matters", () => {
    for (const pattern of ["\uFE0F!secret/", "\uFE0F\uFE0F!x"]) {
      const { problems } = parse({ path: ["**", pattern] });
      expect(problems.some((problem) => problem.includes('must not start with "!"'))).toBe(true);
    }
    const ab = compile({ path: ["/a/", "/b/"] });
    const ba = compile({ path: ["/b/", "/a/"] });
    for (const path of ["a/x.md", "b/x.md", "c/x.md"]) {
      for (const wide of [true, false]) expect(ab.match(facts(path), wide)).toBe(ba.match(facts(path), wide));
    }
  });
});

function cacheOf(matcher: Ignore | undefined): Record<string, unknown> {
  return (matcher as unknown as { _ignoreCache: Record<string, unknown> })._ignoreCache;
}

/** Whole-Unicode sweeps take a second or two alone and longer beside other test files. */
const SWEEP_MS = 60_000;

describe("TASK-027 AC-1: a restriction matches the spellings a Linux casefold folder opens as the same name", () => {
  it("TASK-027 AC-1 (PRD-001.R62): pair sweep: a name pattern and a name differing by any case variant match in a restriction", () => {
    // Pattern char against path char, both ways; `p<i>-` keeps each pair's pattern the only one its name can match.
    const pairs: [string, string][] = [];
    for (const c of codePoints()) {
      for (const variant of caseVariants(c)) {
        const [a, b] = [`-${c}y.md`, `-${variant}y.md`];
        if (parseRel(`p${a}`) !== `p${a}` || parseRel(`p${b}`) !== `p${b}` || /[*?[\\!#/]/u.test(a + b)) continue;
        pairs.push([a, b], [b, a]);
      }
    }
    const misses: string[] = [];
    const GROUP = 64;
    for (let start = 0; start < pairs.length; start += GROUP) {
      const group = pairs.slice(start, start + GROUP);
      const selector = compile({ name: group.map(([pattern], i) => `p${String(start + i)}${pattern}`) });
      group.forEach(([pattern, name], i) => {
        if (selector.match(facts(`p${String(start + i)}${name}`), true) !== true) misses.push(`${pattern} ~ ${name}`);
      });
    }
    expect(misses).toEqual([]);
    expect(pairs.length).toBeGreaterThan(4000);
  }, SWEEP_MS);

  it("TASK-027 AC-1 (PRD-001.R62): the reviewer's spellings of a limited folder match, in path and name selectors", () => {
    const path = compile({ path: ["/passwords/"] });
    const name = compile({ name: ["passwords.md"] });
    for (const spelling of ["passwords", "PassWords", "paßwords", "paſſwords", "paẞwords", "pass\u00ADwords", "pass\u200Bwords", "pass\u200Dwords", "pass\uFE0Ewords", "pass\uFEFFwords", "pass\uFE0Fwords"]) {
      expect(path.match(facts(`${spelling}/x.md`), true), spelling).toBe(true);
      expect(name.match(facts(`a/${spelling}.md`), true), spelling).toBe(true);
    }
  });

  it("TASK-027 AC-1 (PRD-001.R62): every default-ignorable code point inside a name still matches a restriction", () => {
    const path = compile({ path: ["/passwords/"] });
    const misses = ignorables().filter((c) => path.match(facts(`pass${c}words/x.md`), true) !== true);
    expect(misses).toEqual([]);
    // An ignorable in the pattern drops out too.
    expect(compile({ path: ["/pass\u00ADwords/"] }).match(facts("passwords/x.md"), true)).toBe(true);
  }, SWEEP_MS);

  it("TASK-027 AC-1 (PRD-001.R62): an allow still needs the exact and the folded spelling; U+FE0F stays optional in both", () => {
    expect(both({ path: ["passwords/**"] }, facts("pass\u00ADwords/x.md"))).toEqual([false, true]);
    expect(both({ path: ["passwords/**"] }, facts("paẞwords/x.md"))).toEqual([false, true]);
    expect(both({ extension: ["md"] }, facts("x.m\u200Bd"))).toEqual([false, true]);
    expect(both({ name: ["\u263A\uFE0F.md"] }, facts("\u263A.md"))).toEqual([true, true]);
    expect(both({ name: ["\u263A.md"] }, facts("\u263A\uFE0F.md"))).toEqual([true, true]);
  });

  it("TASK-027 AC-1 (PRD-001.R62): a pattern whose skeleton is a negation or comment is refused", () => {
    expect(parse({ path: ["\u200B!x/"] }).problems.join("\n")).toContain('must not start with "!"');
    expect(parse({ path: ["\u00AD#x/"] }).problems.join("\n")).toContain('must not start with "#"');
  });
});

/** The library's cache as cacheCost counts it: two bytes a key character plus the entry overhead. */
function retained(matcher: Ignore | undefined): number {
  return Object.keys(cacheOf(matcher)).reduce((sum, key) => sum + 2 * key.length + 192, 0);
}
