import { charsetRefusal, styleCharsetRefusal } from "./charset.js";
import type { Refusal } from "./refusal.js";

/**
 * Extensions whose text a browser runs when the file is opened from the
 * vault: markup (svg, html, htm, shtml, shtm, xht, xhtm, xhtml, xml, xsl, xslt,
 * rss, atom, rdf, mml, mathml, xbl, xul), checked by
 * `markupRefusal`, and style sheets (css), by `cssRefusal`. Every write
 * route checks them with `activeContent`.
 */
const MARKUP_EXTENSIONS: ReadonlySet<string> = new Set(["svg", "html", "htm", "shtml", "shtm", "xht", "xhtm", "xhtml", "xml", "xsl", "xslt", "rss", "atom", "rdf", "mml", "mathml", "xbl", "xul"]);
/** Media types a browser or a server's preview renders as markup (mht is a multipart/related or message/rfc822 message holding it), besides any `+xml` type (xhtml, svg, feeds, xslt). */
const MARKUP_TYPES: ReadonlySet<string> = new Set([
  "text/html",
  "text/xml",
  "application/xml",
  "text/xsl",
  "text/x-server-parsed-html",
  "text/xml-external-parsed-entity",
  "application/xml-external-parsed-entity",
  "multipart/related",
  "message/rfc822",
]);
const isMarkupType = (mediaType: string): boolean => MARKUP_TYPES.has(mediaType) || mediaType.endsWith("+xml");
/** Whether `activeContent` checks text of this configured media type whatever its extension: markup or css. */
export const isActiveType = (mediaType: string): boolean => isMarkupType(mediaType) || mediaType === "text/css";

/**
 * Elements (local name, any prefix, any case) that run script, load a
 * frame or plugin, or rebase links. A prefix, as every tag name here, ends
 * only at ASCII white space: an XML reader may take U+1680 into a name.
 */
const ELEMENT = /<(?:[^\t-\r />:<]*:)?(script|iframe|frame|frameset|object|embed|applet|base|foreignobject|handler|portal)(?=[\s/>]|$)/iu;
/** A style sheet processing instruction, which can load XSLT that runs script. */
const STYLESHEET_PI = /<\?xml-stylesheet/iu;
/** A DOCTYPE with an internal subset (read to the next `<`, so linear), and declarations that define entities or default attributes. */
const INTERNAL_SUBSET = /<!doctype[^<]*\[/iu;
const DECLARATION = /<!(?:entity|attlist)/iu;
/** Characters markup may hold: no C0 control but tab, line feed, form feed and carriage return; an escape could switch a reader's decoder. */
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const CONTROL = /[\0-\x08\x0b\x0e-\x1f\x7f]/u;
const CONTROL_CHARACTER = "a control character";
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
const STYLE_START = /<(?:[^\t-\r />:<]*:)?style(?=[\s/>]|$)/giu;
/** Attributes (local name) whose URL a browser fetches when the file opens, on whatever element. */
const LOADING = new Set(["src", "srcset", "imagesrcset", "poster", "background", "lowsrc", "dynsrc", "data", "codebase", "archive", "classid", "manifest", "icon"]);
/** Attributes whose value is a list of URLs and descriptors. */
const URL_LISTS = new Set(["srcset", "imagesrcset"]);
/** Elements (local name) whose `href` only navigates when followed. */
const ANCHORS = new Set(["a", "area"]);
/** Every place a reader could start a tag: `<` and an XML name start character, wider than HTML's ASCII letter. */
const TAG_START = /<([A-Za-z_:\u0080-\uffff][^\t-\r /<>]*)/gu;
/**
 * The start of a URL that loads from elsewhere, read lowercased with white
 * space and controls removed: two slashes either way (`//`, `\\`, which a
 * URL parser reads as a host), or any scheme, as `http:host` also names a
 * host from a file of another scheme.
 */
const ELSEWHERE = /[\\/]{2}|[a-z][a-z0-9+.-]*:/uy;
/** HTML `<meta http-equiv>` values (trimmed, lowercased) that set no header a page acts on: the rest refuse, so an unknown one fails closed. */
const INERT_HTTP_EQUIV: ReadonlySet<string> = new Set(["content-type", "content-language", "x-ua-compatible", "content-security-policy"]);
/**
 * Inline data a browser renders as an image, font or media, never as a
 * document or style sheet: the type (captured, up to 255 characters, to
 * the end of the media type) starts with image/, font/, audio/ or video/,
 * or is application/font or application/x-font. A type ending in `+xml`
 * other than image/svg+xml is a document and refuses (see `inlineType`).
 */
const INLINE_TYPE = /data:((?:image|font|audio|video)\/[^;,)"']{0,255}|application\/(?:x-)?font[^;,)"']{0,255})(?=[;,)"']|$)/uy;
const DATA_SCHEME = /data:/uy;
/** In css with white space removed: a `url(`, `src(` or `@import`, then an optional quote. */
const CSS_LOAD = /(?:(?:url|src)\(|@import)["']?/gu;
/** Where `lastIndex` points, in css with white space removed: just after `@namespace` and its optional prefix. */
const AFTER_NAMESPACE = /(?<=@namespace[-\w]*)/uy;
/**
 * The end of what, lowercased and white space apart, stands before a css
 * quote that no reader takes to open a URL string: `=` (an attribute
 * selector's value), or a name or number character, which ends the text
 * of a string the quote closes, or an identifier or number no URL string
 * follows in the css grammar. `@import`, and `ltr` and `rtl` (which
 * `image()` takes first), are names a URL string follows; see
 * BEFORE_URL_NAME. A comment's start, unless its `/` ends a comment, is
 * also left out: the quote after it is in a comment or closes a string.
 * Any other character before a quote (`(`, `,`, `:`, `)`, `{`, `;`, `[`,
 * a comment's end) counts, so an unforeseen grammar fails closed.
 */
const NOT_BEFORE_URL_STRING = /(?:[=\w\u0080-\uffff-]|(?:^|[^*])\/\*)$/u;
const BEFORE_URL_NAME = /(?:@import|ltr|rtl)$/u;
/** The text of a css string as a URL check reads it: to the next quote, either kind. */
const STRING_TEXT = /[^"']*/uy;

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
 * css by extension or `text/css`, see `styleSheetRefusal`. A reader may go by
 * either, so a file that either selects gets both checks. Others pass.
 */
export function activeContent(extension: string, text: string, mediaType = ""): Refusal | undefined {
  const markup = MARKUP_EXTENSIONS.has(extension) || isMarkupType(mediaType);
  const css = extension === "css" || mediaType === "text/css";
  return named(extension, (markup ? markupRefusal(text) : undefined) ?? (css ? styleSheetRefusal(text) : undefined));
}

/**
 * What in a style sheet file could run script or load from elsewhere: a
 * control character (CONTROL), as in markup, since `@charset` or the
 * linking document may name an encoding whose escapes hide text from this
 * UTF-8 reading (ISO-2022-JP); an `@charset` other than UTF-8 (see
 * `styleCharsetRefusal`); then `cssRefusal`.
 */
function styleSheetRefusal(text: string): string | undefined {
  return CONTROL.test(text) ? CONTROL_CHARACTER : (styleCharsetRefusal(text) ?? cssRefusal(text));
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
 * VALUE_FACTOR reads of the text to check. Also refused, as a browser
 * fetches it on open: a URL from elsewhere, or inline data of a type not allowed there (`valueUrlRefusal`), in a
 * LOADING attribute, or in an `href` outside an `a` or `area` start tag
 * (see `hrefRefusal`), or in a css `url()` anywhere in the text, or in
 * a css string a reader may take as a URL in any attribute value (see
 * `quotedUrlRefusal`); an `xml:base` attribute; `http-equiv` naming Link;
 * and a declared encoding other than UTF-8 (see `charsetRefusal`).
 * Linear in the text.
 */
export function markupRefusal(text: string): string | undefined {
  if (CONTROL.test(text)) return CONTROL_CHARACTER;
  // An entity or default attribute expands after this check reads the text.
  if (INTERNAL_SUBSET.test(text)) return "a DTD internal subset";
  if (DECLARATION.test(text)) return "an entity or attribute-list declaration";
  const element = ELEMENT.exec(text);
  if (element !== null) {
    const name = (element[1] ?? "").toLowerCase();
    return `${/^[aeiou]/u.test(name) ? "an" : "a"} ${name} element`;
  }
  if (STYLESHEET_PI.test(text)) return "an xml-stylesheet instruction";
  const charset = charsetRefusal(text, decodeHtml);
  if (charset !== undefined) return charset;
  const hrefs: HrefRefusal[] = [];
  const attribute = attributeRefusal(text, hrefs);
  if (attribute !== undefined) return attribute;
  const url = urlRefusal(text);
  if (url !== undefined) return url;
  const href = hrefs.length === 0 ? undefined : hrefRefusal(text, hrefs);
  if (href !== undefined) return href;
  // Presentation attributes (fill, filter, mask, clip-path) take css url()s too, so the whole text is read as css would read it.
  return (
    styleElementRefusal(text) ??
    cssUrlRefusal(fold(text), true) ??
    cssUrlRefusal(fold(decodeHtml(text)), true) ??
    cssFragmentRefusal(text) ??
    cssFragmentRefusal(decodeHtml(text))
  );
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
 * VALUE_FACTOR. The offset of each `href` from elsewhere goes to `hrefs`
 * for `hrefRefusal`.
 */
function attributeRefusal(text: string, hrefs: HrefRefusal[]): string | undefined {
  let checkedTo = -1;
  let budget = VALUE_FACTOR * text.length;
  for (const match of text.matchAll(ATTRIBUTE)) {
    const name = (match[1] ?? "").toLowerCase();
    const local = name.slice(name.lastIndexOf(":") + 1);
    if (/^on[a-z]/u.test(local) || /^on[a-z]/u.test(name)) return "an event handler attribute";
    if (local === "action" || local === "formaction") return "a form action";
    if (name === "xml:base") return "an xml:base attribute";
    const known = local === "http-equiv" || local === "style" || local === "attributename" || local === "href" || LOADING.has(local);
    const value = valueAt(text, match.index + match[0].length, checkedTo);
    if (value === undefined) continue;
    budget -= value.end - value.start;
    if (budget < 0) return "attribute values too complex to check";
    const raw = text.slice(value.start, value.end);
    // svg presentation attributes (mask, cursor) and animation values (to, values) are css, so any value may hold an image function's URL string,
    // which only a quote, a reference or an escape can make, or a url(), read with no @namespace exemption, as a value is no style sheet.
    if (!known) {
      const refusal = valueCssRefusal(raw) ?? (raw.includes("&") ? valueCssRefusal(decodeHtml(raw)) : undefined);
      if (refusal !== undefined) return refusal;
      continue;
    }
    const decoded = decodeHtml(raw).toLowerCase();
    if (value.quote === "") checkedTo = value.plainTo;
    if (local === "http-equiv" && decoded.includes("refresh")) return "a refresh";
    if (local === "http-equiv" && decoded.includes("link")) return "a Link header";
    if (local === "http-equiv" && !INERT_HTTP_EQUIV.has(decoded.trim())) return "an http-equiv value that is not inert";
    if (LOADING.has(local)) {
      // A list is read as white space separated candidates, whose URL may hold commas; a `#` counts only in the candidate's own URL.
      for (const candidate of URL_LISTS.has(local) ? decoded.split(/[\t\n\f\r ]+/u) : [decoded]) {
        const hash = candidate.includes("#");
        for (const url of URL_LISTS.has(local) ? candidate.split(",") : [candidate]) {
          const refusal = valueUrlRefusal(url, local, hash);
          if (refusal !== undefined) return refusal;
        }
      }
    }
    if (local === "href") {
      const refusal = valueUrlRefusal(decoded, "href", decoded.includes("#"));
      if (refusal !== undefined) {
        if (refusal === fragmentRefusal("href")) return refusal;
        hrefs.push({ at: match.index, refusal });
      } else if (decoded.replace(/[\0-\x20]+/gu, "").startsWith("data:")) hrefs.push({ at: match.index, refusal: inlineRefusal("href"), data: true });
    }
    if (local === "attributename" && (decoded.includes("href") || /(?:^|[^a-z0-9-])on[a-z]/u.test(decoded))) return "an animated link or event handler";
    if (local === "style") {
      const css = cssRefusal(raw, true) ?? cssRefusal(decoded, true);
      if (css !== undefined) return css;
    }
  }
  return undefined;
}

/**
 * Refuses an `href` from elsewhere, at an offset in `hrefs` (ascending),
 * unless it stands inside an `a` or `area` start tag (local name, any
 * prefix or case), whose link only navigates when followed. Every place a
 * reader could start a tag up to the last such `href` (TAG_START, wherever
 * it stands) must end at a `>` that `startTagEnd` reads one way, so no tag
 * holds a `<` or a quoted `>`, every reader ends each tag where the check
 * does, and none can read the `href` as an attribute of another element.
 */
function hrefRefusal(text: string, hrefs: readonly HrefRefusal[]): string | undefined {
  let next = 0;
  for (const tag of text.matchAll(TAG_START)) {
    const first = hrefs[next];
    if (first === undefined) return undefined;
    if (first.at < tag.index) return first.refusal;
    const end = startTagEnd(text, tag.index + tag[0].length);
    if (end === undefined) return first.refusal;
    const name = (tag[1] ?? "").toLowerCase();
    const local = name.slice(name.lastIndexOf(":") + 1);
    const anchor = ANCHORS.has(local);
    let icon: boolean | undefined;
    for (let href = hrefs[next]; href !== undefined && href.at < end; href = hrefs[next]) {
      // Data of an inline type passes off an anchor except on `use`, which may load a whole document, and a `link` that is no icon: decided once per tag.
      const shown = href.data === true && local !== "use" && (local !== "link" || (icon ??= isIconLink(text.slice(tag.index, end))));
      if (!anchor && !shown) return href.refusal;
      next += 1;
    }
  }
  return hrefs[next]?.refusal;
}

/**
 * An `href` that loads from elsewhere or is inline data of a type not
 * allowed, or (`data`) is inline data of an allowed type: its offset and
 * what to refuse it with off an anchor.
 */
interface HrefRefusal {
  readonly at: number;
  readonly refusal: string;
  readonly data?: boolean;
}

const ICON_RELS: ReadonlySet<string> = new Set(["icon", "shortcut icon", "apple-touch-icon"]);
const REL = /[\s/"']rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/giu;

/** Whether every `rel` that a start tag's text holds (one in another attribute's value counts) is an icon, and there is one. */
function isIconLink(tag: string): boolean {
  let any = false;
  for (const match of tag.matchAll(REL)) {
    const rel = decodeHtml(match[1] ?? match[2] ?? match[3] ?? "").toLowerCase().trim().replace(/\s+/gu, " ");
    if (!ICON_RELS.has(rel)) return false;
    any = true;
  }
  return any;
}

const inlineRefusal = (place: string): string => `an inline data URL that is not allowed here (${place})`;
/** Fragment check for a data URL a css scan finds elsewhere (see `cssFragmentRefusal`). */
const NO_FRAGMENT = (): boolean => false;
const fragmentRefusal = (place: string): string => `an inline data URL with a fragment (${place})`;

/** What a URL, as an attribute value with references decoded and lowercased, is refused for at `place`: see `elsewhereRefusal`, once white space and controls go. `hash`: its attribute value holds a `#`. */
function valueUrlRefusal(value: string, place: string, hash: boolean): string | undefined {
  return elsewhereRefusal(value.replace(/[\0-\x20]+/gu, ""), 0, place, () => hash);
}

/**
 * What lowercased `text` is refused for at `at`: a URL from elsewhere
 * (ELSEWHERE); or inline `data:` that has a fragment (`fragment` says so
 * from `at`), which is how a browser loads a resource document, or whose
 * type is not an INLINE_TYPE, or is a `+xml` type but image/svg+xml. A
 * missing type is text/plain.
 */
function elsewhereRefusal(text: string, at: number, place: string, fragment: (from: number) => boolean): string | undefined {
  ELSEWHERE.lastIndex = at;
  if (!ELSEWHERE.test(text)) return undefined;
  DATA_SCHEME.lastIndex = at;
  if (!DATA_SCHEME.test(text)) return `an external resource (${place})`;
  INLINE_TYPE.lastIndex = at;
  const type = INLINE_TYPE.exec(text)?.[1];
  if (type === undefined || (type.endsWith("+xml") && type !== "image/svg+xml")) return inlineRefusal(place);
  return fragment(at) ? fragmentRefusal(place) : undefined;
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
    while (isSpace(text.charCodeAt(i))) i += 1;
    const quote = text.charAt(i);
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, i + 1);
      if (close === -1) return undefined;
      const value = text.slice(i + 1, close);
      if (value.includes("<") || value.includes(">")) return undefined;
      i = close + 1;
      continue;
    }
    while (i < text.length && text[i] !== ">" && !isSpace(text.charCodeAt(i))) {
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
 * What in css could run script or load from elsewhere, or undefined:
 * after CSS escapes are undone, with comments kept and with them removed,
 * lowercased and with white space and controls removed, an
 * `expression(`, `behavior:`, `-moz-binding`, `javascript:` or
 * `vbscript:`; or a URL from elsewhere (see `elsewhereRefusal`) in a
 * `url(` or `src(` or after an `@import` (see `cssUrlRefusal`), or in a
 * string a reader may take as a URL (see `quotedUrlRefusal`).
 * `declarations` marks a style attribute's declaration list, which holds
 * no `@namespace`; else the text is a style sheet.
 */
export function cssRefusal(text: string, declarations = false): string | undefined {
  for (const variant of [text, withoutComments(text)]) {
    const unescaped = cssUnescape(variant);
    const folded = squeeze(unescaped);
    const needle = CSS_NEEDLES.find((n) => folded.includes(n));
    if (needle !== undefined) return `css that runs script (${needle})`;
    const load = cssUrlRefusal(folded, !declarations) ?? quotedUrlRefusal(unescaped) ?? cssFragmentRefusal(variant);
    if (load !== undefined) return load;
  }
  return undefined;
}

/** What starts a css URL (`url(` or a quote) and, in the same order, the regular expression for what ends it. */
const URL_OPENERS = ["(", '"', "'"];
/** Each skips an escaped character and stops at a `#` or the URL's end. */
const URL_STOPS: readonly RegExp[] = [/\\[\s\S]|#|\)/gu, /\\[\s\S]|#|"/gu, /\\[\s\S]|#|'/gu];

/** An escape's result left as an escape where it would end a URL token: `)`, a quote or a backslash. */
const DELIMITER = /^[)"'\\]$/u;

/** `cssUnescape`, but an escape that yields a URL delimiter stays a backslash and that character, which the scan in `cssFragmentRefusal` skips. */
function cssUnescapeKeeping(text: string): string {
  if (!text.includes("\\")) return text;
  return text.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|(\r\n|[\n\r\f])|([\s\S])|$)/gu, (_, hex: string | undefined, _line: string | undefined, char: string | undefined) => {
    let out: string;
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      out = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "�" : String.fromCodePoint(code);
    } else out = char ?? "";
    return DELIMITER.test(out) ? `\\${out}` : out;
  });
}

/**
 * Refuses an inline `data:` URL with a `#` in css text, as `cssRefusal`
 * reads it. A URL starts after `(` or a quote and ends at the matching
 * quote, or at the first `)` for an unquoted one, not at one a backslash
 * escapes (an escape, `\)`, `\29 ` or the other quote, never ends it);
 * a `#` in it, raw or escaped (`\23 `), is a fragment, which loads a
 * resource document. Reading resumes after each URL, so the scan is
 * linear.
 */
function cssFragmentRefusal(text: string): string | undefined {
  const kept = squeeze(cssUnescapeKeeping(text));
  // Per URL kind (open paren, double quote, single quote): where the scan from the last URL start of that kind stands, so no stretch is read twice.
  const scans: ({ readonly from: number; readonly end: number } | undefined)[] = [undefined, undefined, undefined];
  for (let from = kept.indexOf("data:"); from !== -1; from = kept.indexOf("data:", from + 5)) {
    const kind = URL_OPENERS.indexOf(kept[from - 1] ?? "");
    if (kind === -1) continue;
    const scan = scans[kind];
    // A URL that starts inside a stretch already read to its end, with no `#` in it, ends where that stretch does.
    if (scan !== undefined && from + 5 >= scan.from && from + 5 <= scan.end) continue;
    const stop = URL_STOPS[kind] ?? URL_STOPS[0] ?? /$/gu;
    stop.lastIndex = from + 5;
    let end = kept.length;
    for (let match = stop.exec(kept); match !== null; match = stop.exec(kept)) {
      if (match[0] === "#") return fragmentRefusal("css");
      if (!match[0].startsWith("\\")) {
        end = stop.lastIndex;
        break;
      }
    }
    scans[kind] = { from: from + 5, end };
  }
  return undefined;
}

/** Css text as the checks compare it: escapes undone, white space and controls removed (a URL parser drops leading controls), lowercased. */
function fold(text: string): string {
  return squeeze(cssUnescape(text));
}

function squeeze(unescaped: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are what this drops
  return unescaped.replace(/[\s\0-\x1f]+/gu, "").toLowerCase();
}

/**
 * Whether `fold`ed css loads from elsewhere through a `url(`, `src(` or
 * `@import` (CSS_LOAD). In a style sheet (`sheet`), a `url(` right after
 * `@namespace` and its prefix, before the first `{`, passes: a namespace
 * name, never fetched. Past a `{` (an escape or a string holding one
 * included), or in a declaration list, `@namespace` there is an ordinary
 * identifier, as a counter style name in `list-style`.
 */
function cssUrlRefusal(folded: string, sheet: boolean): string | undefined {
  const block = sheet ? folded.indexOf("{") : 0;
  for (const match of folded.matchAll(CSS_LOAD)) {
    const from = match.index + match[0].length;
    // A style sheet is never a font or image: any data after @import refuses.
    if (folded.startsWith("data:", from) && (match[0].startsWith("@import") || folded.startsWith("@import", match.index - 7))) return inlineRefusal("css");
    const refusal = elsewhereRefusal(folded, from, "css", NO_FRAGMENT);
    if (refusal === undefined) continue;
    AFTER_NAMESPACE.lastIndex = match.index;
    const namespace = (block === -1 || match.index < block) && folded.startsWith("url(", match.index) && AFTER_NAMESPACE.test(folded);
    if (!namespace) return refusal;
  }
  return undefined;
}

/**
 * Whether a css string, escapes undone, that a reader may take as a URL
 * starts a URL from elsewhere: a quote not after NOT_BEFORE_URL_STRING
 * (white space apart), its text read as a URL parser reads a string (to
 * the next quote, controls and spaces dropped before it, tab and line
 * breaks anywhere). Every such quote counts, in a comment or closing a
 * string too, so no comment, earlier string or `var()` hides one; a quote
 * closing a string after a name (a quoted attribute in an inline svg) does
 * not. A `url(` or `src(` string is left to `cssUrlRefusal`.
 * Each quote reads back over white space and on to the next quote, so
 * the scan is linear.
 */
function quotedUrlRefusal(css: string): string | undefined {
  for (const quote of css.matchAll(/["']/gu)) {
    let before = quote.index;
    while (before > 0 && css.charCodeAt(before - 1) <= 0x20) before -= 1;
    const lead = css.slice(Math.max(0, before - 7), before).toLowerCase();
    if ((NOT_BEFORE_URL_STRING.test(lead) && !BEFORE_URL_NAME.test(lead)) || /(?:url|src)\($/u.test(lead)) continue;
    let start = quote.index + 1;
    while (start < css.length && css.charCodeAt(start) <= 0x20) start += 1;
    STRING_TEXT.lastIndex = start;
    const string = (STRING_TEXT.exec(css)?.[0] ?? "").replace(/[\t\n\r]/gu, "").toLowerCase();
    const refusal = elsewhereRefusal(string, 0, "css", NO_FRAGMENT);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}

/** What `cssStringRefusal` and `cssUrlRefusal` (no `@namespace` exemption) refuse in an attribute value, read only when a quote, `(` or escape can make one. */
function valueCssRefusal(value: string): string | undefined {
  return (
    (/["'\\]/u.test(value) ? cssStringRefusal(value) : undefined) ??
    (/[(\\]/u.test(value) ? cssUrlRefusal(fold(value), false) : undefined) ??
    cssFragmentRefusal(value)
  );
}

/** `quotedUrlRefusal` of css text, escapes undone, with comments kept and (when it has one) removed, as `cssRefusal` reads it. */
function cssStringRefusal(text: string): string | undefined {
  return quotedUrlRefusal(cssUnescape(text)) ?? (text.includes("/*") ? quotedUrlRefusal(cssUnescape(withoutComments(text))) : undefined);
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

/**
 * White space that ends or precedes an attribute value: HTML's ASCII
 * space, tab, line feed, form feed and carriage return (XML's are a
 * subset), and vertical tab, which markup refuses. Never non-ASCII
 * (U+00A0, U+1680): a reader keeps it inside an unquoted value, so ending
 * one there would hide the rest of the value.
 */
function isSpace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}
