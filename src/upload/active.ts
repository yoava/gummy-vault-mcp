import type { Refusal } from "./refusal.js";

/**
 * Extensions whose text a browser runs when the file is opened from the
 * vault: markup (svg, html, htm, xht, xhtml, xml), checked by
 * `markupRefusal`, and style sheets (css), by `cssRefusal`. Every write
 * route checks them with `activeContent`.
 */
const MARKUP_EXTENSIONS: ReadonlySet<string> = new Set(["svg", "html", "htm", "xht", "xhtml", "xml"]);
/** Media types a browser renders as markup: html, xml and any `+xml` type (xhtml, svg, feeds). */
const isMarkupType = (mediaType: string): boolean => mediaType === "text/html" || mediaType === "text/xml" || mediaType === "application/xml" || mediaType.endsWith("+xml");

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
 * Why a file of `extension`, configured as `mediaType`, would run script
 * when opened from the vault or served, or undefined: markup by extension
 * (MARKUP_EXTENSIONS) or media type (`isMarkupType`), see `markupRefusal`;
 * css by extension or `text/css`, see `cssRefusal`. A reader may go by
 * either, so a file that either selects gets both checks. Others pass.
 */
export function activeContent(extension: string, text: string, mediaType = ""): Refusal | undefined {
  const markup = MARKUP_EXTENSIONS.has(extension) || isMarkupType(mediaType);
  const css = extension === "css" || mediaType === "text/css";
  return named(extension, (markup ? markupRefusal(text) : undefined) ?? (css ? cssRefusal(text) : undefined));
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
 * references decoded. A style element holds no markup: its start tag runs
 * to its `>` (see `startTagEnd`; one holding `<` or `>` in an attribute
 * refuses), and the first `<` after it must begin its own end tag, `</`
 * and its name as written then `>` after optional white space (for an
 * unprefixed one, HTML's `</style` then white space, `/` or `>` too), so
 * no comment, processing instruction, CDATA section or element can split
 * or hide css, and every reader ends the element where the check does.
 * One with no `<` after it runs to the end of the text. A prefixed one
 * closed by `/>` is empty. Every character is scanned once.
 */
function styleElementRefusal(text: string): string | undefined {
  const starts = new RegExp(STYLE_START.source, STYLE_START.flags);
  for (let match = starts.exec(text); match !== null; match = starts.exec(text)) {
    const name = match[0].slice(1);
    const tagEnd = startTagEnd(text, match.index + match[0].length);
    if (tagEnd === undefined) return MARKUP_IN_STYLE;
    const from = tagEnd + 1;
    if (name.includes(":") && text[tagEnd - 1] === "/") {
      starts.lastIndex = from;
      continue;
    }
    const at = text.indexOf("<", from);
    if (at !== -1 && !closesStyle(text, at, name)) return MARKUP_IN_STYLE;
    const end = at === -1 ? text.length : at;
    const css = text.slice(from, end);
    const refusal = cssRefusal(css) ?? cssRefusal(decodeHtml(css));
    if (refusal !== undefined) return refusal;
    // The end tag holds no style start, so the next search begins past it.
    starts.lastIndex = end + 1;
  }
  return undefined;
}

const MARKUP_IN_STYLE = "a style element holding markup";

/**
 * The index of the `>` that ends a start tag whose attributes begin at
 * `at`, or undefined when it has none or an attribute could be read two
 * ways: a `<` anywhere, a `>` or `<` in a quoted value, a quote outside a
 * value, or a quote, `<` or backquote in an unquoted one.
 */
function startTagEnd(text: string, at: number): number | undefined {
  let i = at;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === ">") return i;
    if (c === "<" || c === '"' || c === "'") return undefined;
    if (c !== "=") {
      i += 1;
      continue;
    }
    i += 1;
    while (/\s/u.test(text.charAt(i))) i += 1;
    const quote = text.charAt(i);
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, i + 1);
      if (close === -1) return undefined;
      const value = text.slice(i + 1, close);
      if (value.includes("<") || value.includes(">")) return undefined;
      i = close + 1;
      continue;
    }
    while (i < text.length && !/[\s>]/u.test(text.charAt(i))) {
      if ("<\"'`".includes(text.charAt(i))) return undefined;
      i += 1;
    }
  }
  return undefined;
}

/** Whether the `<` at `at` begins the end tag of a style element named `name` as written. */
function closesStyle(text: string, at: number, name: string): boolean {
  const open = `</${name}`;
  if (text.startsWith(open, at)) {
    let after = at + open.length;
    while (" \t\r\n".includes(text.charAt(after) || "x")) after += 1;
    if (text[after] === ">") return true;
  }
  return !name.includes(":") && /^<\/style[\t\n\f\r />]/iu.test(text.slice(at, at + 8));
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
