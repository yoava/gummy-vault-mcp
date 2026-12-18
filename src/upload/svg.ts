/** What an svg's prolog holds: the span of its DOCTYPE, if any. */
interface Prolog {
  readonly doctype: readonly [number, number] | undefined;
}

/** The public identifier prefix and system identifier prefixes a permitted DOCTYPE may name: the W3C's own SVG DTDs. */
const PUBLIC_ID = "-//W3C//DTD SVG ";
const SYSTEM_IDS = ["http://www.w3.org/", "https://www.w3.org/"];

/**
 * True when the text's root element is `<svg>`: after a byte order mark,
 * white space, an XML declaration, processing instructions, comments and
 * at most one permitted DOCTYPE (see `doctypeEnd`), the first element is
 * `svg`, unprefixed. A scan of the prolog, not an XML parse; linear in the
 * text.
 */
export function hasSvgRoot(text: string): boolean {
  return prolog(text) !== undefined;
}

/** An svg start tag, any prefix or case: what a reader sniffing content may take for an svg image. */
const SVG_START = /<(?:[^\t-\r />:<!?]+:)?svg[\s/>]/iu;

/** True when the text holds an svg start tag anywhere, so a reader that sniffs content may render it as svg. */
export function mentionsSvg(text: string): boolean {
  return SVG_START.test(text);
}

/** The text with its permitted DOCTYPE blanked (offsets kept), for the XML scan of an svg part; undefined unless `hasSvgRoot`. */
export function blankDoctype(text: string): string | undefined {
  const found = prolog(text);
  if (found === undefined) return undefined;
  if (found.doctype === undefined) return text;
  const [start, end] = found.doctype;
  return text.slice(0, start) + " ".repeat(end - start) + text.slice(end);
}

function prolog(text: string): Prolog | undefined {
  let at = text.startsWith("﻿") ? 1 : 0;
  let doctype: [number, number] | undefined;
  for (;;) {
    at = skipWhite(text, at);
    if (text.startsWith("<?", at)) {
      const end = text.indexOf("?>", at + 2);
      if (end === -1) return undefined;
      at = end + 2;
    } else if (text.startsWith("<!--", at)) {
      const end = text.indexOf("-->", at + 4);
      if (end === -1) return undefined;
      at = end + 3;
    } else if (text.startsWith("<!DOCTYPE", at)) {
      const end = doctype === undefined ? doctypeEnd(text, at + "<!DOCTYPE".length) : undefined;
      if (end === undefined) return undefined;
      doctype = [at, end];
      at = end;
    } else {
      return /^<svg[\t\n\r />]/u.test(text.slice(at, at + 5)) ? { doctype } : undefined;
    }
  }
}

/**
 * Just past a permitted DOCTYPE's `>`, reading from after `<!DOCTYPE`:
 * the name `svg`, then nothing, or a public identifier starting PUBLIC_ID
 * with a system identifier, or a system identifier alone, each system
 * identifier a W3C URL; never an internal subset, which could declare
 * entities, nor a DTD from anywhere else, which a validating reader would
 * fetch. Undefined otherwise.
 */
function doctypeEnd(text: string, from: number): number | undefined {
  let at = skipWhite(text, from);
  if (at === from || !text.startsWith("svg", at)) return undefined;
  at += 3;
  const word = skipWhite(text, at);
  if (text[word] === ">") return word + 1;
  if (word === at) return undefined;
  let systemFrom: number;
  if (text.startsWith("PUBLIC", word)) {
    const publicId = literal(text, word + "PUBLIC".length);
    if (publicId?.value.startsWith(PUBLIC_ID) !== true) return undefined;
    systemFrom = publicId.end;
  } else if (text.startsWith("SYSTEM", word)) {
    systemFrom = word + "SYSTEM".length;
  } else {
    return undefined;
  }
  const systemId = literal(text, systemFrom);
  if (systemId === undefined || !isW3c(systemId.value)) return undefined;
  const close = skipWhite(text, systemId.end);
  return text[close] === ">" ? close + 1 : undefined;
}

/** A quoted literal after required white space: its value and the offset past its closing quote. */
function literal(text: string, from: number): { readonly value: string; readonly end: number } | undefined {
  const at = skipWhite(text, from);
  const quote = text[at];
  if (at === from || (quote !== '"' && quote !== "'")) return undefined;
  const end = text.indexOf(quote, at + 1);
  return end === -1 ? undefined : { value: text.slice(at + 1, end), end: end + 1 };
}

function isW3c(systemId: string): boolean {
  return SYSTEM_IDS.some((prefix) => systemId.startsWith(prefix)) && !/[\s<>[\]]/u.test(systemId);
}

function skipWhite(text: string, from: number): number {
  let at = from;
  while (at < text.length && " \t\r\n".includes(text.charAt(at))) at += 1;
  return at;
}
