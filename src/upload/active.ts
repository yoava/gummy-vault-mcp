import type { Refusal } from "./refusal.js";

/**
 * Extensions whose text a browser runs when the file is opened from the
 * vault: markup (svg, html, htm) and style sheets (css). Every write route
 * checks them with `activeContent`.
 */
export const ACTIVE_TYPES: readonly string[] = ["svg", "html", "htm", "css"];

/** Elements (local name, any prefix, any case) that run script, load a frame or plugin, or rebase links. */
const ELEMENT = /<(?:[^\s/>:<]*:)?(script|iframe|frame|frameset|object|embed|applet|base|foreignobject|handler|portal)(?=[\s/>]|$)/iu;
/** A style sheet processing instruction, which can load XSLT that runs script. */
const STYLESHEET_PI = /<\?xml-stylesheet/iu;
/** A DOCTYPE with an internal subset (read to the next `<`, so linear), and declarations that define entities or default attributes. */
const INTERNAL_SUBSET = /<!doctype[^<]*\[/iu;
const DECLARATION = /<!(?:entity|attlist)/iu;
/** Characters markup may hold: no C0 control but tab, line feed, form feed and carriage return; an escape could switch a reader's decoder. */
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const CONTROL = /[\0-\x08\x0b\x0e-\x1f\x7f]/u;
/**
 * An attribute name followed by `=`, after a character that can end the
 * token before it in HTML or XML (white space, `/` or a quote). Quotes
 * end a name here, so a name the reader starts after a quote is found
 * even when an earlier token ran into it.
 */
const ATTRIBUTE = /(?<=[\s/"'])([^\s/>="'<]+)\s*=/gu;
/** URL schemes refused at the start of any attribute value, compared with white space and controls removed. */
const SCHEMES = ["javascript:", "vbscript:", "data:text/html", "data:application/xhtml"];
/** CSS that runs script in some reader, compared lowercased with white space removed and escapes undone. */
const CSS_NEEDLES = ["expression(", "behavior:", "-moz-binding", "javascript:", "vbscript:"];
const STYLE_START = /<(?:[^\s/>:<]*:)?style(?=[\s/>]|$)/giu;
/**
 * An end tag that may close a style element: group 1 the name as written.
 * HTML ends an unprefixed one at `</style`, any case, then white space,
 * `/`, `>` or the end (its RAWTEXT end-tag boundary); XML ends one at
 * `</` and exactly its name, white space allowed, then `>`.
 */
const STYLE_END = /<\/((?:[^\s/>:<]*:)?style)(?=([\t\n\f\r />]|$))/giu;

/**
 * HTML named character references that produce ASCII (or, for nbsp, the
 * space it is), the only ones that can spell a scheme or a separator; any
 * other stays as written. `amp`, `lt`, `gt` and `quot` also decode
 * without their semicolon, as HTML's legacy forms do.
 */
const NAMED: Readonly<Record<string, string>> = {
  Tab: "\t",
  NewLine: "\n",
  excl: "!",
  quot: '"',
  QUOT: '"',
  num: "#",
  dollar: "$",
  percnt: "%",
  amp: "&",
  AMP: "&",
  apos: "'",
  lpar: "(",
  rpar: ")",
  ast: "*",
  midast: "*",
  plus: "+",
  comma: ",",
  period: ".",
  sol: "/",
  colon: ":",
  semi: ";",
  lt: "<",
  LT: "<",
  equals: "=",
  gt: ">",
  GT: ">",
  quest: "?",
  commat: "@",
  lsqb: "[",
  lbrack: "[",
  bsol: "\\",
  rsqb: "]",
  rbrack: "]",
  Hat: "^",
  lowbar: "_",
  UnderBar: "_",
  grave: "`",
  DiacriticalGrave: "`",
  lcub: "{",
  lbrace: "{",
  verbar: "|",
  vert: "|",
  VerticalLine: "|",
  rcub: "}",
  rbrace: "}",
  fjlig: "fj",
  nbsp: " ",
  NonBreakingSpace: " ",
};
const LEGACY = new Set(["amp", "AMP", "lt", "LT", "gt", "GT", "quot", "QUOT"]);
const REFERENCE = /&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*)(;?)/gu;
/** REFERENCE anchored where `lastIndex` points. */
const REFERENCE_AT = /&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*)(;?)/uy;

/**
 * Why a file of `extension` would run script when opened from the vault,
 * or undefined: for svg, html and htm, see `markupRefusal`; for css, see
 * `cssRefusal`. Other extensions pass.
 */
export function activeContent(extension: string, text: string): Refusal | undefined {
  if (extension === "css") return named(extension, cssRefusal(text));
  if (extension === "svg" || extension === "html" || extension === "htm") return named(extension, markupRefusal(text));
  return undefined;
}

function named(extension: string, problem: string | undefined): Refusal | undefined {
  return problem === undefined ? undefined : { code: "active-content", message: `${extension} contains ${problem}` };
}

/**
 * What in svg or html markup could run script, or undefined. Read as both
 * HTML and XML would, and wider: every `<` and every `=` counts wherever
 * it stands (comments, raw text and attribute values included), so no
 * reading of the text hides one; character references are decoded where
 * a reader decodes them. Refused: a control character other than tab,
 * line feed, form feed or carriage return; a script, iframe, frame,
 * frameset, object, embed, applet, base, foreignObject, handler or portal
 * element; an xml-stylesheet instruction; an attribute named on*
 * (an event handler), action or formaction; http-equiv naming refresh;
 * attributeName naming href or an on* attribute; any attribute value
 * starting with a javascript:, vbscript:, data:text/html or
 * data:application/xhtml URL; and css refused by `cssRefusal` in a style
 * attribute or element; and markup whose attribute values take more than
 * VALUE_FACTOR reads of the text to check. Linear in the text.
 */
export function markupRefusal(text: string): string | undefined {
  if (CONTROL.test(text)) return "a control character";
  // An entity or default attribute expands after this check reads the text.
  if (INTERNAL_SUBSET.test(text)) return "a DTD internal subset";
  if (DECLARATION.test(text)) return "an entity or attribute-list declaration";
  const element = ELEMENT.exec(text);
  if (element !== null) {
    const name = (element[1] ?? "").toLowerCase();
    return `${/^[aeiou]/u.test(name) ? "an" : "a"} ${name} element`;
  }
  if (STYLESHEET_PI.test(text)) return "an xml-stylesheet instruction";
  const attribute = attributeRefusal(text);
  if (attribute !== undefined) return attribute;
  const url = urlRefusal(text);
  if (url !== undefined) return url;
  return styleElementRefusal(text);
}

/** Most characters of attribute values read, per character of the text, before the check gives up and refuses. */
const VALUE_FACTOR = 4;

/**
 * The first attribute refused, reading every `name=` wherever it stands.
 * A token inside an earlier unquoted value, before any quote or `<` in
 * it, is part of that value to every reader and is skipped; one after a
 * quote (which may close a quoted value the token before it sat in) or a
 * `<` (which may start a tag, when the token before it sat in text) is
 * read as an attribute with its own value, so a token in a quoted value
 * or text hides nothing after it. Reading those again is bounded by
 * VALUE_FACTOR.
 */
function attributeRefusal(text: string): string | undefined {
  let checkedTo = -1;
  let budget = VALUE_FACTOR * text.length;
  for (const match of text.matchAll(ATTRIBUTE)) {
    const name = (match[1] ?? "").toLowerCase();
    const local = name.slice(name.lastIndexOf(":") + 1);
    if (/^on[a-z]/u.test(local) || /^on[a-z]/u.test(name)) return "an event handler attribute";
    if (local === "action" || local === "formaction") return "a form action";
    if (local !== "http-equiv" && local !== "style" && local !== "attributename") continue;
    const value = valueAt(text, match.index + match[0].length, checkedTo);
    if (value === undefined) continue;
    budget -= value.end - value.start;
    if (budget < 0) return "attribute values too complex to check";
    if (value.quote === "") checkedTo = value.plainTo;
    const raw = text.slice(value.start, value.end);
    const decoded = decodeHtml(raw).toLowerCase();
    if (local === "http-equiv" && decoded.includes("refresh")) return "a refresh";
    if (local === "attributename" && (decoded.includes("href") || /(?:^|[^a-z0-9-])on[a-z]/u.test(decoded))) return "an animated link or event handler";
    if (local === "style") {
      const css = cssRefusal(raw) ?? cssRefusal(decoded);
      if (css !== undefined) return css;
    }
  }
  return undefined;
}

/**
 * An attribute value's span from just past its `=`: quoted to the closing
 * quote (or the end), else to white space or `>`, with `plainTo`, where
 * its first quote or `<` stands (else its end). Undefined for an unquoted
 * value starting before `checkedTo`, the `plainTo` of the last unquoted
 * value read: its token is part of that value, already checked.
 */
function valueAt(text: string, from: number, checkedTo: number): { readonly start: number; readonly end: number; readonly plainTo: number; readonly quote: string } | undefined {
  let at = from;
  while (at < text.length && isSpace(text.charCodeAt(at))) at += 1;
  const quote = text[at];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, at + 1);
    const end = close === -1 ? text.length : close;
    return { start: at + 1, end, plainTo: end, quote };
  }
  if (at < checkedTo) return undefined;
  let end = at;
  let plainTo = -1;
  for (; end < text.length && text[end] !== ">" && !isSpace(text.charCodeAt(end)); end += 1) {
    if (plainTo === -1 && (text[end] === '"' || text[end] === "'" || text[end] === "<")) plainTo = end;
  }
  return { start: at, end, plainTo: plainTo === -1 ? end : plainTo, quote: "" };
}

/**
 * Whether any `=` starts a value whose URL, as a URL parser reads it
 * (references decoded, controls and white space dropped, any case),
 * begins with a refused scheme. Each value is read only as far as a
 * scheme could still match, and the white space after one `=` is never
 * read for another, so the scan is linear.
 */
function urlRefusal(text: string): string | undefined {
  for (let eq = text.indexOf("="); eq !== -1; eq = text.indexOf("=", eq + 1)) {
    let at = eq + 1;
    while (at < text.length && isSpace(text.charCodeAt(at))) at += 1;
    const quote = text[at] === '"' || text[at] === "'" ? text[at] : undefined;
    if (quote !== undefined) at += 1;
    let prefix = "";
    while (at < text.length) {
      const c = text[at] ?? "";
      if (c === quote || (quote === undefined && (c === ">" || isSpace(c.charCodeAt(0))))) break;
      let produced = c;
      let next = at + 1;
      if (c === "&") {
        REFERENCE_AT.lastIndex = at;
        const reference = REFERENCE_AT.exec(text);
        if (reference !== null) {
          produced = decodeReference(reference[0], reference[1] ?? "", reference[2] === ";");
          next = at + reference[0].length;
        }
      }
      at = next;
      for (const char of produced) if (char.charCodeAt(0) > 0x20) prefix += char.toLowerCase();
      if (!SCHEMES.some((scheme) => scheme.startsWith(prefix) || prefix.startsWith(scheme))) break;
      const scheme = SCHEMES.find((s) => prefix.startsWith(s));
      if (scheme !== undefined) return `a ${scheme.replace(/:.*$/u, ":")} URL`;
    }
  }
  return undefined;
}

/**
 * The css of every style element, refused by `cssRefusal` raw or with
 * references decoded, read as one range: from the first style start to
 * the last end tag any reader accepts, or to the end of the text when a
 * reader's last start has no end after it. Each reader (HTML for
 * unprefixed starts, XML per exact name) ends an element at some end tag
 * no later than its last one, so the range holds every style sheet
 * whatever comments, CDATA sections, nesting or other names lie inside.
 * An unprefixed `style` with no XML end is left to HTML's end. The range
 * is checked raw and as an XML reader yields its text (see `asXmlText`).
 */
function styleElementRefusal(text: string): string | undefined {
  // Per reader ("" is HTML, any other key an XML name): its last start and last end.
  const readers = new Map<string, { start: number; end: number }>();
  const reader = (key: string): { start: number; end: number } => {
    let found = readers.get(key);
    if (found === undefined) readers.set(key, (found = { start: -1, end: -1 }));
    return found;
  };
  let first = -1;
  for (const match of text.matchAll(STYLE_START)) {
    const from = match.index + match[0].length;
    if (first === -1) first = from;
    const name = match[0].slice(1);
    reader(`x${name}`).start = from;
    if (!name.includes(":")) reader("").start = from;
  }
  if (first === -1) return undefined;
  for (const match of text.matchAll(STYLE_END)) {
    const name = match[1] ?? "";
    if (!name.includes(":")) {
      const html = readers.get("");
      if (html !== undefined) html.end = match.index;
    }
    let after = match.index + match[0].length;
    while (" \t\r\n".includes(text.charAt(after) || "x")) after += 1;
    const xml = readers.get(`x${name}`);
    if (xml !== undefined && text[after] === ">") xml.end = match.index;
  }
  let last = first;
  for (const [key, { start, end }] of readers) {
    if (start === -1) continue;
    // An unprefixed style with no XML end leaves the XML unreadable, so HTML's end governs it.
    if (end <= start && key === "xstyle") continue;
    last = Math.max(last, end > start ? end : text.length);
  }
  const css = text.slice(first, last);
  const xml = asXmlText(css);
  return cssRefusal(css) ?? cssRefusal(decodeHtml(css)) ?? cssRefusal(xml) ?? cssRefusal(decodeHtml(xml));
}

/** The text as an XML reader yields it: comments and processing instructions dropped, CDATA sections unwrapped, read left to right; an unclosed one runs to the end. */
function asXmlText(text: string): string {
  const parts: string[] = [];
  let at = 0;
  for (;;) {
    const open = text.indexOf("<", at);
    if (open === -1) break;
    const kind = text.startsWith("<![CDATA[", open) ? "]]>" : text.startsWith("<!--", open) ? "-->" : text.startsWith("<?", open) ? "?>" : undefined;
    if (kind === undefined) {
      parts.push(text.slice(at, open + 1));
      at = open + 1;
      continue;
    }
    parts.push(text.slice(at, open));
    const body = open + (kind === "]]>" ? 9 : kind === "-->" ? 4 : 2);
    const close = text.indexOf(kind, body);
    if (kind === "]]>") parts.push(text.slice(body, close === -1 ? text.length : close));
    if (close === -1) return parts.join("");
    at = close + kind.length;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

/**
 * What in css could run script, or undefined: after CSS escapes are
 * undone, with comments kept and with them removed, lowercased and with
 * white space removed, an `expression(`, `behavior:`, `-moz-binding`,
 * `javascript:` or `vbscript:`.
 */
export function cssRefusal(text: string): string | undefined {
  for (const variant of [text, withoutComments(text)]) {
    const folded = cssUnescape(variant).replace(/\s+/gu, "").toLowerCase();
    const needle = CSS_NEEDLES.find((n) => folded.includes(n));
    if (needle !== undefined) return `css that runs script (${needle})`;
  }
  return undefined;
}

function withoutComments(text: string): string {
  const parts: string[] = [];
  let at = 0;
  for (;;) {
    const open = text.indexOf("/*", at);
    if (open === -1) break;
    parts.push(text.slice(at, open));
    const close = text.indexOf("*/", open + 2);
    if (close === -1) return parts.join("");
    at = close + 2;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

/** CSS escapes undone: `\` and one to six hex digits (and one white space after) is that code point; `\` and a line break is nothing; `\` and anything else is that character. */
function cssUnescape(text: string): string {
  if (!text.includes("\\")) return text;
  return text.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|(\r\n|[\n\r\f])|([\s\S])|$)/gu, (_, hex: string | undefined, _line: string | undefined, char: string | undefined) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "�" : String.fromCodePoint(code);
    }
    return char ?? "";
  });
}

/** HTML character references decoded: numeric ones, and the named ones in NAMED (with their semicolon, or a legacy one without). */
export function decodeHtml(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(REFERENCE, (whole, ref: string, semicolon: string) => decodeReference(whole, ref, semicolon === ";"));
}

function decodeReference(whole: string, ref: string, semicolon: boolean): string {
  if (ref.startsWith("#")) {
    const hex = ref[1] === "x" || ref[1] === "X";
    const code = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
    return String.fromCodePoint(code);
  }
  const value = Object.hasOwn(NAMED, ref) ? NAMED[ref] : undefined;
  return value !== undefined && (semicolon || LEGACY.has(ref)) ? value : whole;
}

/** White space as HTML and XML read it, and wider: ASCII space, tab, line feed, form feed, carriage return, and any other `\s`. */
function isSpace(code: number): boolean {
  return code < 0x80 ? code === 0x20 || (code >= 0x09 && code <= 0x0d) : /\s/u.test(String.fromCharCode(code));
}
