const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const DECLARATION = /<!(?:doctype|entity|attlist|element)/iu;
/** Characters XML 1.0 forbids; NUL also betrays UTF-16 text without a byte order mark. */
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const FORBIDDEN = /[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u;
const ENCODING = /^\ufeff?<\?xml[^>]*?\sencoding\s*=\s*["']([^"']*)["']/u;
const NAME = /[^\s=/>"'<]+/uy;
const SPACE = /\s*/uy;

/** A start or end tag of an XML part, in document order. */
export interface Tag {
  /** Lowercased local name, prefix removed. */
  readonly local: string;
  readonly end: boolean;
  /** Attributes keyed by lowercased qualified name, values decoded; empty for an end tag. */
  readonly attributes: ReadonlyMap<string, string>;
  /** Whether a start tag closes itself (`/>`). */
  readonly empty: boolean;
  /** Offset just past the tag's `>`. */
  readonly after: number;
}

/**
 * A package XML part's text: strict UTF-8 (by declaration too) with only
 * characters XML allows and no DTD, since a DOCTYPE or ENTITY declaration
 * can define names this check would not expand; comments and processing
 * instructions removed and CDATA sections escaped in one pass, as a parser
 * sees the text. Undefined when the part is not that or a construct is
 * left open.
 */
export function xmlText(bytes: Uint8Array): string | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (FORBIDDEN.test(text) || DECLARATION.test(text)) return undefined;
  const encoding = ENCODING.exec(text)?.[1];
  if (encoding !== undefined && !/^utf-?8$/iu.test(encoding.trim())) return undefined;
  return stripMarkup(text);
}

function stripMarkup(text: string): string | undefined {
  const parts: string[] = [];
  let i = 0;
  for (;;) {
    const lt = text.indexOf("<", i);
    if (lt === -1) {
      parts.push(text.slice(i));
      return parts.join("");
    }
    parts.push(text.slice(i, lt));
    const [open, close] = text.startsWith("<!--", lt) ? ["<!--", "-->"] : text.startsWith("<?", lt) ? ["<?", "?>"] : text.startsWith("<![CDATA[", lt) ? ["<![CDATA[", "]]>"] : ["", ""];
    if (open === "") {
      parts.push("<");
      i = lt + 1;
      continue;
    }
    const end = text.indexOf(close, lt + open.length);
    if (end === -1) return undefined;
    if (open === "<![CDATA[") parts.push(text.slice(lt + open.length, end).replaceAll("&", "&amp;").replaceAll("<", "&lt;"));
    i = end + close.length;
  }
}

/** XML text with character references and the five predefined entities decoded; any other reference stays as written. */
export function decodeXml(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (whole, ref: string) => {
    if (ref.startsWith("#")) {
      const hex = ref[1] === "x" || ref[1] === "X";
      const code = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[ref] ?? whole;
  });
}

/** Every tag of `xmlText` output in order; undefined when one does not parse or repeats an attribute. */
export function tags(text: string): Tag[] | undefined {
  const found: Tag[] = [];
  let lt = text.indexOf("<");
  while (lt !== -1) {
    const end = text[lt + 1] === "/";
    NAME.lastIndex = lt + (end ? 2 : 1);
    const name = NAME.exec(text)?.[0];
    if (name === undefined) return undefined;
    const local = localName(name).toLowerCase();
    const read = readAttributes(text, NAME.lastIndex, end);
    if (read === undefined) return undefined;
    found.push({ local, end, attributes: read.attributes, empty: read.empty, after: read.after });
    lt = text.indexOf("<", read.after);
  }
  return found;
}

/** The attributes of every start tag whose local name is `local` (lowercase); undefined as for `tags`. */
export function startTags(text: string, local: string): ReadonlyMap<string, string>[] | undefined {
  return tags(text)?.flatMap((tag) => (tag.local === local && !tag.end ? [tag.attributes] : []));
}

/** The first attribute value whose lowercased local name is `local`, any prefix. */
export function attribute(attributes: ReadonlyMap<string, string>, local: string): string | undefined {
  for (const [name, value] of attributes) if (localName(name) === local) return value;
  return undefined;
}

/** A qualified name's part after its prefix. */
export function localName(name: string): string {
  return name.slice(name.indexOf(":") + 1);
}

function readAttributes(text: string, at: number, end: boolean): { attributes: Map<string, string>; empty: boolean; after: number } | undefined {
  const attributes = new Map<string, string>();
  let i = at;
  const skip = (): void => {
    SPACE.lastIndex = i;
    SPACE.test(text);
    i = SPACE.lastIndex;
  };
  for (;;) {
    skip();
    if (text[i] === ">") return { attributes, empty: false, after: i + 1 };
    if (!end && text.startsWith("/>", i)) return { attributes, empty: true, after: i + 2 };
    if (end) return undefined;
    NAME.lastIndex = i;
    const name = NAME.exec(text)?.[0];
    if (name === undefined) return undefined;
    i += name.length;
    skip();
    if (text[i] !== "=") return undefined;
    i += 1;
    skip();
    const quote = text[i];
    if (quote !== '"' && quote !== "'") return undefined;
    const close = text.indexOf(quote, i + 1);
    if (close === -1) return undefined;
    const key = name.toLowerCase();
    if (attributes.has(key)) return undefined;
    attributes.set(key, decodeXml(text.slice(i + 1, close)));
    i = close + 1;
  }
}
