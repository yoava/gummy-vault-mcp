/** TASK-009: tags as viewers read them, at the facts and at the rules. */
import { describe, expect, it } from "vitest";

import type { AccessRules, FileFacts } from "../contracts.js";
import { contentFacts } from "./facts.js";
import { bodyTags } from "./markdown-tags.js";
import { loadRules } from "./rules.js";
import { HASH_TAG, isDigits } from "./tags.js";
import { byEmail, facts, ISSUER } from "./testing.js";

const BOUND = 4 * 1024 * 1024;

/** Sure and maybe tags of a note, each sorted; "unknown" when its tags are unknown. */
function read(text: string): { sure: string[]; maybe: string[] } | "unknown" {
  const found = contentFacts(new TextEncoder().encode(text), true, BOUND);
  if (found.tags === "unknown") return "unknown";
  return { sure: [...found.tags].sort(), maybe: [...found.maybeTags].sort() };
}

function noteFacts(text: string): FileFacts {
  const { properties, tags, maybeTags, encrypted } = contentFacts(new TextEncoder().encode(text), true, BOUND);
  return facts("notes/a.md", { properties, tags, maybeTags, encrypted });
}

const alice = byEmail("alice@example.com");

/** A `not tag` limit keeping only notes tagged public, and a `tag` deny over secret. */
function rules(): AccessRules {
  const result = loadRules({
    principals: { alice: { issuer: ISSUER, email: "alice@example.com" } },
    rules: [
      { id: "all", files: { path: ["**"] }, allow: { alice: ["*"] } },
      { id: "public-only", files: { not: { tag: ["public"] } }, limit: {} },
      { id: "secret", files: { tag: ["secret"] }, deny: { alice: ["read"] } },
    ],
  });
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.rules;
}

/** The rules that refuse alice reading the note; empty when she may. */
function refusing(text: string): readonly string[] {
  const decision = rules().decide(alice, "read", noteFacts(text));
  return decision.allowed ? [] : decision.rules;
}

describe("TASK-009 AC-1: a closed top-level fence holds no sure tag", () => {
  it("TASK-009 AC-1 (PRD-001.R62): a tag only in a backtick or tilde fence is maybe, never sure", () => {
    expect(read("Text\n```\n#public #secret\n```\n")).toEqual({ sure: [], maybe: ["public", "secret"] });
    expect(read("~~~~ js\n#public\n~~~\n~~~~\nafter #real\n")).toEqual({ sure: ["real"], maybe: ["public"] });
    expect(read("```sh\necho #public\n```\n- next #real\n")).toEqual({ sure: ["real"], maybe: ["public"] });
  });

  it("TASK-009 AC-1 (PRD-001.R7): a not-tag limit matches the note, and a tag deny matches too", () => {
    expect(refusing("```\n#public\n```\n")).toEqual(["public-only"]);
    expect(refusing("#public\n```\n#secret\n```\n")).toEqual(["secret"]);
    expect(refusing("#public\n")).toEqual([]);
  });
});

describe("TASK-009 AC-2: inline constructs a viewer may read differently give maybe tags", () => {
  it.each([
    ["inline code", "`#x` and ``a ` #x``"],
    ["a percent comment", "%% #x %%"],
    ["an HTML comment", "<!-- #x -->"],
    ["inline HTML", "<span>#x</span>"],
    ["math", "$a #x$"],
    ["a wikilink", "see [[note#x]] and [[a #x]]"],
    ["a link destination", "[a](https://example.com/#x)"],
    ["a URL fragment", "https://example.com/page#x"],
    ["emphasis", "**#x**"],
    ["brackets", "(#x)"],
    ["a hash after a letter", "a#x"],
    ["an escaped hash", "\\#x"],
    ["a doubled hash", "##x"],
    ["a non-ASCII terminator", "#x€y"],
    ["a zero-width joiner", "#x\u200Dy"],
    ["general punctuation in the tag", "#x‼"],
    ["supplemental punctuation in the tag", "#xⸯ"],
    ["a control character after the tag", "#x\u007F"],
    ["a lone carriage return", "#x\ra"],
  ])("TASK-009 AC-2 (PRD-001.R62): %s", (_, line) => {
    const found = read(`${line}\n`);
    if (found === "unknown") throw new Error("expected known tags");
    expect(found.sure).toEqual([]);
    expect(found.maybe).toContain("x");
  });

  it("TASK-009 AC-2 (PRD-001.R7): a maybe tag makes the selector unknown, so both restrictions match; a sure tag decides", () => {
    expect(refusing("#public `#secret`\n")).toEqual(["secret"]);
    expect(refusing("`#public`\n")).toEqual(["public-only"]);
    expect(refusing("`#public` and #public\n")).toEqual([]);
    expect(refusing("#public, #secret.\n")).toEqual(["secret"]);
  });

  it("TASK-009 AC-2 (PRD-001.R46): a tag whose fold differs from lowercasing is maybe", () => {
    expect(read("#Straße #ok\n")).toEqual({ sure: ["ok"], maybe: ["strasse"] });
  });
});

describe("TASK-009 AC-3: block structure", () => {
  it("TASK-009 AC-3 (PRD-001.R62): tags in headings, lists, nested items, quotes and tables are sure", () => {
    const text = [
      "#title",
      "# Heading #h",
      "## Sub",
      "- item #l",
      "\t- nested #n",
      "\t\t- deeper #d",
      "> quoted #q",
      "> [!note] callout #c",
      "| cell #t |",
      "#123 is no tag",
    ].join("\n");
    expect(read(text)).toEqual({ sure: ["c", "d", "h", "l", "n", "q", "t", "title"], maybe: [] });
  });

  it.each([
    ["a fence in a quote", "> ```\n> #x\n> ```\n#real"],
    ["an indented code block", "# Title\n    #x\n\n#real"],
    ["an indented line after a blank line", "Text\n\n    #x\n\n#real"],
    ["a code span over two lines", "a `b\n#x c`\n\n#real"],
    ["a link title over two lines", '[a](/url "title\n#x\n")\n\n#real'],
    ["inline math over two lines", "x $a\n#x\nb$\n\n#real"],
    ["a link title holding a parenthesis", '[a](b ") #x")\n\n#real'],
    ["a link title holding a parenthesis over two lines", '[a](b ")\n#x\n")\n\n#real'],
    ["a link destination in angle brackets", "[a](<b) #x>)\n\n#real"],
    ["a link title after a quote in the destination", "[a](b'c 'y)\n#x')\n\n#real"],
    ["a link title holding an escaped quote", '[a](b "\\" y)\n#x")\n\n#real'],
    ["indented code in a nested list item", "- -     #x\n\n#real"],
    ["indented code in a list item in a quote in a list item", "- > -     #x\n\n#real"],
  ])("TASK-009 AC-3 (PRD-001.R62): %s gives maybe tags, prose after it sure", (_, text) => {
    expect(read(`${text}\n`)).toEqual({ sure: ["real"], maybe: ["x"] });
  });

  it.each([
    ["a fence in a list item", "- ```\n  #x\n  ```\n#real"],
    ["an HTML block", "<div>\n#x\n</div>\n\n#real"],
    ["a multi-line percent comment", "%%\n#x\n%%\n#real"],
    ["a multi-line HTML comment", "<!--\n\n#x\n-->\n#real"],
    ["a math block", "$$\n#x\n$$\n#real"],
    ["an indented line after a closed HTML comment", "<!--\nnote\n-->\n    #x\n\n#real"],
    ["an indented line after a closed percent comment", "%%\nnote\n%%\n    #x\n\n#real"],
    ["an HTML attribute over two lines", 'text <a title="\n#x\n">y</a>\n\n#real'],
    ["a reference definition title over two lines", '[ref]: /url "title\n#x\n"\n\n#real'],
    ["a reference definition title", '[a]: b " #x"\n\n#real'],
    ["a reference definition title on the next line", '[a]: /url\n"title\n#x\n"\n\n#real'],
    ["a reference definition label over two lines", "[a #x\nb]: /url\n\n#real"],
    ["a reference definition label with an escaped bracket", "[a\\] #x\nb]: /url\n\n#real"],
    ["a reference definition label ending in a backslash", "[a #x \\\nb]: /url\n\n#real"],
  ])("TASK-009 AC-3 (PRD-001.R7): %s gives maybe tags, and holds a construct that leaves no body tag sure", (_, text) => {
    expect(read(`${text}\n`)).toEqual({ sure: [], maybe: ["real", "x"] });
  });

  it("TASK-009 AC-3 (PRD-001.R62): after an unclosed fence every later tag is maybe", () => {
    expect(read("#before\n\n```\n#x\n#y\n")).toEqual({ sure: ["before"], maybe: ["x", "y"] });
  });

  it.each([
    ["a fence line inside a comment", "%%\n```\n%%\n#x\n```\n#y"],
    ["a fence line less indented than its opener", "- a\n  ```\n#x\n  ```\n#y"],
    ["a comment marker inside a code span", "`%%` \n#x\n%%\n#y"],
    ["a fence closer under another prefix", "> ```\n#x\n```\n#y"],
    ["a fence line as a reference destination", "[a]:\n~~~\n#x\n~~~\n#y"],
  ])("TASK-009 AC-3 (PRD-001.R7): with %s every tag is maybe", (_, text) => {
    expect(read(`#before\n\n${text}\n`)).toEqual({ sure: [], maybe: ["before", "x", "y"] });
  });

  it("TASK-009 AC-3 (PRD-001.R7): a reference definition neither hides a tag from a deny nor makes one sure for a limit", () => {
    expect(refusing("#public\n\n[a]:\n~~~\n#secret\n~~~\n")).toEqual(["public-only", "secret"]);
    expect(refusing('[a]: b " #public"\n')).toEqual(["public-only"]);
  });

  it("TASK-009 AC-3 (PRD-001.R7): a link title or nested indented code does not make a tag sure for a limit", () => {
    expect(refusing('[a](b ") #public")\n')).toEqual(["public-only"]);
    expect(refusing("- -     #public\n")).toEqual(["public-only"]);
    expect(refusing("[a](b'c 'x)\n#public')\n")).toEqual(["public-only"]);
    expect(refusing('[a](b "\\" x)\n#public")\n')).toEqual(["public-only"]);
    expect(refusing("[a](b) #public\n- - #public\n")).toEqual([]);
  });
});

/** Fails unless `x` is a maybe tag of the note: a viewer may read it, and the scanner does not call it sure. */
function expectMaybeX(text: string): void {
  const found = read(text);
  if (found === "unknown") throw new Error("expected known tags");
  expect(found.sure).not.toContain("x");
  expect(found.maybe).toContain("x");
}

describe("TASK-009 AC-3: constructs that run past a blank line (Fable review of b54638e)", () => {
  it.each([
    ["an HTML block past a line of spaces, then a fence", "<div>\n \n~~~\n\n#x\n~~~"],
    ["an HTML block past a line of spaces", "<div>\n \n#x"],
    ["an HTML block past a line of tabs", "<div>\n\t\n#x"],
    ["a link title past a line of tabs", '[a](b "\n\t\n#x")'],
  ])("TASK-009 AC-3 (PRD-001.R7): only an empty line ends %s", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["a destination after an empty line, a fence line", "[a]:\n\n~~~\n#x\n~~~"],
    ["a destination after empty lines, a fence line", "[a]:\n\n\n\n~~~\n#x\n~~~"],
    ["a label over an empty line, holding a fence line", "[\n\n~~~\n]: b\n#x\n~~~"],
    ["a destination after an empty line", "[a]:\n\n#x"],
    ["a title after an empty line", '[a]: b\n\n"quoted #x"'],
    ["a title past a line of spaces", '[a]: b "\n \n#x"'],
    ["a label over an empty line", "[a\n\n#x\n]: b"],
    ["a label holding an escaped bracket on its own line", "[a\n\\]\n#x\n]: b"],
  ])("TASK-009 AC-3 (PRD-001.R7): a reference definition with %s", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R7): a note with a reference or footnote definition has no sure body tag", () => {
    expect(read('[a]: b\n\nc #y\n\n[d]: e "t"\n\n"u #z"\n')).toEqual({ sure: [], maybe: ["y", "z"] });
    expect(read("[^1]: note\n\n#y\n")).toEqual({ sure: [], maybe: ["y"] });
  });

  it.each([
    ["a list item after a list item", "- a\n-     #x"],
    ["a nested list item after a paragraph line", "a\n- -     #x"],
    ["a block quote after a paragraph line", "a\n>     #x"],
    ["an indented line after a block quote line", "> a\n    #x"],
    ["an indented line after a block quote in a list item", "- a\n  > b\n      #x"],
    ["a task list item", "- [ ]     #x"],
  ])("TASK-009 AC-3 (PRD-001.R7): indented code in %s is maybe", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R62): an indented line continuing a list item or paragraph stays prose", () => {
    expect(read("- a\n    - b #y\n- c\n    d #z\n- [ ] e\n      #w\n\nf\n    #v\n")).toEqual({
      sure: ["v", "w", "y", "z"],
      maybe: [],
    });
  });

  it.each([
    ["a destination", "[a]:\n\n`\n#x\n`"],
    ["a definition after a paragraph line", "p\n[a]: `\n#x\n`"],
    ["a label that closes without a colon", "[a\nb] `c\n#x\n`"],
    ["text after a title", '[a]: b "t" `x\n#x\n`'],
  ])("TASK-009 AC-3 (PRD-001.R7): a code span left open in %s of a reference definition carries", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["five spaces", "-     [ ] #x"],
    ["a tab", "-\t[ ] #x"],
  ])("TASK-009 AC-3 (PRD-001.R7): %s before a task box may start indented code", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["a math block opened after text", "x$$\n$$\n~~~\n$$\n#x\n~~~"],
    ["an empty pair opening a math block", "$$$$\n#x"],
    ["a math block opened on the next line", "x$$\n$$\n#x"],
    ["a math block in a block quote", "> $$\n#y\n$$\n#x"],
    ["a math block a marker with text after does not close", "$$\n#x\n$$ b\n#x"],
    ["a comment closed before a fence", "%%\n%%~~~\n#x"],
  ])("TASK-009 AC-3 (PRD-001.R7): a tag after %s is maybe", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["a run of three percent signs opening", "%%%\n#y\n%%\n#x"],
    ["a run of three percent signs closing", "%%\n#y\n%%%\n#x"],
    ["a math close in a block quote", "$$\n#y\n> $$\n#x"],
    ["an escaped math close", "$$\n#y\n\\$$\n#x"],
    ["a comment close in a block quote", "%%\n#y\n> %%\n#x"],
    ["an escaped comment close", "%%\n#y\n\\%%\n#x"],
    ["a math close after text", "$$\n#y\na$$\n#x"],
  ])("TASK-009 AC-3 (PRD-001.R7): a tag after %s is maybe", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R7): a note with math or comment blocks has no sure body tag", () => {
    expect(read("$$\n#a\n$$\n$$b$$ c\nd $$e$$\n#y\n %%\n#f\n   %%\n$$ h\n#i\n$$ \n#z\n")).toEqual({
      sure: [],
      maybe: ["a", "f", "i", "y", "z"],
    });
  });

  it.each([
    ["at the tag's end after a hash in emphasis", "_#x_", "x_"],
    ["at the tag's end", "_a #x_", "x_"],
    ["on an earlier line", "_a\n#x_", "x_"],
    ["in a strong run", "__a #x__", "x__"],
    ["before a hyphen", "_a #x_-y_", "x_-y_"],
    ["before a slash", "_a #x_/y b_", "x_/y"],
  ])("TASK-009 AC-3 (PRD-001.R7): an underscore that may close emphasis %s ends the tag there", (_, text, whole) => {
    expectMaybeX(`${text}\n`);
    const found = read(`${text}\n`);
    expect(found !== "unknown" && found.sure).not.toContain(whole);
  });

  it.each([
    ["after a double underscore on its line", "__ #x__a", "x__a"],
    ["after a double underscore on an earlier line", "__\n#x__a", "x__a"],
    ["inside a longer run", "__ #x___a", "x___a"],
    ["after a word and a double underscore", "a__ #x__a", "x__a"],
  ])("TASK-009 AC-3 (PRD-001.R7): a double underscore between letters %s may end the tag", (_, text, whole) => {
    expectMaybeX(`${text}\n`);
    const found = read(`${text}\n`);
    expect(found !== "unknown" && found.sure).not.toContain(whole);
  });

  it("TASK-009 AC-3 (PRD-001.R62): a double underscore between letters stays sure with none before it in the paragraph", () => {
    // The parts before each underscore are maybe, as candidates (round 7, finding 1).
    expect(read("__\n\n#a__b _c\n")).toEqual({ sure: ["a__b"], maybe: ["a", "a_"] });
  });

  it("TASK-009 AC-3 (PRD-001.R62): an underscore between letters or numbers keeps a tag sure", () => {
    expect(read("#to_do #a_1 #a__b\n")).toEqual({ sure: ["a_1", "a__b", "to_do"], maybe: ["a", "a_", "to"] });
  });

  it.each([
    ["a reference link's label", "[a][ #x]"],
    ["an image's text", "![ #x]"],
    ["an image's text before its destination", "![a #x](b)"],
    ["an image's text after a nested bracket", "![a [b] #x](c)"],
    ["a reference link's label on the next line", "[a][\n#x]"],
    ["an image's text on the next line", "![\n#x]"],
  ])("TASK-009 AC-3 (PRD-001.R7): a tag in %s is maybe", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R62): a tag after a closed image or label stays sure", () => {
    expect(read("![a](b) #y [c][d] #z\n")).toEqual({ sure: ["y", "z"], maybe: [] });
  });

  it("TASK-009 AC-3 (PRD-001.R7): a fence line right after a reference definition may be paragraph text", () => {
    expectMaybeX("[a]:<\n```>\n#x\n```\n");
  });

  it.each([
    ["a footnote", "[^1]:~~~\n#x"],
    ["a footnote after a space", "[^1]: ~~~\n#x"],
    ["a label closed on a later line", "[a\n]:~~~\n#x"],
    ["a footnote, in a block quote", "[^1]:>~~~\n#x"],
    ["a footnote, in a list item", "[^1]: - ~~~\n#x"],
  ])("TASK-009 AC-3 (PRD-001.R7): a fence after the colon of %s may open a code block", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["an incomplete tag", "<c\n<pre\n\n#x"],
    ["an HTML block", "<div>\n<script>\n\n#x"],
    ["a carried link title", '[a](b "\n<style>\n\n#x'],
  ])("TASK-009 AC-3 (PRD-001.R7): a raw HTML start after %s may run past an empty line", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["a top-level line", "```'`\n```\n#x"],
    ["a line with text between", "```a`\n#y\n```\n#x"],
    ["a block quote line", "> ```a`\n> #y\n> ```\n#x"],
  ])("TASK-009 AC-3 (PRD-001.R7): a backtick run with a backtick after it on %s may leave the next run an opener", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R7): a reference definition may start where a carried code span ended", () => {
    expectMaybeX("`\n=\n[a]:\n\n#x\n");
  });

  it("TASK-009 AC-3 (PRD-001.R7): a definition after a carried code span leaves no body tag sure", () => {
    expect(read("a `b\n[c]: d\n\n#y\n")).toEqual({ sure: [], maybe: ["y"] });
  });

  it.each([
    ["a later closer", "[[]] #x ]]"],
    ["a link between", "[[]][a]( )')   #x&quot;]]!b"],
    ["a later closer, from inside an open one", "[[a[[]] #x]]"],
  ])("TASK-009 AC-3 (PRD-001.R7): an empty wikilink may run to %s", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["after a list item", "- a\n    -     #x"],
    ["after a list item, by tabs", "- a\n\t- \t#x"],
    ["after a list item's continuation", "- a\n  b\n    -     #x"],
  ])("TASK-009 AC-3 (PRD-001.R7): an indented line holding its own list marker %s may be code", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["after an empty list item", "+ \na\n\t- \t#x"],
    ["a list marker short of the item's content", "10.   a\n     * #x"],
    ["a list marker short of a wide item's content", "  +   a\n    - #x"],
    ["a heading short of the item's content", "  +   a\n    # #x"],
    ["a list marker short of a nested item's content", "  +   * a\n     - #x"],
    ["a line after such a code line", "  1. a\n    * a\n    #x"],
    ["a list marker short of a tab-indented item's content", " 1)  a\n\t10. #x"],
    ["a list marker after a task box", "1.   [ ] a\n    + #x"],
    ["a heading short of an empty item's tab", "1.    \t\na\n    # #x"],
    ["a heading short of an empty item's tab, after a paragraph", "a\n1.    \t\na\n    # * |     #x y"],
    ["a list marker short of an empty item's trailing spaces", "*    \na\n    + #x"],
    ["a list marker short of an empty item's trailing spaces, after text", "*    \n\\<b>***10. a\n    + #x"],
  ])("TASK-009 AC-3 (PRD-001.R7): an indented line %s may be code", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R62): lines at or past an item's content column, or plain text short of it, stay prose", () => {
    expect(read("10. a\n    * #y\n\n  +   b\n    c #z\n\n- d\n    - e #w\n")).toEqual({ sure: ["w", "y", "z"], maybe: [] });
  });

  it("TASK-009 AC-3 (PRD-001.R62): an indented list marker continuing a plain paragraph stays prose", () => {
    expect(read("a\n    -     #y\n\n- b\n    - c #z\n")).toEqual({ sure: ["y", "z"], maybe: [] });
  });

  it.each([
    ["one lazy line after a quote line", "> a\nb\n    #x"],
    ["a line after an empty quote line", ">\na\n    #x"],
    ["two lazy lines after a quote line", "> a\nb\nc\n    #x"],
    ["a lazy line after a quote opened under a paragraph", "a\n> b\nc\n    #x"],
    ["a lazy line after a list item in a quote", "> - a\nb\n    #x"],
  ])("TASK-009 AC-3 (PRD-001.R7): an indented line after %s may be code", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R62): a blank line ends a quote's hold on indented lines", () => {
    expect(read("> a\n\nb\n    #y\n- c\nd\n    #z\n")).toEqual({ sure: ["y", "z"], maybe: [] });
  });

  it.each([
    ["a task box", "- [x] ~~~\n#x"],
    ["an ordered task box", "1. [x] ~~~\n#x"],
    ["a task box in a quote", "> - [ ] ~~~\n#x"],
  ])("TASK-009 AC-3 (PRD-001.R7): a fence after %s opens a code block", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["an open angle bracket", "[a]: <\n#x>"],
    ["an open angle bracket and an empty line", "[a]: <\n\n#x>"],
    ["an open angle bracket on the next line", "[a]:\n<\n#x>"],
    ["text after an open angle bracket", "[a]: <b\n#x\n#x>"],
  ])("TASK-009 AC-3 (PRD-001.R7): a reference destination with %s runs to its closing bracket", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R7): a closed angle-bracket destination leaves no body tag sure", () => {
    expect(read("[a]: <b>\n#y\n")).toEqual({ sure: [], maybe: ["y"] });
  });

  it.each([
    ["a later backtick", "a \\` b ` c\n#x\n`"],
    ["a later backtick run", "a \\` b `` c\n#x\n``"],
  ])("TASK-009 AC-3 (PRD-001.R7): an escaped backtick before %s may leave a code span open", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it.each([
    ["emphasis", "*`*`\n#x\n`"],
    ["strong emphasis", "**`**`\n#x\n`"],
    ["underscore emphasis", "a_`_`\n#x\n`"],
    ["a highlight", "==`==`\n#x\n`"],
    ["a strikethrough", "~~`~~`\n#x\n`"],
    ["a bracket", "[`]`\n#x\n`"],
    ["a wikilink", "[[`]]`\n#x\n`"],
    ["a link destination", "[a](`)`\n#x\n`"],
    ["inline math", "a $`$ `\n#x\n`"],
    ["a comment", "<!--`-->`\n#x\n`"],
    ["an HTML attribute quote", "a <b title='`'> ` c\n#x\n`"],
    ["emphasis opened on an earlier line", "*a\n`*`\n#x\n`"],
    ["emphasis, with the tag on its line", "*`*` #x\n`"],
  ])("TASK-009 AC-3 (PRD-001.R7): a code span whose closing run sits inside %s may stay open", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R62): a code span with no delimiter around it, or after an empty line, still closes", () => {
    expect(read("a ` b ` c\n#y\n`\n\ndon't `x's`\n#z\n`\n\n*a\n\n`*`\n#w\n`\n")).toEqual({ sure: ["w", "y", "z"], maybe: [] });
  });

  it.each([
    ["a callout's type", ">[! #x]"],
    ["a callout's type with text after it", ">[! #x] b"],
    ["a nested callout's type", "> > [!note #x]"],
    ["a callout's type in a list item", "- > [! #x]"],
  ])("TASK-009 AC-3 (PRD-001.R7): a tag in %s is maybe", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R62): a tag in a callout's title or body stays sure", () => {
    expect(read("> [!note] #y\n> #z\n")).toEqual({ sure: ["y", "z"], maybe: [] });
  });

  it.each([
    ["another bullet", "* ~~~\n\n+ ~~~\n#x"],
    ["the same bullet", "- ~~~\n- ~~~\n#x"],
    ["an ordered item", "1. ```\n2. ```\n#x"],
  ])("TASK-009 AC-3 (PRD-001.R7): a fence line starting %s opens a new item's fence", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R7): a fence in a list item leaves no body tag sure", () => {
    expect(read("- ~~~\n  a\n  ~~~\n- #y\n")).toEqual({ sure: [], maybe: ["y"] });
  });

  it.each([
    ["a pair of dollars, one escaped", "$a\\$\n#x\n$"],
    ["an escaped dollar among others", "$(<[ \\$<\n#x\n*$"],
  ])("TASK-009 AC-3 (PRD-001.R7): math opened by %s may run to the next lines", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R7): math may span lines after any dollar, up to an empty line", () => {
    expect(read("$a$\n#y\n$\n")).toEqual({ sure: [], maybe: ["y"] });
    expect(read("$a$\n\n#y\n")).toEqual({ sure: ["y"], maybe: [] });
  });

  it.each([
    ["after text", "a%%\n%%\n~~~\n#x\n~~~"],
    ["after text, then an empty line", "a%%\n\n%%\n~~~\n#x\n~~~"],
    ["after text, then a line of text", "a%%\nb\n%%\n~~~\n#x\n~~~"],
    ["in a list item", "- a%%\n%%\n~~~\n#x\n~~~"],
    ["alone in a list item", "- %%\n%%\n~~~\n#x\n~~~"],
    ["in a block quote", "> %%\n%%\n~~~\n#x\n~~~"],
    ["after a backtick", "`%%\n%%\n~~~\n#x\n~~~"],
    ["after an asterisk", "*%%\n%%\n~~~\n#x\n~~~"],
  ])("TASK-009 AC-3 (PRD-001.R7): a lone comment marker %s may open no comment, so a later fence may be comment text", (_, text) => {
    expectMaybeX(`${text}\n`);
  });

  it("TASK-009 AC-3 (PRD-001.R7): a comment block leaves no body tag sure", () => {
    expect(read("%%a\nb\n%%\n#y\n")).toEqual({ sure: [], maybe: ["y"] });
  });

  it("TASK-009 AC-3 (PRD-001.R7): an HTML block leaves no body tag sure", () => {
    expect(read("<div>\n#x\n\n#y\n")).toEqual({ sure: [], maybe: ["x", "y"] });
  });
});

describe("TASK-009 AC-4: frontmatter", () => {
  it("TASK-009 AC-4 (PRD-001.R62): the key tags as a list of one-tag strings or one tag is sure", () => {
    expect(read("---\ntags: [Alpha, nested/Tag]\n---\n")).toEqual({ sure: ["alpha", "nested/tag"], maybe: [] });
    expect(read("---\ntags:\n  - a\n---\n")).toEqual({ sure: ["a"], maybe: [] });
    expect(read("---\ntags: one\n---\n")).toEqual({ sure: ["one"], maybe: [] });
    expect(read("---\ntags:\n---\n")).toEqual({ sure: [], maybe: [] });
  });

  it("TASK-009 AC-4 (PRD-001.R62): several words, a leading #, numerals, tag and other spellings are maybe", () => {
    expect(read("---\ntags: Alpha, beta gamma\n---\n")).toEqual({ sure: [], maybe: ["alpha", "beta", "gamma"] });
    expect(read("---\ntags: ['#Work/Project', x, '2024']\n---\n")).toEqual({ sure: ["x"], maybe: ["2024", "work/project"] });
    expect(read("---\ntag: a\nTags: [b]\nTAGS: c\n---\n")).toEqual({ sure: [], maybe: ["a", "b", "c"] });
    expect(read("---\ntags: [a]\ntag: a\n---\n")).toEqual({ sure: ["a"], maybe: [] });
    expect(read("---\ntags: [yes, 2024-01-01, ok]\n---\n")).toEqual({ sure: ["ok"], maybe: ["2024-01-01", "yes"] });
  });

  it("TASK-009 AC-4 (PRD-001.R62): with a marker line holding trailing blanks, a #tag in the YAML is maybe", () => {
    expect(read("--- \ntags: [a]\n#x\n---\n")).toEqual({ sure: [], maybe: ["a", "x"] });
    expect(read("---\ntags: [a]\n#x\n---\n")).toEqual({ sure: ["a"], maybe: [] });
  });

  it("TASK-009 AC-4 (PRD-001.R7): with a loose marker, a #tag in a fence that only the frontmatter split closes is maybe", () => {
    // Read as one body, the fence opened in the YAML closes at the body's first fence line, leaving #x as prose.
    expect(read("--- \ntags: [a]\nnote: |\n  ```\n---\n```\n#x\n```\n")).toEqual({ sure: [], maybe: ["a", "x"] });
    expect(read("---\ntags: [a]\nnote: |\n  ```\n---\n```\n#x\n```\n")).toEqual({ sure: ["a"], maybe: ["x"] });
  });

  it("TASK-009 AC-4 (PRD-001.R7): a note opening with a marker and holding a lone CR has unknown tags", () => {
    expect(read("---\rtags: [secret]\r---\rbody\n")).toBe("unknown");
    expect(read("--- \r\ntags: [a]\r\n---\r\n#x\rbody")).toBe("unknown");
  });

  it("TASK-009 AC-1 (PRD-001.R7): with a lone CR, a #tag on a fenced line is maybe", () => {
    expect(read("x\r```\n#secret\n```\n")).toEqual({ sure: [], maybe: ["secret"] });
    expect(read("```\n#secret\n```\n")).toEqual({ sure: [], maybe: ["secret"] });
  });

  it.each([
    ["a line opening with the marker inside the YAML", "---\n---x: #x\n---\n", { sure: [], maybe: ["x"] }],
    ["an opening marker with trailing blanks", "--- \ntags: [x]\n---\n", { sure: [], maybe: ["x"] }],
    ["a closing marker with trailing blanks", "---\ntags: [x]\n--- \n", { sure: [], maybe: ["x"] }],
    ["keys that differ only in case", "---\nTags: [y]\ntags: [x]\n---\n", { sure: [], maybe: ["x", "y"] }],
    ["an opening line with more after the marker", "---x\ntags: [x]\n---\n#b\n", { sure: ["b"], maybe: ["x"] }],
  ])("TASK-009 AC-4 (PRD-001.R62): with %s, declared tags are maybe", (_, text, expected) => {
    expect(read(text)).toEqual(expected);
  });

  it("TASK-009 AC-4 (PRD-001.R7): frontmatter a reader splits differently neither hides a tag from a deny nor makes one sure for a limit", () => {
    expect([...refusing("---\n---x: #secret\n---\n")].sort()).toEqual(["public-only", "secret"]);
    expect(refusing("--- \ntags: [public]\n---\n")).toEqual(["public-only"]);
    expect(refusing("---\nTAGS: [other]\ntags: [public]\n---\n")).toEqual(["public-only"]);
    expect(refusing("---\ntags: [public]\n---\n")).toEqual([]);
  });

  it("TASK-009 AC-4 (PRD-001.R7): a value that is not text keeps tags unknown", () => {
    expect(read("---\ntags: [1, a]\n---\n")).toBe("unknown");
    expect(read("---\ntag: {a: 1}\n---\n")).toBe("unknown");
  });
});

describe("TASK-009 AC-6: linear scanning", () => {
  it.each([
    ["backtick runs", () => Array.from({ length: 200_000 }, (_, i) => "`".repeat((i % 50) + 1)).join(" ")],
    ["hashes", () => "#a ".repeat(350_000)],
    ["fence lines", () => "```\n~~~\n".repeat(130_000)],
    ["indented lines", () => "    x %%\n".repeat(100_000)],
    ["markers", () => "<!-- %% $$ [[ ]( `".repeat(50_000)],
    ["blank lines", () => "\n".repeat(1024 * 1024)],
    ["nested list items", () => "- item `a` [[b]] #c\n\t- nested #d\n".repeat(40_000)],
    ["image texts and labels", () => "![a] [b][c] ][ \\[ ".repeat(60_000)],
    ["list markers on one line", () => "- ".repeat(600_000)],
    ["task boxes on one line", () => "- [ ] ".repeat(200_000)],
  ])("TASK-009 AC-6: a 1 MiB note of %s is read in under a second", (_, make) => {
    // A closing tag, so the scanner reads every line before it.
    const text = `${make().slice(0, 1024 * 1024 - 3)}\n#a`;
    // The fastest of three runs: a quadratic scan stays slow every time, while suite load only slows some runs.
    const runs = [0, 1, 2].map(() => {
      const started = performance.now();
      read(text);
      return performance.now() - started;
    });
    expect(Math.min(...runs)).toBeLessThan(1000);
  });

  /** The fastest of three runs, in milliseconds. */
  function fastest(text: string): number {
    return Math.min(
      ...[0, 1, 2].map(() => {
        const started = performance.now();
        read(text);
        return performance.now() - started;
      }),
    );
  }

  it("TASK-009 AC-6: distinct tags of 30 underscores are read in time linear in their count", () => {
    const tags = (count: number): string => Array.from({ length: count }, (_, i) => `#t${String(i)}${"_a".repeat(30)}`).join(" ");
    // Four times the tags allocate four times the parts: allow twice that for collection; matching each candidate against every sure tag took sixteen.
    const quarter = fastest(tags(1000));
    const whole = fastest(tags(4000));
    expect(whole).toBeLessThan(8 * quarter + 50);
    expect(whole).toBeLessThan(1000);
  });

  it("TASK-009 AC-6: a fence opener whose info string holds U+2028 is one line, read in linear time", () => {
    expect(read("~~~\u2028\n~~~\n#x\n~~~\n")).toEqual({ sure: ["x"], maybe: [] });
    expect(fastest(`${"~".repeat(40_000)}\u2028\n~~~\n#x\n~~~\n`)).toBeLessThan(1000);
  });

  it("TASK-009 AC-6: a frontmatter tag of repeated variation selectors is read in linear time", () => {
    expect(fastest(`---\ntags: "a${"\uFE0F".repeat(28)}!"\n---\n`)).toBeLessThan(1000);
  });

  it("TASK-009 AC-6 (PRD-001.R46): a tag or tag key with more than 30 combining marks in a row makes tags unknown, without folding it", () => {
    const marks = (count: number): string => "\u0315".repeat(count / 2) + "\u0300".repeat(count / 2);
    expect(read(`#a${marks(30)} #b\n`)).not.toBe("unknown");
    expect(read(`#a${marks(32)} #b\n`)).toBe("unknown");
    expect(read(`---\ntags: ["a${marks(32)}"]\n---\n`)).toBe("unknown");
    expect(read(`---\nta${marks(32)}gs: [x]\n---\n`)).toBe("unknown");
    expect(fastest(`#a${marks(48_000)}\n`)).toBeLessThan(1000);
  });

  it("TASK-009 AC-6 (PRD-001.R46): a tag with more than 30 underscores makes tags unknown", () => {
    expect(read(`#a${"_-".repeat(30)} #b\n`)).not.toBe("unknown");
    expect(read(`#a${"_-".repeat(31)} #b\n`)).toBe("unknown");
    expect(fastest(`#a${"_-".repeat(500_000)}\n`)).toBeLessThan(1000);
    expect(fastest(`${"#a_- ".repeat(200_000)}\n`)).toBeLessThan(1000);
  });

  it("TASK-009 AC-6: a 1 MiB note of escaped reference labels is read in under a second", () => {
    expect(fastest(`[${"\\a".repeat(500_000)}\n#a`)).toBeLessThan(1000);
  });
});

/** A deterministic generator of notes from `parts`, so a property test reads the same notes every run. */
function notes(seed: number, count: number, parts: readonly string[]): string[] {
  let state = seed >>> 0;
  const next = (): number => {
    state = (Math.imul(state ^ (state >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) / 4294967296;
  };
  const pick = (): string => parts[Math.floor(next() * parts.length)] ?? "";
  return Array.from({ length: count }, () => {
    // Lines of one to three parts, so a line is often a whole fence, marker or tag.
    const lines = Array.from({ length: 2 + Math.floor(next() * 8) }, () =>
      Array.from({ length: 1 + Math.floor(next() * 3) }, pick).join(""),
    );
    return lines.join("\n");
  });
}

describe("TASK-009 no dropped tag (Fable adversary 5, findings 1 to 3)", () => {
  it.each([
    ["a table row starting with a tilde fence", "a|b\n-|-\n~~~ c|d\n#x\n~~~"],
    ["a table row starting with a backtick fence", "a|b\n:-|-:\n``` e|f\n#x\n```"],
    ["a table row holding a comment marker", "a|b\n-|-\n%%|\n%%\n~~~\n#x\n~~~\n%%\n"],
    ["a math marker that is a lazy line of a list item", "- a\n$$\n\n$$\n~~~ $$\n#x\n~~~"],
  ])("TASK-009 AC-3 (PRD-001.R7): a tag a viewer reads after %s is never dropped", (_, text) => {
    expect(read(text)).toEqual({ sure: [], maybe: ["x"] });
  });

  it.each([
    ["frontmatter", "\uFEFF\uFEFF---\ntags: [x]\n---\n"],
    ["a fence", "\uFEFF\uFEFF~~~\n~~~\n#x\n~~~"],
    ["indented code", "\uFEFF\uFEFF    #x"],
  ])("TASK-009 AC-4 (PRD-001.R7): a second byte order mark before %s makes tags unknown", (_, text) => {
    expect(read(text)).toBe("unknown");
  });

  it("TASK-009 AC-1 (PRD-001.R7): every hash run a viewer's tag syntax could read is a sure or maybe tag", () => {
    const parts = [
      ...["#x", " #x", "#y", " #y ", "#x_", "_a", "__", "\n", "\n", "\n\n", " ", "    ", "\t", "- ", "> ", "1. ", "2. "],
      ...["~~~", "```", "~~~~", "`", "``", "[a]", "[a]:", "[^1]:", "](", ")", '"', "'", "<", ">", "\\", "[[", "]]"],
      ...["%%", "$$", "$", "<!--", "-->", "<div>", "<b c=\"", "---", "|", "-|-", "a|b", "# ", "*", "\r\n", "\uFEFF"],
      ...["\u00A0", "\f", "b", "c d", "#x_y", "_é", "é", "_\u0663", "#x__y_", "[ ] ", "$ $"],
    ];
    const missed: string[] = [];
    for (const note of notes(72, 20_000, parts)) {
      const found = bodyTags(note);
      if (found === undefined) continue;
      const read = new Set([...found.sure, ...found.maybe]);
      for (const match of note.matchAll(HASH_TAG)) {
        const tag = match[1] ?? "";
        // The tag and the part before each underscore, which may close emphasis (round 7, finding 1).
        const parts = [tag, ...Array.from(tag.matchAll(/_/gu), (under) => tag.slice(0, under.index))];
        for (const part of parts) if (part !== "" && !isDigits(part) && !read.has(part)) missed.push(`${JSON.stringify(note)}: ${part}`);
      }
    }
    expect(missed.slice(0, 5)).toEqual([]);
  });
});

describe("TASK-009 sure only where the scanner is proven (Fable adversary 5, findings 4 to 10)", () => {
  it.each([
    ["a table row holding a math marker", "a|b\n-|-\n$$|\n$$\n#x"],
    ["a math marker that is a lazy line of a list item", "- a\n$$\n\n$$\n#x"],
    ["a form feed after a list marker", "- \t\f #x"],
    ["a no-break space after a list marker", "-     \u00A0 #x"],
    ["a form feed in the parent item", "- \fa\n    -     #x"],
    ["an HTML block in a footnote", "[^1]: <div>\n#x"],
    ["a fence after a footnote's second label", "[^1]: [^2]: ~~~\n#x"],
    ["a definition label in a footnote", "[^1]: [a\n#x]: b"],
    ["a definition title in a footnote", "[^1]: [a]: b '\n#x'"],
    ["an angle destination in a footnote", "[^1]: [a]: <\n#x>"],
    ["a list item's fence ended by the next item", "- ~~~\n- a\n  ~~~\n#x"],
    ["a fence after an ordered marker other than 1.", "a\n2. ~~~\n   ~~~\n#x"],
    ["a fence after an ordered marker after a quote line", "> a\n2. ~~~\n   ~~~\n#x"],
    ["an open code span on a comment line", "`<!--\n-->\n#x\n`"],
    ["a straddled code span on a comment line", "*`*` <!--\n-->\n#x\n`"],
    ["an HTML attribute value holding >", 'a <b c=">\n#x">'],
    ["a quote marker after a tab gap", "1.\t> a\nb\n        #x"],
  ])("TASK-009 AC-3 (PRD-001.R7): a tag after %s is never sure", (_, text) => {
    expect(read(text)).toEqual({ sure: [], maybe: ["x"] });
  });

  it.each([
    ["a table", "a | b\n--|--\n"],
    ["a table whose delimiter row has no pipe", "| a\n-\n"],
    ["a footnote definition", "[^1]: note\n"],
    ["a link reference definition", "[a]: /url\n"],
    ["an HTML block", "<div>\n</div>\n"],
    ["an HTML comment", "a <!-- b -->\n"],
    ["inline HTML holding a quote", "a <span title='b'>c</span>\n"],
    ["a fence in a list item", "- a\n\n  ```\n  b\n  ```\n"],
    ["a fence after a lazy line", "> a\nb\n```\nc\n```\n"],
    ["a math block", "$$\na\n$$\n"],
    ["a percent comment", "%% a %%\n"],
    ["a tab after a list marker", "-\ta\n"],
    ["a no-break space after a quote marker", ">\u00A0a\n"],
  ])("TASK-009 AC-3 (PRD-001.R7): a note holding %s has no sure body tag", (_, text) => {
    expect(read(`#real\n\n${text}`)).toEqual({ sure: [], maybe: ["real"] });
    expect(read(`---\ntags: [declared]\n---\n#real\n\n${text}`)).toEqual({ sure: ["declared"], maybe: ["real"] });
  });

  it("TASK-009 AC-3 (PRD-001.R62): a note with none of those constructs keeps its sure tags", () => {
    const text = "# Title #h\n- item #l\n\t- nested #n\n> quote #q\n| cell #t |\n`code` and [a](b) #p\n\n```\nx\n```\n#after\n";
    expect(read(text)).toEqual({ sure: ["after", "h", "l", "n", "p", "q", "t"], maybe: [] });
  });
});

describe("TASK-009 frontmatter time (Fable adversary 5, finding 11)", () => {
  /** Distinct one- to three-letter keys, one per line, up to `limit` characters. */
  function keys(limit: number): string {
    const letters = Array.from("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ");
    let text = "";
    for (const a of ["", ...letters]) {
      for (const b of ["", ...letters]) {
        for (const c of letters) {
          const line = `${a}${b}${c}:\n`;
          if (text.length + line.length > limit) return text;
          text += line;
        }
      }
    }
    return text;
  }

  /** The fastest of three runs, in milliseconds. */
  function fastest(text: string): number {
    return Math.min(
      ...[0, 1, 2].map(() => {
        const started = performance.now();
        read(text);
        return performance.now() - started;
      }),
    );
  }

  it("TASK-009 AC-6: 64 KiB of distinct frontmatter keys is parsed in linear time", () => {
    expect(read(`---\n${keys(1000)}---\n#x\n`)).toEqual({ sure: ["x"], maybe: [] });
    // Four times the keys take at most about four times as long; a quadratic parse took nine times.
    const quarter = fastest(`---\n${keys(16_000)}---\n#x\n`);
    const whole = fastest(`---\n${keys(65_000)}---\n#x\n`);
    expect(whole).toBeLessThan(4 * quarter + 50);
    expect(whole).toBeLessThan(1000);
    expect(fastest(`---\n---x: 1\n${keys(64_000)}---\n#x\n`)).toBeLessThan(1000);
  });

  it("TASK-009 AC-4 (PRD-001.R62): a duplicate frontmatter key at any depth still makes tags unknown", () => {
    expect(read("---\na: 1\na: 2\n---\n#x\n")).toBe("unknown");
    expect(read("---\na:\n  b: 1\n  b: 2\n---\n#x\n")).toBe("unknown");
    expect(read("---\na: 1\n'a': 2\n---\n#x\n")).toBe("unknown");
    expect(read("---\na:\n  1: b\n  '1': c\n---\n#x\n")).toEqual({ sure: ["x"], maybe: [] });
  });
});

describe("TASK-009 variation selectors (Fable adversary 5, finding 12)", () => {
  it("TASK-009 AC-2 (PRD-001.R46): a tag holding a variation selector is maybe", () => {
    expect(read("#public\uFE0F\n")).toEqual({ sure: [], maybe: ["public"] });
    expect(read("---\ntags: [public\uFE0F]\n---\n")).toEqual({ sure: [], maybe: ["public"] });
  });
});

describe("TASK-009 tag alphabet (Codex review of 3d846fd, other checks)", () => {
  it("TASK-009 AC-2 (PRD-001.R62): a flag no selector can name gives no tag, and a tag nested above one stays maybe", () => {
    expect(read("#🇫🇷\n")).toEqual({ sure: [], maybe: [] });
    const flag = loadRules({
      principals: { alice: { issuer: ISSUER, email: "alice@example.com" } },
      rules: [{ id: "flag", files: { tag: ["🇫🇷"] }, deny: { alice: ["read"] } }],
    });
    expect(flag.ok).toBe(false);
    expect(refusing("#secret/🇫🇷\n")).toContain("secret");
  });
});

describe("TASK-009 round 7 (Codex review of 4fcf9b7)", () => {
  it.each([
    ["an opener", "_ #x_é"],
    ["an opener and a letter after it", "_a #x_ä"],
    ["an opener, before a non-ASCII digit", "_ #x_\u0663"],
    ["a strong opener", "__ #x_é"],
  ])("TASK-009 AC-3 (PRD-001.R7): an underscore before a non-ASCII character after %s may end the tag", (_, text) => {
    const [, tag = ""] = /#(\S+)/u.exec(text) ?? [];
    expect(read(text)).toEqual({ sure: [], maybe: ["x", tag].sort() });
  });

  it("TASK-009 AC-1 (PRD-001.R7): the part before any underscore is a candidate, whatever follows it", () => {
    expect(read("%%\n#x_y\n")).toEqual({ sure: [], maybe: ["x", "x_y"] });
    expect(read("%%\n#a_b__c\n")).toEqual({ sure: [], maybe: ["a", "a_b", "a_b_", "a_b__c"] });
  });

  it.each([
    ["multiline inline math after an even dollar count", "$ $\n#x\n$"],
    ["multiline inline math after a closed pair", "$a$ $ $\n#x\n$"],
    ["a form feed after a task box's gap", "- [ ]     \f #x"],
    ["a no-break space right after a task box", "- [ ]\u00A0    #x"],
    ["a form feed after an ordered task box", "1. [x]     \f #x"],
  ])("TASK-009 AC-3 (PRD-001.R7): a tag after %s is never sure", (_, text) => {
    expect(read(text)).toEqual({ sure: [], maybe: ["x"] });
  });

  it.each([
    ["an underscore after a non-ASCII character", "a é_b\n"],
    ["an underscore before a non-ASCII character", "a b_é\n"],
  ])("TASK-009 AC-3 (PRD-001.R7): a note holding %s has no sure body tag", (_, text) => {
    expect(read(`#real\n\n${text}`)).toEqual({ sure: [], maybe: ["real"] });
  });

  it.each([
    ["an invalid binary value", "a: !!binary x"],
    ["a valid binary value", "a: !!binary eA=="],
    ["a string tag on the tags value", "tags: !!str z"],
    ["a string tag on a key", "!!str k: b"],
  ])("TASK-009 AC-4 (PRD-001.R7): frontmatter holding %s leaves no declared tag sure", (_, line) => {
    const declared = line.startsWith("tags:") ? "" : "tags: [x]\n";
    const found = read(`---\n${declared}${line}\n---\n#b\n`);
    if (found === "unknown") throw new Error("tags unknown");
    expect(found.sure).toEqual(["b"]);
    expect(found.maybe.length).toBe(1);
  });

  /** The fastest of three runs, in milliseconds. */
  function fastest(text: string): number {
    return Math.min(
      ...[0, 1, 2].map(() => {
        const started = performance.now();
        read(text);
        return performance.now() - started;
      }),
    );
  }

  it("TASK-009 AC-6: frontmatter aliases are resolved in linear time; more than 100 make tags unknown", () => {
    const aliases = (pairs: number): string => `---\ntags: [t]\na: [${"&a x,*a,".repeat(pairs)}]\n---\n#x\n`;
    expect(read(aliases(100))).toEqual({ sure: ["t", "x"], maybe: [] });
    expect(read(aliases(101))).toBe("unknown");
    // Four times the aliases take at most about four times as long; resolving each against every earlier node took sixteen.
    const quarter = fastest(aliases(2000));
    const whole = fastest(aliases(8000));
    expect(whole).toBeLessThan(4 * quarter + 50);
    expect(whole).toBeLessThan(1000);
  });
});
