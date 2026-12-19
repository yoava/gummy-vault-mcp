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
 *
 * Guarantee: no dropped tag. A separate pass reads every "#" run in the
 * body, ignoring context; each one the scanner does not call sure is maybe,
 * so a misread construct can make a tag maybe but never absent.
 *
 * Guarantee: sure only where the scanner is proven. A note holding any
 * construct the reviews kept finding misreads in (`unproven`) has no sure
 * body tag.
 */
import { HASH_TAG, isDigits, isSureTagBody, unsurePrefix } from "./tags.js";

/** Raw tag bodies, without "#", not yet folded. */
export interface BodyTags {
  readonly sure: string[];
  readonly maybe: string[];
}

type LineClass = "prose" | "code" | "maybe";

/**
 * The most underscore runs in one tag that may close emphasis; each adds a
 * maybe prefix, so more would cost quadratic time (AC-6) and make tags
 * unknown.
 */
export const MAX_EMPHASIS_ENDS = 30;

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
 * Where a link reference definition stands after a line: inside its label,
 * waiting for its destination or a title, inside an angle-bracket
 * destination, or inside a title ended by `close`. Obsidian lets each part follow after empty lines.
 */
type Reference =
  | { readonly part: "label" }
  | { readonly part: "destination" }
  | { readonly part: "angle" }
  | { readonly part: "title?" }
  | { readonly part: "title"; readonly close: string };

/**
 * Sure and maybe inline tag bodies of a note body (the text after
 * frontmatter), each distinct; undefined when a tag has more than
 * MAX_EMPHASIS_ENDS possible ends.
 */
export function bodyTags(body: string): BodyTags | undefined {
  if (!body.includes("#")) return { sure: [], maybe: [] };
  const lines = body.split(/\r\n|\r|\n/u);
  const candidates = tagCandidates(body, lines);
  if (candidates === undefined) return undefined;
  // The candidates hold every tag and part the scanner would give: without a sure reading, they are the answer.
  if (unproven(body, lines) !== undefined) return { sure: [], maybe: candidates };
  const scanned = scanTags(body, lines);
  if (scanned === undefined) return undefined;
  const sure = new Set(scanned.sure);
  const maybe = new Set(scanned.maybe);
  for (const tag of candidates) if (!sure.has(tag)) maybe.add(tag);
  return { sure: [...sure], maybe: [...maybe] };
}

/**
 * Every tag a viewer's tag syntax could read in `body`, wherever it sits:
 * each "#" run's tag characters and each shorter tag a viewer may end it
 * at. Undefined when a tag has more than MAX_EMPHASIS_ENDS possible ends.
 */
function tagCandidates(body: string, lines: readonly string[]): string[] | undefined {
  const found = new Set<string>();
  /** Per distinct tag, without and with a double underscore before it: already read. */
  const seen = [new Set<string>(), new Set<string>()] as const;
  /** Whether a double underscore came since the last empty line, which ends every paragraph. */
  let strongSeen = false;
  // Most notes hold no double underscore: read them whole.
  for (const line of body.includes("__") ? lines : [body]) {
    const strongBefore = strongSeen;
    const firstStrong = line.indexOf("__");
    strongSeen = line === "" ? false : strongSeen || firstStrong >= 0;
    if (!line.includes("#")) continue;
    for (const match of line.matchAll(HASH_TAG)) {
      const tag = match[1] ?? "";
      const strong = strongBefore || (firstStrong >= 0 && firstStrong < match.index);
      const done = seen[strong ? 1 : 0];
      if (done.has(tag)) continue;
      done.add(tag);
      const ends = emphasisEnds(tag, strong);
      if (ends === undefined) return undefined;
      for (const part of [tag, unsurePrefix(tag), ...ends]) if (part !== undefined && part !== "" && !isDigits(part)) found.add(part);
    }
  }
  return [...found];
}

/** Whitespace other than a space or tab, which some readers take for a blank and Obsidian does not. */
const ODD_SPACE = /[^\S \t]|[\u0085\u200B]/u;
/** A line made only of table delimiter row characters, container markers and whitespace. */
const DELIMITER_ROW = /^[-|:>+*.)0-9\s\u0085\u200B]*$/u;

/**
 * The first construct in `lines` whose reading the scanner is not proven
 * on (TASK-009 guarantee 2), undefined when there is none: a table
 * delimiter row, a footnote or link reference definition, an HTML block,
 * an HTML comment, inline HTML with a quote after it before an empty line,
 * a fence in a list item or, with no quote marker, right after a container
 * line, `$$`, `%%`, and a tab or odd whitespace after a list or quote
 * marker. Context is ignored: a construct inside code counts too.
 */
function unproven(body: string, lines: readonly string[]): string | undefined {
  if (body.includes("$$")) return "math";
  if (body.includes("%%")) return "percent comment";
  if (body.includes("<!--")) return "HTML comment";
  let listEver = false;
  let containerSinceBlank = false;
  let previousBlank = true;
  let htmlOpen = false;
  let previousPipe = false;
  for (const line of lines) {
    if (line === "") {
      containerSinceBlank = false;
      previousBlank = true;
      htmlOpen = false;
      previousPipe = false;
      continue;
    }
    const pipe = line.includes("|");
    if ((pipe || previousPipe) && line.includes("-") && DELIMITER_ROW.test(line)) return "table";
    previousPipe = pipe;
    const tag = line.includes("<") ? line.search(INLINE_HTML) : -1;
    if ((htmlOpen || tag >= 0) && /["']/u.test(htmlOpen ? line : line.slice(tag))) return "inline HTML with a quote";
    htmlOpen ||= tag >= 0;
    // A line opening with none of these starts no container, definition, HTML block or fence.
    if (!/^[ \t>\-+*0-9[<`~]/u.test(line)) {
      previousBlank = false;
      continue;
    }
    const prefix = containerPrefix(line);
    if (prefix.odd !== undefined) return prefix.odd;
    // Without a tab or odd whitespace, stripContainers stops where containerPrefix does, or at a task box's "[".
    const stripped = prefix.end < line.length && "[<`~".includes(line.charAt(prefix.end)) ? stripContainers(line) : "";
    if (stripped.startsWith("[^")) return "footnote definition";
    if (referenceStart(stripped) !== undefined) return "reference definition";
    if (HTML_START.test(stripped)) return "HTML block";
    const blank = BLANK.test(line);
    if (fenceRun(stripped) !== undefined) {
      const lead = line.slice(0, line.length - stripped.length);
      // A fence with no marker of its own right after a container line: Obsidian may read it as a lazy line.
      const lazy = !prefix.quoted && !previousBlank && containerSinceBlank;
      if (prefix.listed || (listEver && /^[ \t]/u.test(lead)) || lazy) {
        return "fence in a list item or after a container line";
      }
    }
    listEver ||= prefix.listed;
    containerSinceBlank = blank ? false : containerSinceBlank || prefix.listed || prefix.quoted;
    previousBlank = blank;
  }
  return undefined;
}

/**
 * The container markers at a line's start: whether a list or quote marker
 * is among them, a tab or odd whitespace after one (`odd`, naming it), and
 * where they end. Indentation before the first marker may hold tabs.
 */
function containerPrefix(line: string): { listed: boolean; quoted: boolean; odd: string | undefined; end: number } {
  let at = 0;
  let listed = false;
  let quoted = false;
  while (line[at] === " " || line[at] === "\t") at++;
  for (;;) {
    const char = line.charAt(at);
    if (char === ">") {
      quoted = true;
      at++;
    } else if ((char === "-" || char === "+" || char === "*") && (line.charAt(at + 1) === " " || at + 1 === line.length)) {
      listed = true;
      at++;
    } else {
      PREFIX_MARKER.lastIndex = at;
      if (!PREFIX_MARKER.test(line)) return { listed, quoted, odd: undefined, end: at };
      listed = true;
      at = PREFIX_MARKER.lastIndex;
    }
    for (; at < line.length; at++) {
      const next = line.charAt(at);
      if (next === " ") continue;
      if (next === "\t") return { listed, quoted, odd: "tab in a container prefix", end: at };
      if (ODD_SPACE.test(next)) return { listed, quoted, odd: "odd whitespace after a container marker", end: at };
      break;
    }
  }
}

/** A list marker followed by whitespace of any kind or the line end. */
const PREFIX_MARKER = /(?:[-+*]|[0-9]{1,9}[.)])(?=\s|[\u0085\u200B]|$)/uy;

/** The line scanner's sure and maybe tags; undefined as for bodyTags. */
function scanTags(body: string, lines: readonly string[]): BodyTags | undefined {
  const { classes, ranges } = classify(lines);
  // CommonMark ends a line at a lone CR; a viewer that does not would read other blocks.
  const loneCr = /\r(?!\n)/u.test(body);
  const sure = new Set<string>();
  const maybe = new Set<string>();
  /** Per distinct tag, without and with a double underscore before it: whether its characters allow a sure reading. */
  const shapes = [new Map<string, boolean>(), new Map<string, boolean>()] as const;
  // Most notes hold no double underscore: skip looking for one line by line.
  const anyStrong = body.includes("__");
  /** Whether a run of two or more underscores came since the last empty line. */
  let strongSeen = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const kind = classes[i];
    const strongBefore = strongSeen;
    const firstStrong = anyStrong ? line.indexOf("__") : -1;
    strongSeen = line === "" ? false : strongSeen || firstStrong >= 0;
    // Under the other line-ending reading a code line may be prose: its tags stay maybe.
    if (!line.includes("#") || (kind === "code" && !loneCr)) continue;
    const unsure = mask(line.length, ranges.get(i) ?? []);
    for (const match of line.matchAll(HASH_TAG)) {
      const tag = match[1] ?? "";
      // Obsidian may close a strong run opened before the tag at any double underscore in it.
      const strong = strongBefore || (firstStrong >= 0 && firstStrong < match.index);
      const shape = shapes[strong ? 1 : 0];
      let sureShape = shape.get(tag);
      if (sureShape === undefined) {
        if (isDigits(tag)) continue;
        // A match holds only tag characters, so isSureTagBody reduces to these two tests.
        const prefix = unsurePrefix(tag);
        const emphasis = emphasisEnds(tag, strong);
        if (emphasis === undefined) return undefined;
        sureShape = prefix === undefined && emphasis.length === 0 && !/^\p{N}+$/u.test(tag) && isSureTagBody(tag);
        shape.set(tag, sureShape);
        for (const part of [prefix, ...emphasis]) if (part !== undefined && part !== "" && !isDigits(part)) maybe.add(part);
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
  }
  return { sure: [...sure], maybe: [...maybe] };
}

/**
 * The prefixes of a tag that end at an underscore run that may close
 * emphasis: one at the tag's end or before a character that is no letter,
 * number or mark (CommonMark's right-flanking run). Obsidian then ends the
 * tag before the run (`_a #x_` tags `x`). With `strong` (a double
 * underscore came before the tag in its paragraph) Obsidian may also end
 * it inside any run of two or more, before its last two (`__ #x___a` tags
 * `x_`). Undefined past MAX_EMPHASIS_ENDS.
 */
function emphasisEnds(tag: string, strong: boolean): string[] | undefined {
  const ends: string[] = [];
  let at = tag.indexOf("_");
  while (at >= 0) {
    let end = at;
    while (tag.charAt(end) === "_") end++;
    const next = tag.codePointAt(end);
    const flanking = next === undefined || !/[\p{L}\p{N}\p{M}]/u.test(String.fromCodePoint(next));
    const last = strong && end - at >= 2 ? end - 2 : flanking ? at : at - 1;
    for (let cut = at; cut <= last; cut++) {
      if (ends.length === MAX_EMPHASIS_ENDS) return undefined;
      ends.push(tag.slice(0, cut));
    }
    at = tag.indexOf("_", end);
  }
  return ends;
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
  /**
   * Whether a block quote marker came since the last blank line: Obsidian reads an indented line as code
   * after a quote line and any lazy lines after it.
   */
  let quoteSeen = false;
  /** Whether a list marker came before: list items continue past empty lines, so it never resets. */
  let listSeen = false;
  /** The content column of the last list item seen. */
  let itemContent = -1;
  /** Whether a delimiter that may open an inline construct came since the last empty line. */
  let openerSeen = false;
  let reference: Reference | undefined;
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
    // Every line, whichever branch reads it: a list marker in a fence or definition line still opens an item.
    const listBefore = listSeen;
    const quoteBefore = quoteSeen;
    const contentBefore = itemContent;
    const openerBefore = openerSeen;
    if (!openerSeen && line !== "") openerSeen = INLINE_OPENER.test(line);
    const containers = indentedCode(line);
    listSeen ||= containers.listed;
    quoteSeen ||= containers.quoted;
    if (containers.listed) itemContent = containers.content;
    if (reference !== undefined) {
      const step = referenceStep(reference, line);
      reference = step.next;
      if (step.part) {
        // Its lines are maybe; a fence, block marker, open code span or carry in them may open a construct
        // for a reader that sees no definition.
        const opens =
          fenceRun(stripContainers(line)) !== undefined ||
          fenceAfterLabel(line) ||
          [...markers(line)].some((kind) => kind !== "span") ||
          spanMayStayOpen(line, openerBefore) ||
          carries(line);
        if (opens) poison(i);
        // An empty line still ends a carried inline construct.
        if (line === "") open.delete("span");
        paragraph = false;
        continue;
      }
      // A definition a reader finds invalid is a paragraph, which a reader may continue over a fence line.
      if (fenceRun(stripContainers(line)) !== undefined) {
        poison(i);
        continue;
      }
    }
    if (strict === undefined && loose === undefined && BLANK.test(line)) {
      // A blank line holds no tag and ends a paragraph. Only an empty line ends an HTML block or a
      // construct carried to the next line: Obsidian continues both past a line of spaces or tabs.
      if (line === "") {
        open.delete("span");
        open.delete("html");
      }
      paragraph = false;
      quoteSeen = false;
      if (line === "") openerSeen = false;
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
        // A list marker before the run starts a new item, whose fence the run opens.
        const listed = /[-+*.)]/u.test(line.slice(0, line.length - stripped.length));
        if (fencePrefix(line, stripped) === loose.prefix && !listed) loose = undefined;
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
      // A backtick in a backtick fence's info string makes no fence in CommonMark, so a later run opens
      // one there; a viewer may still read a fence here, and the two readings never meet again.
      if (run.startsWith("`") && info.includes("`")) {
        poison(i);
        continue;
      }
      if (topLevel) {
        strict = { char: run.charAt(0), length: run.length, indent, prefix: "", start: i };
      } else {
        loose = { char: run.charAt(0), length: run.length, indent: 0, prefix: fencePrefix(line, stripped), start: i };
      }
      continue;
    }

    const found = [...markers(line)].filter((kind) => kind !== "span");
    const code = containers;
    // Indentation alone cannot interrupt a paragraph, but a list item or quote marker on the line can,
    // and Obsidian reads an indented line after a quote line and its lazy lines as code.
    const shortOfItem = code.block && code.indent < contentBefore;
    const indented: boolean =
      code.code && (!paragraph || code.marker || quoteBefore || (listBefore && (code.nested || shortOfItem)));
    const spans = codeSpans(line);
    const spanOpen = spanMayStayOpen(line, openerBefore, spans);
    const wasOpen = open.size > 0;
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
    // A carried inline construct may have ended before this line (a heading underline ends a paragraph).
    const definition = [...open].every((kind) => kind === "span") ? referenceStart(stripped) : undefined;
    if (definition !== undefined) {
      // A reader that sees no definition reads the line as paragraph text, where a code span or link may go on.
      if (spanOpen || carries(line) || fenceAfterLabel(stripped)) {
        poison(i);
        continue;
      }
      reference = definition.next;
      paragraph = false;
      continue;
    }
    if ((spanOpen || carries(line)) && open.size === 0) open.add("span");
    // After a block that just closed (comment, math, HTML) an indented line may start code.
    paragraph = !wasOpen && found.length === 0 && !htmlBlock && !indented && paragraphLike(stripped);
    if (wasOpen || open.size > 0 || indented || htmlBlock || inlineUnsure(line)) continue;
    classes[i] = "prose";
    const inLine = [...spans.spans, ...linkTargets(line), ...calloutType(line, stripped)];
    if (inLine.length > 0) ranges.set(i, inLine);
  }
  if (strict !== undefined && !state.poisoned) poison(strict.start);
  return { classes, ranges };
}

/**
 * A line starting a link reference definition, `[` then a label, and what
 * of it may follow (`next` undefined when it ends on this line); undefined
 * when the line starts none. A line starting with `[` that holds `]:` or
 * leaves its label open counts, even where a reader would see a paragraph.
 */
function referenceStart(stripped: string): { next: Reference | undefined } | undefined {
  if (!stripped.startsWith("[")) return undefined;
  const end = unescaped(stripped, "]", 1);
  if (end < 0) return { next: { part: "label" } };
  const colon = stripped.indexOf("]:");
  return colon < 0 ? undefined : { next: afterColon(stripped.slice(colon + 2)) };
}

/** Whether a fence, in or out of containers, follows a label's `]:`: a footnote's content, where Obsidian opens a code block. */
function fenceAfterLabel(line: string): boolean {
  const colon = line.indexOf("]:");
  return colon >= 0 && fenceRun(stripContainers(line.slice(colon + 2).trimStart())) !== undefined;
}

/** One line read while a definition may go on: whether it is part of it, and what may follow. */
function referenceStep(reference: Reference, line: string): { part: boolean; next: Reference | undefined } {
  const text = line.trimStart();
  switch (reference.part) {
    case "label": {
      const end = unescaped(line, "]", 0);
      if (end < 0) return { part: true, next: reference };
      return { part: true, next: line.charAt(end + 1) === ":" ? afterColon(line.slice(end + 2)) : undefined };
    }
    case "destination":
      return { part: true, next: text === "" ? reference : afterColon(text) };
    case "angle": {
      const end = unescaped(line, ">", 0);
      return { part: true, next: end < 0 ? reference : afterDestination(line.slice(end + 1).trimStart()) };
    }
    case "title?":
      if (text === "") return { part: true, next: reference };
      return /^["'(]/u.test(text) ? { part: true, next: afterDestination(text) } : { part: false, next: undefined };
    case "title":
      // An empty line breaks the title, and with it the definition.
      if (line === "") return { part: true, next: undefined };
      return { part: true, next: unescaped(line, reference.close, 0) < 0 ? reference : undefined };
  }
}

/** What of a definition may follow the text after its `]:`. */
function afterColon(rest: string): Reference | undefined {
  const text = rest.trimStart();
  if (text === "") return { part: "destination" };
  // Obsidian runs an angle-bracket destination across lines, empty ones too, to its `>`.
  if (text.startsWith("<") && unescaped(text, ">", 1) < 0) return { part: "angle" };
  const end = text.startsWith("<") ? unescaped(text, ">", 1) + 1 : text.search(/[ \t]/u);
  return end <= 0 ? { part: "title?" } : afterDestination(text.slice(end).trimStart());
}

/** What of a definition may follow the text after its destination. */
function afterDestination(rest: string): Reference | undefined {
  if (rest === "") return { part: "title?" };
  const open = rest.charAt(0);
  if (open !== '"' && open !== "'" && open !== "(") return undefined;
  const close = open === "(" ? ")" : open;
  return unescaped(rest, close, 1) < 0 ? { part: "title", close } : undefined;
}

/** The index of the first `char` at or after `from` that no backslash escapes; -1 when none. */
function unescaped(text: string, char: string, from: number): number {
  let escaped = false;
  for (let at = from; at < text.length; at++) {
    const here = text.charAt(at);
    if (escaped) escaped = false;
    else if (here === "\\") escaped = true;
    else if (here === char) return at;
  }
  return -1;
}

/** The state-changing markers on a line: `%%`, `$$`, HTML comment ends, an HTML block start, a backtick. */
function markers(line: string): Set<Construct> {
  const found = new Set<Construct>();
  if (line.includes("%%")) found.add("percent");
  if (line.includes("$$")) found.add("math");
  if (line.includes("<!--") || line.includes("-->")) found.add("comment");
  if (line.includes("<")) {
    const stripped = stripContainers(line);
    if (HTML_START.test(stripped) && !stripped.startsWith("<!--")) found.add("html");
  }
  if (line.includes("`")) found.add("span");
  return found;
}

/**
 * Updates the open constructs for one line; false when their order on the
 * line is ambiguous. `htmlBlock` opens an HTML block at this line.
 */
function advance(line: string, stripped: string, open: Set<Construct>, htmlBlock: boolean): boolean {
  if (open.has("span")) return !/%%|\$\$|<!--|-->/u.test(line);
  // Raw-text and processing blocks may hold blank lines; their end is not tracked. One may start inside
  // an HTML block whose start a reader does not see (an incomplete tag).
  const raw = RAW_HTML.test(stripped) || /^<[?!]/u.test(stripped);
  if (open.has("html")) return !raw;
  if (htmlBlock) {
    if (raw) return false;
    open.add("html");
    return true;
  }
  if (!block(line, open, "%%", "percent") || !block(line, open, "$$", "math")) return false;
  for (const match of line.matchAll(/<!--|-->/gu)) {
    if (match[0] === "<!--") open.add("comment");
    else open.delete("comment");
  }
  return true;
}

/** A line holding only a block marker, after at most three spaces and no container. */
const MARKER_LINE = { "%%": /^ {0,3}%%[ \t]*$/u, "$$": /^ {0,3}\$\$[ \t]*$/u } as const;
/** A line where a block of the marker opens for every reader: the marker first, after at most three spaces. */
const BLOCK_START = { "%%": /^ {0,3}%%/u, "$$": /^ {0,3}\$\$/u } as const;

/**
 * Updates an open `%%` comment or `$$` math block for one line; false when
 * Obsidian may read the line's markers otherwise. A run of three or more
 * marker characters pairs ambiguously. A block closes only at a line
 * holding just its marker; a block opens only at a line starting with its
 * one marker, outside containers (Obsidian opens no math at `x$$`, one at
 * `$$$$`, and no comment at `a%%` or `- %%`). Pairs outside a block are
 * inline.
 */
function block(line: string, open: Set<Construct>, marker: "%%" | "$$", kind: Construct): boolean {
  if (!line.includes(marker)) return true;
  const count = line.split(marker).length - 1;
  if (count === 0) return true;
  if (line.includes(marker + marker.charAt(0))) return false;
  if (open.has(kind)) {
    open.delete(kind);
    return MARKER_LINE[marker].test(line);
  }
  if (count % 2 === 0) return true;
  open.add(kind);
  return count === 1 && BLOCK_START[marker].test(line);
}

/** A line whose tags a viewer may not read: math, inline HTML, comments, an escaped backtick. */
function inlineUnsure(line: string): boolean {
  return line.includes("$") || line.includes("%%") || line.includes("-->") || INLINE_HTML.test(line) || line.includes("\\`");
}

/**
 * True when a line ends inside an inline construct that may continue on
 * the next line: an HTML tag, a link destination or title, a wikilink, an
 * image's text or reference label, `$` math, or a code span that an
 * escaped backtick leaves open for a reader that honors the escape.
 */
function carries(line: string): boolean {
  const count = (char: string): number => line.split(char).length - 1;
  let tag = -1;
  if (line.includes("<")) for (const match of line.matchAll(/<[A-Za-z/!?]/gu)) tag = match.index;
  return (
    line.lastIndexOf(">") < tag ||
    line.lastIndexOf("]]") < line.lastIndexOf("[[") ||
    // An escaped `$` opens no math, so it can leave another unpaired.
    (line.includes("$") && (count("$") % 2 === 1 || line.includes("\\$"))) ||
    destinations(line).open ||
    labels(line).open ||
    line.includes("\\`")
  );
}

/**
 * Link destinations: `](` to the next `)`. One holding a quote, `(`, `<`
 * or `\` may hold a title or bracket that the next `)` does not close, so
 * like an unclosed one it runs to the line end and `open` is true: the
 * next line may continue it. Quote and bracket counts cannot tell (a quote
 * in the destination, an escaped quote in the title).
 */
function destinations(line: string): { ranges: [number, number][]; open: boolean } {
  const ranges: [number, number][] = [];
  let from = line.indexOf("](");
  while (from >= 0) {
    const end = line.indexOf(")", from + 2);
    if (end < 0 || /["'(<\\]/u.test(line.slice(from + 2, end))) {
      ranges.push([from, line.length]);
      return { ranges, open: true };
    }
    ranges.push([from, end + 1]);
    from = line.indexOf("](", end + 1);
  }
  return { ranges, open: false };
}

/** A callout's type, `[!` to its `]` (or the line end) after the line's containers: Obsidian reads no tag there. */
function calloutType(line: string, stripped: string): [number, number][] {
  if (!stripped.startsWith("[!")) return [];
  const from = line.length - stripped.length;
  const end = line.indexOf("]", from + 2);
  return [[from, end < 0 ? line.length : end + 1]];
}

/** Wikilinks, link destinations, image texts and reference labels, unclosed, empty or uncertain ones to the line end. */
function linkTargets(line: string): [number, number][] {
  const found: [number, number][] = [];
  let from = line.indexOf("[[");
  while (from >= 0) {
    const end = line.indexOf("]]", from + 2);
    // Obsidian reads no link in `[[]]` and may pair its `[[` with a later `]]`; so may a `[[` inside.
    const nested = line.indexOf("[[", from + 2);
    const to = end < 0 || end === from + 2 || (nested >= 0 && nested < end) ? line.length : end + 2;
    found.push([from, to]);
    from = line.indexOf("[[", to);
  }
  return [...found, ...destinations(line).ranges, ...labels(line).ranges];
}

/**
 * Image texts and reference link labels: `![` or `][` to its matching
 * `]`, nested brackets balanced and escaped ones skipped. Obsidian reads
 * no tag in them; one left open runs to the line end and `open` is true.
 */
function labels(line: string): { ranges: [number, number][]; open: boolean } {
  const ranges: [number, number][] = [];
  let start = line.indexOf("[", 1);
  while (start >= 0) {
    const before = line.charAt(start - 1);
    if (before !== "!" && before !== "]") {
      start = line.indexOf("[", start + 1);
      continue;
    }
    let depth = 0;
    let end = start;
    for (; end < line.length; end++) {
      const char = line.charAt(end);
      if (char === "\\") end++;
      else if (char === "[") depth++;
      else if (char === "]" && --depth === 0) break;
    }
    if (end >= line.length) {
      ranges.push([start, line.length]);
      return { ranges, open: true };
    }
    ranges.push([start, end + 1]);
    start = line.indexOf("[", end + 1);
  }
  return { ranges, open: false };
}

/** A delimiter that may open an inline construct: emphasis, highlight, strikethrough, link, math, HTML or comment. */
const INLINE_OPENER = /[*_~[($<]|==/u;
/** A delimiter that may close one, an HTML attribute quote included. */
const INLINE_CLOSER = /[*_~\])$>"']|==/u;

/** Whether a code span on the line may run on to the next line: left open, or straddled by a delimiter. */
function spanMayStayOpen(line: string, openerBefore: boolean, spans = codeSpans(line)): boolean {
  return spans.open || straddled(line, spans.spans, openerBefore);
}

/**
 * Whether a code span on the line may not close for Obsidian, which lets a
 * construct opened before the span end inside it: the span's closing run is
 * then literal and its opening run pairs with a later backtick. True when a
 * delimiter that may open one comes before a span (earlier in the
 * paragraph, or on the line) and the span holds one that may close it.
 */
function straddled(line: string, spans: readonly (readonly [number, number])[], openerBefore: boolean): boolean {
  if (spans.length === 0) return false;
  const first = line.search(INLINE_OPENER);
  return spans.some(
    ([from, to]) => (openerBefore || (first >= 0 && first < from)) && INLINE_CLOSER.test(line.slice(from, to)),
  );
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
    const char = line.charAt(at);
    if (char === ">") {
      at++;
      continue;
    }
    if (char !== "-" && char !== "+" && char !== "*" && (char < "0" || char > "9")) return line.slice(at);
    // A list marker, and a task box after it, which Obsidian reads as part of the item's start.
    const marker = /^(?:[-+*]|[0-9]{1,9}[.)])(?:[ \t]+\[[^\]]\](?=[ \t]|$))?(?=[ \t]|$)/u.exec(line.slice(at, at + 15));
    if (marker === null) return line.slice(at);
    at += marker[0].length;
  }
}

/** A fence line's prefix with list markers as spaces, so an item's opener and its closer compare equal. */
function fencePrefix(line: string, stripped: string): string {
  return line.slice(0, line.length - stripped.length).replace(/[-+*.)0-9]/gu, " ");
}

const QUOTE_MARKER = / {0,3}> ?/uy;
/**
 * A list marker, a task box after it, and the gap before the item's content.
 * A box counts only after one to four spaces: after a tab or five spaces the
 * gap is the item's, and the box may be indented code.
 */
const LIST_MARKER = / {0,3}(?:[-+*]|[0-9]{1,9}[.)])(?: {1,4}\[[^\]]\])?([ \t]+)(?=\S)/uy;
/** A list marker with nothing after it: an empty item, whose content starts one column past the marker (or its whitespace). */
const EMPTY_ITEM = / {0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]*$/uy;

interface IndentedCode {
  /** A viewer may read the line as indented code. */
  readonly code: boolean;
  /** A container marker on the line comes before the code indentation. */
  readonly marker: boolean;
  /** The line has a block quote marker. */
  readonly quoted: boolean;
  /** The line has a list marker. */
  readonly listed: boolean;
  /** After plain indentation, the line's own markers lead to code: in a list item it is code. */
  readonly nested: boolean;
  /** The column where the innermost list item on the line starts its content; -1 without one. */
  readonly content: number;
  /** The plain indentation's width, in columns. */
  readonly indent: number;
  /**
   * After plain indentation, the line starts a block that may interrupt a paragraph (a list item, a
   * heading, a break): Obsidian reads it as code when it falls short of a list item's content column.
   */
  readonly block: boolean;
}

/**
 * Whether a viewer may read a line as indented code: four columns after
 * block quote markers, or five or a tab after a list marker or task box,
 * at any nesting, also after plain indentation that a list item takes.
 */
function indentedCode(line: string): IndentedCode {
  const walk = markerWalk(line, 0);
  if (!walk.code || walk.marker) return { ...walk, nested: false, indent: 0, block: false };
  const lead = line.length - line.trimStart().length;
  const inner = markerWalk(line, lead);
  const rest = line.slice(lead);
  return {
    code: true,
    marker: false,
    quoted: inner.quoted,
    listed: inner.listed,
    nested: inner.code,
    content: inner.content,
    indent: columns(line),
    block: inner.listed || !paragraphLike(rest),
  };
}

/** The container markers from `start`, and whether code indentation follows them. */
function markerWalk(line: string, start: number): Pick<IndentedCode, "code" | "marker" | "quoted" | "listed" | "content"> {
  let at = start;
  let quoted = false;
  let listed = false;
  let content = -1;
  // The column `at` stands at, kept as the walk moves so a long run of markers stays linear.
  let column = width(line.slice(0, start), 0);
  for (;;) {
    QUOTE_MARKER.lastIndex = at;
    const quote = QUOTE_MARKER.exec(line);
    if (quote !== null) {
      column = width(quote[0], column);
      at += quote[0].length;
      quoted = true;
      continue;
    }
    const marker = at > start;
    if (columns(line.slice(at, at + 4)) >= 4) return { code: true, marker, quoted, listed, content };
    LIST_MARKER.lastIndex = at;
    const item = LIST_MARKER.exec(line);
    if (item === null) {
      EMPTY_ITEM.lastIndex = at;
      if (EMPTY_ITEM.test(line)) {
        listed = true;
        // Obsidian may count the whitespace after an empty item's marker into its content column; take the wider.
        const rest = line.slice(at);
        content = Math.max(width(rest.trimEnd(), column) + 1, width(rest, column));
      }
      return { code: false, marker, quoted, listed, content };
    }
    listed = true;
    const gap = item[1] ?? "";
    // A tab or five spaces make code: the content column is then one past the marker; any wider is fail-closed.
    column = width(item[0], column);
    content = column;
    if (gap.includes("\t") || gap.length >= 5) return { code: true, marker: true, quoted, listed, content };
    at += item[0].length;
  }
}

/** The column after `text` when it starts at column `from`, a tab reaching the next multiple of four. */
function width(text: string, from: number): number {
  let total = from;
  for (const char of text) total = char === "\t" ? total + 4 - (total % 4) : total + 1;
  return total;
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
