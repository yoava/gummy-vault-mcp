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
const INTEGER = /^\d+$/u;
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

/** The object starting at the next token after `at` in latin1 `text`, or undefined when it is not well formed. */
export function parseObject(text: string, at: number, work: Work = { remaining: Infinity }, depth = 0): Parsed | undefined {
  if (depth > MAX_DEPTH || work.remaining < 0) return undefined;
  const i = skipSpace(text, at, work);
  switch (text[i]) {
    case "/": {
      const end = regularRun(text, i + 1, work);
      return { value: { kind: "name", name: decodeName(text.slice(i + 1, end)) }, end };
    }
    case "<":
      return text[i + 1] === "<" ? parseDict(text, i + 2, work, depth) : hexString(text, i, work);
    case "(":
      return literalString(text, i, work);
    case "[":
      return parseArray(text, i + 1, work, depth);
    default:
      return isRegular(text.charCodeAt(i)) ? parseWord(text, i, work) : undefined;
  }
}

function regularRun(text: string, from: number, work: Work): number {
  let end = from;
  while (end < text.length && isRegular(text.charCodeAt(end))) end += 1;
  work.remaining -= end - from;
  return end;
}

function parseDict(text: string, from: number, work: Work, depth: number): Parsed | undefined {
  const entries = new Map<string, PdfValue>();
  const sources = new Map<string, string>();
  const conflicts = new Set<string>();
  let i = from;
  for (;;) {
    i = skipSpace(text, i, work);
    if (text.startsWith(">>", i)) return { value: { kind: "dict", entries, conflicts }, end: i + 2 };
    const key = parseObject(text, i, work, depth + 1);
    if (key?.value.kind !== "name") return undefined;
    const value = parseObject(text, key.end, work, depth + 1);
    if (value === undefined) return undefined;
    const name = key.value.name;
    const source = text.slice(skipSpace(text, key.end, work), value.end);
    const earlier = sources.get(name);
    if (earlier !== undefined && earlier !== source) conflicts.add(name);
    sources.set(name, source);
    entries.set(name, value.value);
    i = value.end;
  }
}

function parseArray(text: string, from: number, work: Work, depth: number): Parsed | undefined {
  const items: PdfValue[] = [];
  let i = from;
  for (;;) {
    i = skipSpace(text, i, work);
    if (text[i] === "]") return { value: { kind: "array", items }, end: i + 1 };
    const item = parseObject(text, i, work, depth + 1);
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

/** A number, an indirect reference `N G R`, null, true or false; any other keyword is not an object. */
function parseWord(text: string, from: number, work: Work): Parsed | undefined {
  const end = regularRun(text, from, work);
  const word = text.slice(from, end);
  if (INTEGER.test(word)) {
    const generationAt = skipSpace(text, end, work);
    const generationEnd = regularRun(text, generationAt, work);
    if (generationEnd > generationAt && INTEGER.test(text.slice(generationAt, generationEnd))) {
      const r = skipSpace(text, generationEnd, work);
      if (text[r] === "R" && !isRegular(text.charCodeAt(r + 1))) {
        return { value: { kind: "ref", key: `${String(Number(word))} ${String(Number(text.slice(generationAt, generationEnd)))}` }, end: r + 1 };
      }
    }
  }
  if (NUMBER.test(word)) return { value: { kind: "number", value: Number(word) }, end };
  if (word === "null") return { value: { kind: "null" }, end };
  if (word === "true" || word === "false") return { value: { kind: "other" }, end };
  return undefined;
}
