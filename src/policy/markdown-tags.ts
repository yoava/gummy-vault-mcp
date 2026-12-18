/**
 * Which inline #tags a viewer reads in a Markdown body (ADR-003, TASK-009).
 *
 * Each line is prose, code or maybe. Code is only the inside of a closed
 * top-level fenced code block, which Obsidian's tag search ignores. Maybe
 * is any line whose reading the sources leave open: inline code, comments,
 * HTML, math, links, reference definitions, a possible indented code
 * block, a fence inside a container. A tag is sure only in prose, after
 * a space, tab or line start, and ended by an ASCII character or the line
 * end; every other tag is maybe, so a selector over it is unknown and
 * every limit and deny using it matches (fail closed). Where the scanner
 * cannot tell where a construct ends, every later line is maybe.
 */
import { HASH_TAG, isDigits, isSureTagBody, unsurePrefix } from "./tags.js";

/** Raw tag bodies, without "#", not yet folded. */
export interface BodyTags {
  readonly sure: string[];
  readonly maybe: string[];
}

type LineClass = "prose" | "code" | "maybe";

interface Fence {
  readonly char: string;
  readonly length: number;
  /** Strict: spaces before the opener. Loose: the opener's prefix with list markers as spaces. */
  readonly indent: number;
  readonly prefix: string;
  readonly start: number;
}

/** A multi-line construct the scanner tracks outside fences; its lines are maybe. */
type Construct = "percent" | "math" | "comment" | "html" | "span";

const BLANK = /^[ \t]*$/u;
const HTML_START = /^<[A-Za-z/!?]/u;
const INLINE_HTML = /<[A-Za-z/!?]/u;
const RAW_HTML = /^<(pre|script|style|textarea)(?:[\s>]|$)/iu;
const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/u;
const BREAK_OR_UNDERLINE = /^(?:[-*_=][ \t]*)+$/u;
/**
 * A line that may be part of a link reference definition: its label's end,
 * or a label left open, where an escaped bracket does not close it.
 */
const REFERENCE_PART = /\]:|^\[(?:\\[^]|\\$|[^\]\\])*$/u;

/** Sure and maybe inline tag bodies of a note body (the text after frontmatter), each distinct. */
export function bodyTags(body: string): BodyTags {
  if (!body.includes("#")) return { sure: [], maybe: [] };
  const lines = body.split(/\r\n|\r|\n/u);
  const { classes, ranges } = classify(lines);
  // CommonMark ends a line at a lone CR; a viewer that does not would read other blocks.
  const loneCr = /\r(?!\n)/u.test(body);
  const sure = new Set<string>();
  const maybe = new Set<string>();
  /** Per distinct tag: whether its characters alone allow a sure reading. */
  const shape = new Map<string, boolean>();
  lines.forEach((line, i) => {
    const kind = classes[i];
    // Under the other line-ending reading a code line may be prose: its tags stay maybe.
    if (!line.includes("#") || (kind === "code" && !loneCr)) return;
    const unsure = mask(line.length, ranges.get(i) ?? []);
    for (const match of line.matchAll(HASH_TAG)) {
      const tag = match[1] ?? "";
      let sureShape = shape.get(tag);
      if (sureShape === undefined) {
        if (isDigits(tag)) continue;
        // A match holds only tag characters, so isSureTagBody reduces to these two tests.
        const prefix = unsurePrefix(tag);
        sureShape = prefix === undefined && !/^\p{N}+$/u.test(tag) && isSureTagBody(tag);
        shape.set(tag, sureShape);
        if (prefix !== undefined && prefix !== "") maybe.add(prefix);
      }
      const at = match.index;
      const end = at + 1 + tag.length;
      const before = at === 0 ? 32 : line.charCodeAt(at - 1);
      const certain =
        sureShape &&
        !loneCr &&
        kind === "prose" &&
        unsure[at] !== 1 &&
        (before === 32 || before === 9) &&
        (end >= line.length || sureEnd(line.charCodeAt(end)));
      (certain ? sure : maybe).add(tag);
    }
  });
  return { sure: [...sure], maybe: [...maybe] };
}

/** Space, tab and ASCII punctuation end a tag for every reader. */
function sureEnd(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
}

/** One byte per character, 1 inside any of `ranges`. */
function mask(length: number, ranges: readonly [number, number][]): Uint8Array {
  const marked = new Uint8Array(ranges.length === 0 ? 0 : length);
  for (const [from, to] of ranges) marked.fill(1, from, to);
  return marked;
}

/** Per line: its class, and for prose lines the character ranges that are maybe (code spans, link targets). */
function classify(lines: readonly string[]): { classes: LineClass[]; ranges: Map<number, [number, number][]> } {
  const classes: LineClass[] = [];
  const ranges = new Map<number, [number, number][]>();
  const open = new Set<Construct>();
  let strict: Fence | undefined;
  let loose: Fence | undefined;
  const state = { poisoned: false };
  let paragraph = false;
  const poison = (from: number): void => {
    state.poisoned = true;
    for (let j = from; j < classes.length; j++) {
      classes[j] = "maybe";
      ranges.delete(j);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    classes.push("maybe");
    if (state.poisoned) continue;
    if (strict === undefined && loose === undefined && BLANK.test(line)) {
      // A blank line holds no tag; it ends a paragraph, an HTML block and a code span.
      open.delete("span");
      open.delete("html");
      paragraph = false;
      continue;
    }
    if (strict !== undefined) {
      const indent = /^ */u.exec(line)?.[0].length ?? 0;
      if (!BLANK.test(line) && indent < strict.indent) {
        poison(strict.start);
        continue;
      }
      if (closes(line.replace(/^ {0,3}/u, ""), strict)) strict = undefined;
      else classes[i] = "code";
      paragraph = false;
      continue;
    }
    const stripped = stripContainers(line);
    const fenceLike = fenceRun(stripped);
    if (loose !== undefined) {
      paragraph = false;
      if (fenceLike !== undefined && closes(stripped, loose)) {
        if (fencePrefix(line, stripped) === loose.prefix) loose = undefined;
        else poison(i);
      } else if ([...markers(line)].some((kind) => kind !== "span")) {
        // Inside a fence these are code; if a viewer saw no fence they would open constructs.
        poison(i);
      }
      continue;
    }
    if (fenceLike !== undefined) {
      paragraph = false;
      if (open.size > 0) {
        poison(i);
        continue;
      }
      const { run, info } = fenceLike;
      let indent = 0;
      while (indent < 4 && line.charAt(indent) === " ") indent++;
      // Strict: at most three spaces, no container prefix, before the run.
      const topLevel = indent <= 3 && fenceRun(line.slice(indent)) !== undefined;
      // A backtick in a backtick fence's info string makes no fence in CommonMark; a viewer may still read one.
      if (topLevel && !(run.startsWith("`") && info.includes("`"))) {
        strict = { char: run.charAt(0), length: run.length, indent, prefix: "", start: i };
      } else {
        loose = { char: run.charAt(0), length: run.length, indent: 0, prefix: fencePrefix(line, stripped), start: i };
      }
      continue;
    }

    const found = [...markers(line)].filter((kind) => kind !== "span");
    const indented: boolean = indentedCode(line) && !paragraph;
    const spans = codeSpans(line);
    const wasOpen = open.size > 0;
    // A reference definition's destination and title may sit on the following lines.
    const reference = REFERENCE_PART.test(stripped);
    const htmlBlock = !wasOpen && found.includes("html");
    const ambiguous =
      (indented && found.length > 0) ||
      spans.spans.some(([from, to]) => /%%|\$\$|<!--/u.test(line.slice(from, to))) ||
      (wasOpen && found.some((kind) => !open.has(kind))) ||
      (!wasOpen && found.length > 1) ||
      !advance(line, stripped, open, htmlBlock);
    if (ambiguous) {
      poison(i);
      continue;
    }
    if ((spans.open || reference || carries(line)) && open.size === 0) open.add("span");
    // After a block that just closed (comment, math, HTML) an indented line may start code.
    paragraph = !wasOpen && found.length === 0 && !htmlBlock && !indented && paragraphLike(stripped);
    if (wasOpen || open.size > 0 || indented || htmlBlock || inlineUnsure(line)) continue;
    classes[i] = "prose";
    const inLine = [...spans.spans, ...linkTargets(line)];
    if (inLine.length > 0) ranges.set(i, inLine);
  }
  if (strict !== undefined && !state.poisoned) poison(strict.start);
  return { classes, ranges };
}

/** The state-changing markers on a line: `%%`, `$$`, HTML comment ends, an HTML block start, a backtick. */
function markers(line: string): Set<Construct> {
  const found = new Set<Construct>();
  if (line.includes("%%")) found.add("percent");
  if (line.includes("$$")) found.add("math");
  if (line.includes("<!--") || line.includes("-->")) found.add("comment");
  if (HTML_START.test(stripContainers(line)) && !stripContainers(line).startsWith("<!--")) found.add("html");
  if (line.includes("`")) found.add("span");
  return found;
}

/**
 * Updates the open constructs for one line; false when their order on the
 * line is ambiguous. `htmlBlock` opens an HTML block at this line.
 */
function advance(line: string, stripped: string, open: Set<Construct>, htmlBlock: boolean): boolean {
  if (open.has("span")) {
    if (BLANK.test(line)) open.delete("span");
    return !/%%|\$\$|<!--|-->/u.test(line);
  }
  if (open.has("html")) {
    if (BLANK.test(line)) open.delete("html");
    return true;
  }
  if (htmlBlock) {
    const raw = RAW_HTML.exec(stripped);
    // Raw-text and processing blocks may hold blank lines; their end is not tracked.
    if (raw !== null || /^<[?!]/u.test(stripped)) return false;
    open.add("html");
    return true;
  }
  if (odd(line, "%%")) toggle(open, "percent");
  if (odd(line, "$$")) toggle(open, "math");
  for (const match of line.matchAll(/<!--|-->/gu)) {
    if (match[0] === "<!--") open.add("comment");
    else open.delete("comment");
  }
  return true;
}

function odd(line: string, marker: string): boolean {
  return line.split(marker).length % 2 === 0;
}

function toggle(open: Set<Construct>, kind: Construct): void {
  if (open.has(kind)) open.delete(kind);
  else open.add(kind);
}

/** A line whose tags a viewer may not read: math, inline HTML, comments, an escaped backtick. */
function inlineUnsure(line: string): boolean {
  return line.includes("$") || line.includes("%%") || line.includes("-->") || INLINE_HTML.test(line) || line.includes("\\`");
}

/**
 * True when a line ends inside an inline construct that may continue on
 * the next line: an HTML tag, a link destination or title, a wikilink, or
 * `$` math.
 */
function carries(line: string): boolean {
  const count = (char: string): number => line.split(char).length - 1;
  let tag = -1;
  for (const match of line.matchAll(/<[A-Za-z/!?]/gu)) tag = match.index;
  return (
    line.lastIndexOf(">") < tag ||
    line.lastIndexOf("]]") < line.lastIndexOf("[[") ||
    count("$") % 2 === 1 ||
    destinationCarries(line)
  );
}

/**
 * True when a link destination or title may continue on the next line:
 * an unclosed `](`, or an uncertain one whose quotes, parentheses or angle
 * brackets do not balance up to the line end.
 */
function destinationCarries(line: string): boolean {
  const { ranges, uncertain } = destinations(line);
  if (ranges.some(([, to]) => to === line.length)) return uncertain < 0 || unbalanced(line.slice(uncertain));
  return false;
}

function unbalanced(tail: string): boolean {
  const count = (char: string): number => tail.split(char).length - 1;
  return count('"') % 2 === 1 || count("'") % 2 === 1 || count("(") > count(")") || count("<") > count(">");
}

/**
 * Link destinations: `](` to the next `)`. One holding a quote, `(`, `<`
 * or `\` may hold a title or bracket that the next `)` does not close, so
 * it runs to the line end and `uncertain` is its start (-1 when none).
 */
function destinations(line: string): { ranges: [number, number][]; uncertain: number } {
  const ranges: [number, number][] = [];
  let from = line.indexOf("](");
  while (from >= 0) {
    const end = line.indexOf(")", from + 2);
    if (end < 0) {
      ranges.push([from, line.length]);
      return { ranges, uncertain: -1 };
    }
    if (/["'(<\\]/u.test(line.slice(from + 2, end))) {
      ranges.push([from, line.length]);
      return { ranges, uncertain: from };
    }
    ranges.push([from, end + 1]);
    from = line.indexOf("](", end + 1);
  }
  return { ranges, uncertain: -1 };
}

/** Wikilinks and link destinations, unclosed or uncertain ones to the line end. */
function linkTargets(line: string): [number, number][] {
  const found: [number, number][] = [];
  let from = line.indexOf("[[");
  while (from >= 0) {
    const end = line.indexOf("]]", from + 2);
    const to = end < 0 ? line.length : end + 2;
    found.push([from, to]);
    from = line.indexOf("[[", to);
  }
  return [...found, ...destinations(line).ranges];
}

/** CommonMark code spans on one line: a backtick run closed by the next run of the same length. */
function codeSpans(line: string): { spans: [number, number][]; open: boolean; tail: number } {
  const runs: { start: number; length: number }[] = [];
  for (const match of line.matchAll(/`+/gu)) runs.push({ start: match.index, length: match[0].length });
  const next: (number | undefined)[] = new Array<number | undefined>(runs.length);
  const seen = new Map<number, number>();
  for (let j = runs.length - 1; j >= 0; j--) {
    const run = runs[j];
    if (run === undefined) continue;
    next[j] = seen.get(run.length);
    seen.set(run.length, j);
  }
  const spans: [number, number][] = [];
  let j = 0;
  while (j < runs.length) {
    const run = runs[j];
    const close = next[j];
    if (run === undefined) break;
    const closing = close === undefined ? undefined : runs[close];
    // An unclosed run may close on a later line of the same paragraph.
    if (closing === undefined || close === undefined) return { spans, open: true, tail: run.start };
    spans.push([run.start, closing.start + closing.length]);
    j = close + 1;
  }
  return { spans, open: false, tail: line.length };
}

/** True when `text` (prefix removed) closes `fence`: its character, at least as long, nothing after. */
function closes(text: string, fence: Fence): boolean {
  const match = fenceRun(text);
  return match !== undefined && match.run.charAt(0) === fence.char && match.run.length >= fence.length && BLANK.test(match.info);
}

/**
 * A run of three or more backticks or tildes at the start of `text`, and
 * the rest of the line; a scan, since a regex over the rest of the line
 * backtracks on a character `.` does not match (U+2028).
 */
function fenceRun(text: string): { run: string; info: string } | undefined {
  const char = text.charAt(0);
  if (char !== "`" && char !== "~") return undefined;
  let end = 1;
  while (text.charAt(end) === char) end++;
  return end < 3 ? undefined : { run: text.slice(0, end), info: text.slice(end) };
}

/** Block quote markers, list markers and whitespace before a line's content. */
function stripContainers(line: string): string {
  let at = 0;
  for (;;) {
    while (line[at] === " " || line[at] === "\t") at++;
    if (line[at] === ">") {
      at++;
      continue;
    }
    const marker = /^(?:[-+*]|[0-9]{1,9}[.)])(?=[ \t]|$)/u.exec(line.slice(at, at + 11));
    if (marker === null) return line.slice(at);
    at += marker[0].length;
  }
}

/** A fence line's prefix with list markers as spaces, so an item's opener and its closer compare equal. */
function fencePrefix(line: string, stripped: string): string {
  return line.slice(0, line.length - stripped.length).replace(/[-+*.)0-9]/gu, " ");
}

const QUOTE_MARKER = / {0,3}> ?/uy;
const LIST_MARKER = / {0,3}(?:[-+*]|[0-9]{1,9}[.)])([ \t]+)(?=\S)/uy;

/**
 * A line a viewer may read as indented code: four columns after block
 * quote markers, or five (or a tab) after a list marker, at any nesting.
 */
function indentedCode(line: string): boolean {
  let at = 0;
  for (;;) {
    QUOTE_MARKER.lastIndex = at;
    const quote = QUOTE_MARKER.exec(line);
    if (quote !== null) {
      at += quote[0].length;
      continue;
    }
    if (columns(line.slice(at, at + 4)) >= 4) return true;
    LIST_MARKER.lastIndex = at;
    const item = LIST_MARKER.exec(line);
    if (item === null) return false;
    const gap = item[1] ?? "";
    if (gap.includes("\t") || gap.length >= 5) return true;
    at += item[0].length;
  }
}

/** Leading whitespace width, a tab reaching the next multiple of four. */
function columns(text: string): number {
  let width = 0;
  for (const char of text) {
    if (char === " ") width++;
    else if (char === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

/** A line after which an indented line continues a paragraph or list item rather than starting code. */
function paragraphLike(stripped: string): boolean {
  return (
    !BLANK.test(stripped) &&
    !ATX_HEADING.test(stripped) &&
    !BREAK_OR_UNDERLINE.test(stripped) &&
    !stripped.includes("|") &&
    !HTML_START.test(stripped)
  );
}
