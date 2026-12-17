/**
 * True when the text's root element is `<svg>`: after white space, an XML
 * declaration, processing instructions, comments and at most one DOCTYPE
 * without an internal subset (which could declare entities), the first
 * element is `svg`, unprefixed. A scan of the prolog, not an XML parse;
 * linear in the text.
 */
export function hasSvgRoot(text: string): boolean {
  let at = 0;
  let doctype = false;
  for (;;) {
    while (at < text.length && " \t\r\n".includes(text.charAt(at))) at += 1;
    if (text.startsWith("<?", at)) {
      const end = text.indexOf("?>", at + 2);
      if (end === -1) return false;
      at = end + 2;
    } else if (text.startsWith("<!--", at)) {
      const end = text.indexOf("-->", at + 4);
      if (end === -1) return false;
      at = end + 3;
    } else if (text.startsWith("<!DOCTYPE", at)) {
      const end = text.indexOf(">", at);
      if (doctype || end === -1 || text.slice(at, end).includes("[")) return false;
      doctype = true;
      at = end + 1;
    } else {
      return /^<svg[\s/>]/u.test(text.slice(at, at + 5));
    }
  }
}
