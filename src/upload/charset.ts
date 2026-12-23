/**
 * The encodings markup and style sheets declare for themselves. The content
 * checks read UTF-8, so a file that tells a browser to decode it otherwise is refused.
 */

const UTF_8: ReadonlySet<string> = new Set(["utf-8", "utf8"]);
/**
 * A `<meta` or `<link` start tag, wherever it stands: in comments, raw text
 * and values too. A link may be prefixed, as XHTML allows; a prefixed meta
 * declares nothing. A script's `charset` needs no reading: the element refuses.
 */
const TAG = /<(meta|(?:[^\t-\r />:<]*:)?link)(?=[\t\n\f\r /])/giu;
/** An XML declaration opening the text, which XML and some HTML readers take the encoding from. */
const XML_DECLARATION = /^\ufeff?[\t\n\f\r ]*<\?xml([^>]*)/iu;
const XML_ENCODING = /encoding[\0-\x20]*=[\0-\x20]*["']?([^"'?\t\n\f\r ]*)/giu;
/**
 * Every charset a `content` value names (WHATWG: extracting a character
 * encoding from a meta element). Around `=` and after an unquoted value,
 * Blink and WebKit take any character up to U+0020 as space, which a
 * character reference can put there.
 */
const CONTENT_CHARSET = /charset[\0-\x20]*=[\0-\x20]*(?:"([^"]*)"?|'([^']*)'?|([^\0-\x20;"']*))/giu;
/**
 * An `@charset` opening a style sheet file, and its quoted name. A browser
 * takes the encoding only from `@charset "name";` as the first bytes; any
 * case, quoting and spacing count.
 */
const CSS_AT_CHARSET = /^\ufeff?@charset[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)')/iu;
/** Most characters read in meta and link tags, per character of the text, before the check gives up and refuses. */
const READ_FACTOR = 4;

const FIX = "save the file as UTF-8 and declare utf-8, or remove";
const META_CHARSET = `a meta charset other than UTF-8 (${FIX} the meta)`;
const XML_CHARSET = `an XML encoding other than UTF-8 (${FIX} the encoding)`;
const LINK_CHARSET = `a link charset other than UTF-8 (${FIX} the attribute)`;
const CSS_CHARSET = `an @charset other than UTF-8 (${FIX} the @charset)`;

/** Whether a label is UTF-8, white space around it apart; split, as a trim by regular expression is quadratic. */
function isUtf8(label: string): boolean {
  const [name = "", ...rest] = label.split(/[\t\n\f\r ]+/u).filter((part) => part !== "");
  return rest.length === 0 && UTF_8.has(name.toLowerCase());
}

/**
 * What in `text` declares an encoding other than UTF-8, or undefined: an
 * XML declaration's `encoding`, a meta's or link's `charset` (a link's sets
 * the encoding of its style sheet), or the charset in the `content` of a
 * `http-equiv=content-type` meta, attributes read as
 * the WHATWG prescan reads them and values decoded with `decode`, as the
 * HTML tree builder decodes them. Every attribute of a name counts.
 * Linear in the text.
 */
export function charsetRefusal(text: string, decode: (value: string) => string): string | undefined {
  const declaration = XML_DECLARATION.exec(text)?.[1] ?? "";
  for (const match of declaration.matchAll(XML_ENCODING)) if (!isUtf8(match[1] ?? "")) return XML_CHARSET;
  let budget = READ_FACTOR * text.length;
  for (const tag of text.matchAll(TAG)) {
    const meta = tag[1]?.toLowerCase() === "meta";
    const from = tag.index + tag[0].length;
    const { attributes, end } = readAttributes(text, from);
    budget -= end - from;
    if (budget < 0) return "meta or link tags too complex to check";
    let contentType = false;
    const contents: string[] = [];
    for (const [name, raw] of attributes) {
      if (name === "charset" && !isUtf8(decode(raw))) return meta ? META_CHARSET : LINK_CHARSET;
      if (name === "http-equiv") contentType ||= decode(raw).trim().toLowerCase() === "content-type";
      if (name === "content") contents.push(decode(raw));
    }
    if (!meta || !contentType) continue;
    for (const content of contents) {
      for (const match of content.matchAll(CONTENT_CHARSET)) if (!isUtf8(match[1] ?? match[2] ?? match[3] ?? "")) return META_CHARSET;
    }
  }
  return undefined;
}

/**
 * What in a style sheet file declares an encoding other than UTF-8, or
 * undefined. Not for a style element or attribute: their document is
 * already decoded.
 */
export function styleCharsetRefusal(text: string): string | undefined {
  const match = CSS_AT_CHARSET.exec(text);
  return match === null || isUtf8(match[1] ?? match[2] ?? "") ? undefined : CSS_CHARSET;
}

const SPACE = "\t\n\f\r ";
const isSpace = (c: string): boolean => c !== "" && SPACE.includes(c);

/** The attributes of a tag from `at`, names lowercased, as the WHATWG prescan's "get an attribute" reads them, and where reading stopped. */
function readAttributes(text: string, at: number): { readonly attributes: readonly (readonly [string, string])[]; readonly end: number } {
  const attributes: [string, string][] = [];
  let i = at;
  const skip = (also = ""): void => {
    while (isSpace(text.charAt(i)) || (also !== "" && text.charAt(i) === also)) i += 1;
  };
  const until = (stops: string): string => {
    const from = i;
    while (i < text.length && !isSpace(text.charAt(i)) && !stops.includes(text.charAt(i))) i += 1;
    return text.slice(from, i);
  };
  for (;;) {
    skip("/");
    if (i >= text.length || text[i] === ">") return { attributes, end: i };
    // A leading `=` is part of the name.
    const first = text.charAt(i);
    i += 1;
    const name = (first + until("=/>")).toLowerCase();
    skip();
    if (text[i] !== "=") {
      attributes.push([name, ""]);
      continue;
    }
    i += 1;
    skip();
    const quote = text.charAt(i);
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, i + 1);
      const end = close === -1 ? text.length : close;
      attributes.push([name, text.slice(i + 1, end)]);
      i = end + 1;
    } else attributes.push([name, until(">")]);
  }
}
