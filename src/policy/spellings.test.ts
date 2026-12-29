import { describe, expect, it } from "vitest";

import type { FileFacts } from "../contracts.js";
import { contentFacts, pathFacts } from "./facts.js";
import { SEEN_TAG, seenForm } from "./tags.js";
import { codePoints, ignorables, rulesOf } from "./testing.js";

const WORD = "Sécret";

function file(path: string, text: string): FileFacts {
  return { ...pathFacts(path, "file"), gitCryptCovered: false, ...contentFacts(new TextEncoder().encode(text), true, 1 << 20) };
}

const matter = (line: string, eol: string): FileFacts => file("a.md", ["---", ...line.split("\n"), "---", "text", ""].join(eol));

/** Each way a rule can name a word: the word, the selector, and a note a reader sees holding `spelled` there. */
const KINDS: readonly (readonly [string, string, unknown, (spelled: string, eol: string) => FileFacts])[] = [
  ["folder", WORD, { path: [`${WORD}/`] }, (s) => file(`${s}/a.md`, "")],
  ["file name", WORD, { name: [`${WORD}.md`] }, (s) => file(`b/${s}.md`, "")],
  ["property name", WORD, { property: { [WORD]: true } }, (s, eol) => matter(`"${s}": true`, eol)],
  ["property value", WORD, { property: { level: WORD } }, (s, eol) => matter(`level: "${s}"`, eol)],
  ["listed value", WORD, { property: { level: WORD } }, (s, eol) => matter(`level:\n  - x\n  - "${s}"`, eol)],
  ["listed tag", WORD, { tag: [WORD] }, (s, eol) => matter(`tags: [x, "${s}"]`, eol)],
  ["tag text", WORD, { tag: [WORD] }, (s, eol) => matter(`tag: "x, ${s}"`, eol)],
  ["parent tag", WORD, { tag: [WORD] }, (s, eol) => matter(`tags: ["${s}/x"]`, eol)],
  ["inline tag", WORD, { tag: [WORD] }, (s, eol) => file("a.md", `text #${s} text${eol}`)],
  ["tags key", "tags", { tag: ["x"] }, (s, eol) => matter(`"${s}": [x]`, eol)],
];

const ALL = KINDS.map(([kind]) => kind);
const PATHS = ["folder", "file name"];
const CONTENT = ALL.filter((kind) => !PATHS.includes(kind));

const hiding = (files: unknown): ((facts: FileFacts) => boolean)[] =>
  [{ limit: {} }, { deny: { all: ["*"] } }].map((effect) => {
    const rules = rulesOf({
      principals: { alice: { issuer: "https://team.example.com", email: "alice@example.com" } },
      roles: { all: ["alice"] },
      rules: [{ id: "hide", files, ...effect }],
    });
    return (facts) => rules.restrictions(facts).includes("hide");
  });
const RULES = KINDS.map(([kind, word, files, note]) => ({ kind, word, note, plain: hiding(files), negated: hiding({ not: files }) }));

/** The kinds with a limit or deny that misses the word as `spell` writes it. */
function missed(spell: (word: string) => string, eol = "\n", kinds = ALL): string[] {
  return RULES.filter(({ kind }) => kinds.includes(kind)).filter(({ word, note, plain }) => !plain.every((hides) => hides(note(spell(word), eol)))).map(({ kind }) => kind);
}

/** The kinds with a limit or deny under `not` that lets the note go, so that a word written otherwise would open it. */
function opened(spell: (word: string) => string, eol = "\n", kinds = ALL): string[] {
  return RULES.filter(({ kind }) => kinds.includes(kind)).filter(({ word, note, negated }) => !negated.every((hides) => hides(note(spell(word), eol)))).map(({ kind }) => kind);
}


describe("TASK-053 AC-4 (PRD-001.R62): every kind of rule against every way to write its word", () => {
  it("the word itself matches in either Unicode form and with either line ending, and another word does not", () => {
    for (const form of ["NFC", "NFD"]) {
      for (const eol of ["\n", "\r\n"]) {
        expect(missed((word) => word.normalize(form), eol)).toEqual([]);
        // A list, and a value in another form, match as unknown, so they stay restricted under not.
        const kept = form === "NFC" ? ["listed value"] : ["property value", "listed value"];
        expect(opened((word) => word.normalize(form), eol)).toEqual(ALL.filter((kind) => !kept.includes(kind)));
      }
    }
    // A list is another type than the text the rule gives, so it always matches as unknown.
    expect(missed((word) => `${word}x`)).toEqual(ALL.filter((kind) => kind !== "listed value"));
  });

  it("an invisible character anywhere in or around the word leaves no rule missing the note, nor opens it under not", () => {
    const inside = (c: string) => (word: string) => word.slice(0, 2) + c + word.slice(2);
    for (const c of ignorables()) {
      const code = c.codePointAt(0) ?? 0;
      // Plane 14 holds 4,096 of them, all dropped by one property: a sample keeps this fast.
      if (code >= 0xe0000 && code % 61 !== 0) continue;
      const point = code.toString(16);
      for (const spell of [inside(c), (word: string) => c + word, (word: string) => word + c]) expect(missed(spell), point).toEqual([]);
      // `fold` drops U+FE0F everywhere, so the word with it is the word itself.
      if (c !== "\uFE0F") expect(opened(inside(c)), point).toEqual([]);
    }
    for (const c of ["\u200B", "\u00AD", "\u2060", "\uFE0E", "\u200D\u200B"]) {
      for (const spell of [(w: string) => c + w, (w: string) => w + c, (w: string) => w.normalize("NFD").replace(/(?<=.)(?=.)/gu, c)]) {
        for (const eol of ["\n", "\r\n"]) {
          expect(missed(spell, eol), JSON.stringify([c, spell("ab")])).toEqual([]);
          // An inline tag may end before the character, so with one behind it the tag can be the word itself.
          const kinds = spell("ab").endsWith(c) ? ALL.filter((kind) => kind !== "inline tag") : ALL;
          expect(opened(spell, eol, kinds), JSON.stringify([c, spell("ab")])).toEqual([]);
        }
      }
    }
  });

  it("another way to write a word that looks the same leaves no property or tag rule missing the note, nor opens it under not", () => {
    const wide = (word: string): string => word.replace(/[a-z]/giu, (c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0));
    const spellings: Record<string, (word: string) => string> = {
      "full-width": wide,
      "a control character inside": (w) => `${w.slice(0, 2)}\u0007${w.slice(2)}`,
      "an invisible letter inside": (w) => `${w.slice(0, 2)}\u3164${w.slice(2)}`,
    };
    for (const before of ["\u200B", "\u200F", "\u00AD", "\uFE0F", "\uFEFF", "\u0001", "\u3164", "\u2800", "\u2060#"]) {
      expect(missed((word) => `${before.replace("\u0001", "\\u0001")}#${word}`, "\n", ["listed tag", "tag text", "parent tag"]), JSON.stringify(before)).toEqual([]);
    }
    for (const [name, spell] of Object.entries(spellings)) {
      expect(missed(spell, "\n", CONTENT), name).toEqual([]);
      expect(opened(spell, "\n", CONTENT), name).toEqual([]);
    }
    // Rules on a path or name compare as a folder does, so they see such a word as another one.
    expect(missed(wide)).toEqual(PATHS);

    const held = (rule: string, note: string): string[] =>
      Object.entries({
        name: [{ property: { [rule]: 1 } }, matter(`${JSON.stringify(note)}: 1`, "\n")] as const,
        value: [{ property: { level: rule } }, matter(`level: ${JSON.stringify(note)}`, "\n")] as const,
      })
        .filter(([, [files, facts]]) => [...hiding(files), ...hiding({ not: files })].every((hides) => hides(facts)))
        .map(([kind]) => kind);
    for (const [rule, note] of [
      ["top secret", "top  secret"],
      ["top secret", " top\u00A0secret\t"],
      ["top secret", "top\u2800secret"],
      ["top-secret", "top\u2011secret"],
      ["top\u2013secret", "top-secret"],
      ["private", "PR\u0130VATE"],
    ] as const) {
      expect(held(rule, note), JSON.stringify([rule, note])).toEqual(["name", "value"]);
    }
    // Folding case already makes these the same name, so only the value is unknown.
    expect(held("secret", "SECRET")).toEqual(["value"]);
    expect(held("office", "o\uFB03ce")).toEqual(["value"]);

    for (const [rule, body] of [
      ["top-secret", "#top\u2011secret"],
      ["top_secret", "#top\uFF3Fsecret"],
      ["a/secret", "#a\uFF0Fsecret"],
      ["secret", "#\u24E2ecret"],
      ["secret", "\u3164#secret"],
      ["secret", "#secret\u3164more"],
      ["secret", "---\ntags: ['\u200B#secret']\n---\n"],
      ["secret", "---\ntags: ['\uFE0F#secret']\n---\n"],
      ["secret", "---\ntags: ['\uFF03secret']\n---\n"],
      ["secret", "---\ntags: ['x\u3164#secret']\n---\n"],
    ] as const) {
      for (const files of [{ tag: [rule] }, { not: { tag: [rule] } }]) {
        for (const hides of hiding(files)) expect(hides(file("a.md", `${body} text\n`)), body).toBe(true);
      }
    }
  });

  it("a tag whose end alone holds something invisible, or that a dash follows, is still that tag", () => {
    const held = ["#public\u200F text", "#public\u200B", "#public\u2014see", "#public\u2013draft", "#public\u05BE\u05D0", "#public/a\u200Cb", "---\ntags: ['public\uFEFF', '\uFEFFpublic']\n---\n"];
    for (const text of held) {
      for (const hides of hiding({ not: { tag: ["public"] } })) expect(hides(file("a.md", text)), JSON.stringify(text)).toBe(false);
    }
  });

  it("a hyphen or dash of any kind inside an inline tag leaves no rule missing it", () => {
    const dashes = [...codePoints()].filter((c) => /[\p{Pd}\u2212]/u.test(c));
    expect(dashes.length).toBeGreaterThan(20);
    for (const c of dashes) {
      for (const hides of hiding({ tag: ["top-secret"] })) expect(hides(file("a.md", `#top${c}secret`)), c.codePointAt(0)?.toString(16)).toBe(true);
    }
  });

  it("an inline tag written another way is still found when a dash or another sign ends it", () => {
    for (const spelled of ["top\u2011secret", "top\u200B-secret", "\uFF54op-secret", "top\u2013secret", "top-secre\u24E3", "\u24E3op-secre\u24E3"]) {
      for (const rest of ["\u2014see", "\u2013draft", "\u2014a\u2014b", "\u2116", "\u200Bx"]) {
        for (const before of ["", "\u3164", "x\u3164"]) {
          const text = `${before}#${spelled}${rest}`;
          for (const hides of hiding({ tag: ["top-secret"] })) expect(hides(file("a.md", text)), JSON.stringify(text)).toBe(true);
        }
      }
    }
    // Too many places it may end to try them all.
    for (const hides of hiding({ tag: ["other"] })) expect(hides(file("a.md", `#${"a\u2014".repeat(17)}b`))).toBe(true);
  });

  it("a rule written in full-width letters finds a tag cut in the frontmatter", () => {
    const wide = "\uFF53\uFF45\uFF43\uFF52\uFF45\uFF54";
    for (const hides of hiding({ tag: [wide] })) expect(hides(file("a.md", `---\ntags: ["${wide}\uFEFFx"]\n---\n`))).toBe(true);
  });

  it("an inline tag is found at every place it may end, however such places follow each other", () => {
    const parts = ["a", "-", "/", "\u200B", "\u0001", "\u3164", "\uFE0F", "\u2011", "\u2014", "\u24D1", "\uFF23", "\uFF3F", "\u0301"];
    const open: string[] = [];
    for (const one of parts) for (const two of parts) for (const three of parts) for (const four of parts) {
      const word = `t${one}${two}${three}`;
      const { tags, seenTags = new Set() } = contentFacts(new TextEncoder().encode(`#${word}${four}z`), true, 1024);
      // The tag is a prefix of what follows "#": it may end here unless a tag character of every reader comes next.
      if (["a", "-", "/", "\uFF23", "\u0301", "\uFE0F"].includes(four) || tags === "unknown") continue;
      const form = seenForm(word);
      if (![...tags, ...seenTags].some((tag) => seenForm(tag) === form)) open.push(JSON.stringify(word + four));
    }
    expect(open).toEqual([]);
  });

  it("an inline tag goes on over every character that NFKC turns into a tag character", () => {
    const plain = /^[\p{L}\p{N}\p{M}_\-/]+$/u;
    const ends: string[] = [];
    for (const c of codePoints()) {
      const wide = c.normalize("NFKC");
      if (wide !== c && plain.test(wide) && `#a${c}b`.replace(SEEN_TAG, "") !== "") ends.push(c);
    }
    expect(ends).toEqual([]);
  });

  it("a tag cut at an invisible character is only a part of one, so it opens no note under not", () => {
    for (const text of ["#public\u200Bdraft\n", "#public\u00AD-not\n", "---\ntags: ['public\uFEFFdraft']\n---\n"]) {
      for (const hides of hiding({ not: { tag: ["public"] } })) expect(hides(file("a.md", text)), JSON.stringify(text)).toBe(true);
    }
  });

  it("what stays open: a word that only a person reads as the same is another word", () => {
    const seen = (files: unknown, text: string): boolean => hiding(files).some((hides) => hides(file("a.md", text)));
    // Cyrillic "е", a nested property, a link as value, and markup inside a tag.
    expect(seen({ property: { level: "secret" } }, "---\nlevel: s\u0435cret\n---\n")).toBe(false);
    expect(seen({ property: { secret: true } }, "---\nmeta: { secret: true }\n---\n")).toBe(false);
    expect(seen({ property: { level: "secret" } }, "---\nlevel: '[[secret]]'\n---\n")).toBe(false);
    expect(seen({ tag: ["secret"] }, "#sec**ret**\n")).toBe(false);
  });

  it("a carriage return alone in the frontmatter leaves no property or tag rule missing the note", () => {
    expect(missed((word) => word, "\r")).toEqual([]);
    expect(opened((word) => word, "\r", CONTENT.filter((kind) => kind !== "inline tag"))).toEqual([]);
  });
});
