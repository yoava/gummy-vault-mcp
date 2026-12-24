const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const DECLARATION = /<!(?:doctype|entity|attlist|element)/iu;
/** Characters XML 1.0 forbids; NUL also betrays UTF-16 text without a byte order mark. */
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const FORBIDDEN = /[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u;
const ENCODING = /^\ufeff?<\?xml[^>]*?\sencoding\s*=\s*["']([^"']*)["']/u;
const NO_ATTRIBUTES: ReadonlyMap<string, string> = new Map();
/** Most tags one part may hold; a part with more is refused, as no real document part comes near. */
export const MAX_TAGS = 1_000_000;

/** A start or end tag of an XML part, in document order. */
export interface Tag {
  /** Qualified name as written. */
  readonly name: string;
  /** Lowercased local name, prefix removed. */
  readonly local: string;
  readonly end: boolean;
  /** Attributes keyed by lowercased qualified name, values decoded; empty for an end tag. */
  readonly attributes: ReadonlyMap<string, string>;
  /** Attribute names as written, in order. */
  readonly names: readonly string[];
  /** Whether a start tag closes itself (`/>`). */
  readonly empty: boolean;
  /** Offset of the tag's `<`. */
  readonly start: number;
  /** Offset just past the tag's `>`. */
  readonly after: number;
}

/**
 * A package XML part's text: strict UTF-8 (by declaration too) with only
 * characters XML allows and no DTD, since a DOCTYPE or ENTITY declaration
 * can define names this check would not expand; comments and processing
 * instructions removed and CDATA sections escaped in one pass, as a parser
 * sees the text. Undefined when the part is not that or a construct is
 * left open. `prepare`, when given, maps the decoded text first (an svg
 * part blanks its permitted DOCTYPE) or refuses it with undefined.
 */
export function xmlText(bytes: Uint8Array, prepare?: (text: string) => string | undefined): string | undefined {
  let text: string | undefined;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (prepare !== undefined) text = prepare(text);
  if (text === undefined || FORBIDDEN.test(text) || DECLARATION.test(text)) return undefined;
  const encoding = ENCODING.exec(text)?.[1];
  if (encoding !== undefined && !/^utf-?8$/iu.test(encoding.trim())) return undefined;
  return stripMarkup(text);
}

/** The text with comments and processing instructions removed and CDATA escaped; plain stretches are copied whole, never tag by tag. */
function stripMarkup(text: string): string | undefined {
  const parts: string[] = [];
  let copied = 0;
  let i = 0;
  // Only `<!` and `<?` open a construct, so the search skips ordinary tags; each index only moves forward.
  let bang = -1;
  let question = -1;
  const next = (opener: string): number => {
    const found = text.indexOf(opener, i);
    return found === -1 ? Infinity : found;
  };
  for (;;) {
    if (bang < i) bang = next("<!");
    if (question < i) question = next("<?");
    const lt = Math.min(bang, question);
    if (lt === Infinity) {
      parts.push(text.slice(copied));
      return parts.join("");
    }
    const [open, close] = text.startsWith("<!--", lt) ? ["<!--", "-->"] : text.startsWith("<?", lt) ? ["<?", "?>"] : text.startsWith("<![CDATA[", lt) ? ["<![CDATA[", "]]>"] : ["", ""];
    if (open === "") {
      i = lt + 1;
      continue;
    }
    const end = text.indexOf(close, lt + open.length);
    if (end === -1) return undefined;
    parts.push(text.slice(copied, lt));
    if (open === "<![CDATA[") parts.push(text.slice(lt + open.length, end).replaceAll("&", "&amp;").replaceAll("<", "&lt;"));
    i = end + close.length;
    copied = i;
  }
}

/** XML text with character references and the five predefined entities decoded; any other reference stays as written. */
export function decodeXml(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (whole, ref: string) => {
    if (ref.startsWith("#")) {
      const hex = ref[1] === "x" || ref[1] === "X";
      const code = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[ref] ?? whole;
  });
}

/**
 * Every tag of `xmlText` output in order, read lazily so a large part
 * never sits in memory as tags; yields undefined and stops when a tag does
 * not parse or repeats an attribute, or past MAX_TAGS tags.
 */
export function* tags(text: string): Generator<Tag | undefined, void, undefined> {
  let count = 0;
  let lt = text.indexOf("<");
  while (lt !== -1) {
    count += 1;
    const end = text[lt + 1] === "/";
    const start = lt + (end ? 2 : 1);
    const stop = nameEnd(text, start);
    const name = count > MAX_TAGS || stop === start ? undefined : text.slice(start, stop);
    const read = name === undefined ? undefined : readAttributes(text, stop, end);
    if (name === undefined || read === undefined) {
      yield undefined;
      return;
    }
    yield { name, local: localName(name).toLowerCase(), end, attributes: read.attributes, names: read.names, empty: read.empty, start: lt, after: read.after };
    lt = text.indexOf("<", read.after);
  }
}

/** The attributes of every start tag whose local name is `local` (lowercase); undefined as for `tags`. */
export function startTags(text: string, local: string): ReadonlyMap<string, string>[] | undefined {
  const found: ReadonlyMap<string, string>[] = [];
  for (const tag of tags(text)) {
    if (tag === undefined) return undefined;
    if (tag.local === local && !tag.end) found.push(tag.attributes);
  }
  return found;
}

/** The first attribute value whose lowercased local name is `local`, any prefix; a namespace declaration (`xmlns:local`) is not one. */
export function attribute(attributes: ReadonlyMap<string, string>, local: string): string | undefined {
  for (const [name, value] of attributes) if (!isNamespaceDeclaration(name) && localName(name) === local) return value;
  return undefined;
}

/** Whether an attribute name declares a namespace (`xmlns`, `xmlns:p`). */
export function isNamespaceDeclaration(name: string): boolean {
  return name === "xmlns" || name.startsWith("xmlns:");
}

/**
 * Whether two attributes (namespace declarations apart) share a local
 * name in `locals`: `attribute` reads the first, a reader may resolve the
 * namespace and read the other.
 */
export function repeatsLocal(attributes: ReadonlyMap<string, string>, locals: { has(local: string): boolean }): boolean {
  const seen = new Set<string>();
  for (const name of attributes.keys()) {
    if (isNamespaceDeclaration(name)) continue;
    const local = localName(name);
    if (!locals.has(local)) continue;
    if (seen.has(local)) return true;
    seen.add(local);
  }
  return false;
}

/** A qualified name's part after its prefix. */
export function localName(name: string): string {
  return name.slice(name.indexOf(":") + 1);
}

function readAttributes(text: string, at: number, end: boolean): { attributes: ReadonlyMap<string, string>; names: readonly string[]; empty: boolean; after: number } | undefined {
  let attributes: Map<string, string> | undefined;
  const names: string[] = [];
  let i = at;
  for (;;) {
    i = skipSpace(text, i);
    if (text[i] === ">") return { attributes: attributes ?? NO_ATTRIBUTES, names, empty: false, after: i + 1 };
    if (!end && text.startsWith("/>", i)) return { attributes: attributes ?? NO_ATTRIBUTES, names, empty: true, after: i + 2 };
    if (end) return undefined;
    const stop = nameEnd(text, i);
    if (stop === i) return undefined;
    const name = text.slice(i, stop);
    i = skipSpace(text, stop);
    if (text[i] !== "=") return undefined;
    i = skipSpace(text, i + 1);
    const quote = text[i];
    if (quote !== '"' && quote !== "'") return undefined;
    const close = text.indexOf(quote, i + 1);
    if (close === -1) return undefined;
    const key = name.toLowerCase();
    attributes ??= new Map<string, string>();
    if (attributes.has(key)) return undefined;
    attributes.set(key, decodeXml(text.slice(i + 1, close)));
    names.push(name);
    i = close + 1;
  }
}

/** The index of the first character at or after `i` that is not white space. */
function skipSpace(text: string, i: number): number {
  let at = i;
  while (at < text.length && isSpace(text, at)) at += 1;
  return at;
}

/** The index just past a name starting at `i`: it runs to white space, `=`, `/`, `>`, a quote or `<`. */
function nameEnd(text: string, i: number): number {
  let at = i;
  for (; at < text.length; at += 1) {
    const c = text.charCodeAt(at);
    if (c === 0x3d || c === 0x2f || c === 0x3e || c === 0x22 || c === 0x27 || c === 0x3c || isSpace(text, at)) break;
  }
  return at;
}

/** Whether `text[i]` is XML white space (space, tab, line feed, carriage return); never non-ASCII, as XML names may hold U+1680. */
function isSpace(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}
