/** A parsed PDF object, reduced to what the stream check reads. */
export type PdfValue =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  /** `conflicts`: keys given more than once with different values; `entries` keeps the last. */
  | { readonly kind: "dict"; readonly entries: ReadonlyMap<string, PdfValue>; readonly conflicts: ReadonlySet<string> }
  | { readonly kind: "array"; readonly items: readonly PdfValue[] }
  | { readonly kind: "ref"; readonly key: string }
  | { readonly kind: "null" }
  | { readonly kind: "other" };

export type PdfDict = Extract<PdfValue, { kind: "dict" }>;

/** Characters the parser may still examine; parsing fails once it runs out, so a hostile file costs at most this much. */
export interface Work {
  remaining: number;
}

/** A parsed object and the offset just past it. */
export interface Parsed {
  readonly value: PdfValue;
  readonly end: number;
}

/** Deepest nesting of arrays and dictionaries parsed. */
const MAX_DEPTH = 32;
/** PDF white space: NUL, HT, LF, FF, CR, SP. */
const WHITE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
/** PDF delimiters: ( ) < > [ ] { } / %. */
const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u;
const HEX = /^[0-9a-fA-F]{2}$/u;

/** Whether a character code is a regular PDF character: part of a name, number or keyword. */
export function isRegular(code: number | undefined): boolean {
  return code !== undefined && !Number.isNaN(code) && !WHITE.has(code) && !DELIMITERS.has(code);
}

/** The offset of the next token at or after `at`, past white space and comments. */
export function skipSpace(text: string, at: number, work?: Work): number {
  let i = at;
  for (;;) {
    const code = text.charCodeAt(i);
    if (WHITE.has(code)) {
      i += 1;
    } else if (code === 0x25) {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
    } else {
      if (work !== undefined) work.remaining -= i - at;
      return i;
    }
  }
}

const LF = 0x0a;
const CR = 0x0d;
const PERCENT = 0x25;

/**
 * `skipSpace` for many starting points, linear in total when they come in
 * increasing order: a walk that reaches an end of line or a `%` inside the
 * furthest earlier walk ends where that walk did, as the walk depends on
 * nothing but its position.
 */
export function spaceSkipper(text: string, work: Work): (from: number) => number {
  let start = 0;
  let end = 0;
  return (from) => {
    let i = from;
    for (;;) {
      const code = text.charCodeAt(i);
      if (i >= start && i < end && (code === LF || code === CR || code === PERCENT)) {
        work.remaining -= i - from;
        return end;
      }
      if (WHITE.has(code)) {
        i += 1;
      } else if (code === PERCENT) {
        while (i < text.length && text.charCodeAt(i) !== LF && text.charCodeAt(i) !== CR) i += 1;
      } else {
        break;
      }
    }
    work.remaining -= i - from;
    if (i > end) {
      start = from;
      end = i;
    }
    return i;
  };
}

/** Where an object's value starts: just past its `obj` keyword in the file body, or at its offset in an object stream. */
export interface ObjectStart {
  readonly number: number;
  /** 0 when absent, as for every object in an object stream. */
  readonly generation?: number;
  readonly at: number;
}

/** An object header `N G obj`. */
export interface Header extends ObjectStart {
  readonly generation: number;
}

/** Most digits of an object number and of a generation; every reader of headers here uses these, so the sweep and the cross-reference check agree on what a header is. */
const NUMBER_DIGITS = 10;
const GENERATION_DIGITS = 5;

/**
 * The header `N G obj` starting at `at`, N of at most NUMBER_DIGITS
 * digits and G of at most GENERATION_DIGITS, with the offset past `obj`;
 * undefined when none starts there. The one header parser: every check
 * that asks whether a header starts somewhere calls it.
 */
export function headerAt(text: string, at: number, work: Work): Header | undefined {
  const integer = (from: number, max: number): number => {
    let end = from;
    while (end < text.length && end - from <= max && isDigit(text.charCodeAt(end))) end += 1;
    work.remaining -= end - from;
    return end > from && end - from <= max && !isRegular(text.charCodeAt(end)) ? end : -1;
  };
  const numberEnd = integer(at, NUMBER_DIGITS);
  if (numberEnd < 0) return undefined;
  const generationAt = skipSpace(text, numberEnd, work);
  const generationEnd = integer(generationAt, GENERATION_DIGITS);
  if (generationEnd < 0) return undefined;
  const objAt = skipSpace(text, generationEnd, work);
  if (!text.startsWith("obj", objAt) || isRegular(text.charCodeAt(objAt + "obj".length))) return undefined;
  return { number: Number(text.slice(at, numberEnd)), generation: Number(text.slice(generationAt, generationEnd)), at: objAt + "obj".length };
}

/**
 * Every `N G obj` header in the text, wherever it sits, white space
 * between its tokens and comments on earlier lines too. A hand-written
 * lexer, linear in the text: it walks back from each `obj` keyword to
 * where a header would start, and each stretch between tokens is walked
 * at most three times; `headerAt` then reads the header from there.
 */
export function objectHeaders(text: string, work: Work): Header[] {
  const found: Header[] = [];
  for (let at = text.indexOf("obj"); at !== -1 && work.remaining >= 0; at = text.indexOf("obj", at + 3)) {
    if (isRegular(text.charCodeAt(at - 1)) || isRegular(text.charCodeAt(at + 3))) continue;
    const generationEnd = tokenBefore(text, at, work);
    const generation = digitsBefore(text, generationEnd, GENERATION_DIGITS);
    if (generation === -1) continue;
    const numberEnd = tokenBefore(text, generation, work);
    const number = digitsBefore(text, numberEnd, NUMBER_DIGITS);
    if (number === -1) continue;
    const header = headerAt(text, number, work);
    if (header?.at === at + 3) found.push(header);
  }
  return found;
}

/**
 * The end of the token before `from`, past white space and, on earlier
 * lines, comments; -1 when nothing separates them. A `%` on the line of
 * `from` is text there, so a header written inside a comment is found.
 * A `%` in a string on an earlier line also reads as a comment, which can
 * only hide a header, and an unclaimed stream refuses.
 */
function tokenBefore(text: string, from: number, work: Work): number {
  let i = from - 1;
  let crossed = false;
  while (i >= 0) {
    const code = text.charCodeAt(i);
    if (code === LF || code === CR) {
      crossed = true;
    } else if (!WHITE.has(code)) {
      const comment = crossed ? commentStart(text, i, work) : -1;
      if (comment === -1) break;
      i = comment;
    }
    i -= 1;
  }
  work.remaining -= from - i;
  return i + 1 < from ? i + 1 : -1;
}

/** The first `%` on the line of offset `at`, when it is at or before `at`; else -1. */
function commentStart(text: string, at: number, work: Work): number {
  let start = at;
  while (start > 0 && text.charCodeAt(start - 1) !== LF && text.charCodeAt(start - 1) !== CR) start -= 1;
  work.remaining -= 2 * (at - start);
  for (let i = start; i <= at; i += 1) if (text.charCodeAt(i) === PERCENT) return i;
  return -1;
}

/** The start of the word of 1 to `max` digits that ends at `end`, or -1. */
function digitsBefore(text: string, end: number, max: number): number {
  if (end <= 0) return -1;
  let start = end;
  while (start > 0 && end - start <= max && isDigit(text.charCodeAt(start - 1))) start -= 1;
  return start === end || end - start > max || isRegular(text.charCodeAt(start - 1)) ? -1 : start;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** A name's characters (after the slash) with `#xx` hex escapes decoded. */
export function decodeName(raw: string): string {
  let name = "";
  for (let i = 0; i < raw.length; i += 1) {
    const hex = raw[i] === "#" ? raw.slice(i + 1, i + 3) : "";
    if (HEX.test(hex)) {
      name += String.fromCharCode(Number.parseInt(hex, 16));
      i += 2;
    } else {
      name += raw[i] ?? "";
    }
  }
  return name;
}

/**
 * The object starting at the next token after `at` in latin1 `text`, or
 * undefined when it is not well formed. When `strings` is given, the start
 * and end of each string in it are pushed there, in order.
 */
export function parseObject(text: string, at: number, work: Work = { remaining: Infinity }, depth = 0, strings?: number[]): Parsed | undefined {
  if (depth > MAX_DEPTH || work.remaining < 0) return undefined;
  const i = skipSpace(text, at, work);
  switch (text[i]) {
    case "/": {
      const end = regularRun(text, i + 1, work);
      return { value: { kind: "name", name: decodeName(text.slice(i + 1, end)) }, end };
    }
    case "<":
      return text[i + 1] === "<" ? parseDict(text, i + 2, work, depth, strings) : noted(hexString(text, i, work), i, strings);
    case "(":
      return noted(literalString(text, i, work), i, strings);
    case "[":
      return parseArray(text, i + 1, work, depth, strings);
    default:
      return isRegular(text.charCodeAt(i)) ? parseWord(text, i, work) : undefined;
  }
}

/** `parsed`, a string starting at `start`, its span pushed to `strings`. */
function noted(parsed: Parsed | undefined, start: number, strings: number[] | undefined): Parsed | undefined {
  if (parsed !== undefined) strings?.push(start, parsed.end);
  return parsed;
}

function regularRun(text: string, from: number, work: Work): number {
  let end = from;
  while (end < text.length && isRegular(text.charCodeAt(end))) end += 1;
  work.remaining -= end - from;
  return end;
}

/** The conflicts of a dictionary with none, shared so most dictionaries allocate no set. */
const NO_CONFLICTS: ReadonlySet<string> = new Set();

function parseDict(text: string, from: number, work: Work, depth: number, strings: number[] | undefined): Parsed | undefined {
  const entries = new Map<string, PdfValue>();
  const sources = new Map<string, string>();
  let conflicts: Set<string> | undefined;
  let i = from;
  for (;;) {
    i = skipSpace(text, i, work);
    if (text.startsWith(">>", i)) return { value: { kind: "dict", entries, conflicts: conflicts ?? NO_CONFLICTS }, end: i + 2 };
    const key = parseObject(text, i, work, depth + 1);
    if (key?.value.kind !== "name") return undefined;
    const value = parseObject(text, key.end, work, depth + 1, strings);
    if (value === undefined) return undefined;
    const name = key.value.name;
    const source = text.slice(skipSpace(text, key.end, work), value.end);
    const earlier = sources.get(name);
    if (earlier !== undefined && earlier !== source) (conflicts ??= new Set()).add(name);
    sources.set(name, source);
    entries.set(name, value.value);
    i = value.end;
  }
}

function parseArray(text: string, from: number, work: Work, depth: number, strings: number[] | undefined): Parsed | undefined {
  const items: PdfValue[] = [];
  let i = from;
  for (;;) {
    i = skipSpace(text, i, work);
    if (text[i] === "]") return { value: { kind: "array", items }, end: i + 1 };
    const item = parseObject(text, i, work, depth + 1, strings);
    if (item === undefined) return undefined;
    items.push(item.value);
    i = item.end;
  }
}

function hexString(text: string, from: number, work: Work): Parsed | undefined {
  const close = text.indexOf(">", from);
  work.remaining -= (close === -1 ? text.length : close) - from;
  if (close === -1) return undefined;
  const digits = text.slice(from + 1, close).replace(/[\0\t\n\f\r ]/gu, "");
  if (!/^[0-9a-fA-F]*$/u.test(digits)) return undefined;
  const even = digits.length % 2 === 0 ? digits : `${digits}0`;
  return { value: { kind: "string", value: Buffer.from(even, "hex").toString("latin1") }, end: close + 1 };
}

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };

/** A literal string with its escapes decoded: \n and the like, \ddd octal, a backslash before an end of line joins lines. */
function literalString(text: string, from: number, work: Work): Parsed | undefined {
  const parts: string[] = [];
  const limit = Math.min(text.length, from + 1 + Math.max(0, work.remaining));
  let nesting = 1;
  let segment = from + 1;
  let i = from + 1;
  while (i < limit) {
    const char = text[i];
    if (char === "\\") {
      parts.push(text.slice(segment, i));
      const octal = /^[0-7]{1,3}/u.exec(text.slice(i + 1, i + 4))?.[0];
      const next = text[i + 1] ?? "";
      if (octal !== undefined) {
        parts.push(String.fromCharCode(Number.parseInt(octal, 8) & 0xff));
        i += 1 + octal.length;
      } else if (next === "\r") {
        i += text[i + 2] === "\n" ? 3 : 2;
      } else {
        parts.push(next === "\n" ? "" : (ESCAPES[next] ?? next));
        i += 2;
      }
      segment = i;
      continue;
    }
    if (char === "(") nesting += 1;
    if (char === ")") {
      nesting -= 1;
      if (nesting === 0) {
        parts.push(text.slice(segment, i));
        work.remaining -= i - from;
        return { value: { kind: "string", value: parts.join("") }, end: i + 1 };
      }
    }
    i += 1;
  }
  work.remaining = limit < text.length ? -1 : work.remaining - (limit - from);
  return undefined;
}

/** Whether a word is a number with an integer value, as a reader takes the parts of a reference: `+2`, `2.0` and `-2` included. */
function integral(word: string): boolean {
  return NUMBER.test(word) && Number.isInteger(Number(word));
}

/**
 * A number, an indirect reference `N G R`, null, true or false; any other
 * keyword is not an object. A reference's parts are any numbers with
 * integer values, as pdf.js reads `+2 0 R`; one naming no object a
 * check can find (`-2 0 R`) is then unresolved.
 */
function parseWord(text: string, from: number, work: Work): Parsed | undefined {
  const end = regularRun(text, from, work);
  const word = text.slice(from, end);
  if (integral(word)) {
    const generationAt = skipSpace(text, end, work);
    const generationEnd = regularRun(text, generationAt, work);
    const generation = text.slice(generationAt, generationEnd);
    if (generationEnd > generationAt && integral(generation)) {
      const r = skipSpace(text, generationEnd, work);
      if (text[r] === "R" && !isRegular(text.charCodeAt(r + 1))) {
        return { value: { kind: "ref", key: `${String(Number(word) + 0)} ${String(Number(generation) + 0)}` }, end: r + 1 };
      }
    }
  }
  if (NUMBER.test(word)) return { value: { kind: "number", value: Number(word) }, end };
  if (word === "null") return { value: { kind: "null" }, end };
  if (word === "true" || word === "false") return { value: { kind: "other" }, end };
  return undefined;
}
