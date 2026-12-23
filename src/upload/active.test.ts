import { describe, expect, it } from "vitest";
import { DEFAULT_BOUNDS } from "../config/config.js";
import { activeContent, isActiveType } from "./active.js";
import { checkUpload } from "./check.js";
import { CEILING_MS, contentTypes, LINEAR_RATIO, packageRels, scaling, zip } from "./testing.js";

const LIMITS = { inflateBytes: 4 * DEFAULT_BOUNDS.uploadBytes };
const check = (extension: string, text: string): string | undefined => checkUpload(extension, Buffer.from(text, "utf8"), LIMITS)?.message;
const SVG = (inner: string, attributes = ""): string => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"${attributes}>${inner}</svg>`;
const DOCX_MAIN = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";

/**
 * The encodings of the WHATWG Encoding standard but UTF-8, by name: a
 * browser may read css or html in any of them (a BOM, a charset
 * parameter, `@charset`, `<meta charset>`, the linking document's
 * encoding or detection). replacement, which TextDecoder refuses, reads
 * the whole input as one U+FFFD.
 */
const LEGACY_ENCODINGS = [
  ...["ibm866", "iso-8859-2", "iso-8859-3", "iso-8859-4", "iso-8859-5", "iso-8859-6", "iso-8859-7", "iso-8859-8", "iso-8859-8-i", "iso-8859-10", "iso-8859-13"],
  ...["iso-8859-14", "iso-8859-15", "iso-8859-16", "koi8-r", "koi8-u", "macintosh", "windows-874", "windows-1250", "windows-1251", "windows-1252"],
  ...["windows-1253", "windows-1254", "windows-1255", "windows-1256", "windows-1257", "windows-1258", "x-mac-cyrillic", "gbk", "gb18030", "big5"],
  ...["euc-jp", "iso-2022-jp", "shift_jis", "euc-kr", "utf-16be", "utf-16le", "x-user-defined"],
];
const asciiOf = (text: string): string => text.replace(/[^\0-\x7f]/gu, "");

/**
 * Lines of one non-ASCII character (every two-byte one, every 61st
 * three-byte and every 8191st four-byte code point) or two or three
 * (seeded at random), then one ASCII character but line feed, so every
 * continuation byte meets every ASCII byte in each decoder state.
 */
function trailCorpus(): string[] {
  const ascii = ["\t", "\f", "\r", ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i))];
  const points: number[] = [];
  for (let c = 0x80; c < 0x800; c += 1) points.push(c);
  for (let c = 0x800; c < 0x10000; c += 61) if (c < 0xd800 || c > 0xdfff) points.push(c);
  for (let c = 0x10000; c < 0x110000; c += 8191) points.push(c);
  const lines: string[] = [];
  for (const point of points) for (const a of ascii) lines.push(String.fromCodePoint(point) + a);
  let seed = 7;
  const next = (): number => (seed = (seed * 48271) % 2147483647);
  for (let i = 0; i < 20_000; i += 1) {
    let line = "";
    for (let k = 2 + (next() % 2); k > 0; k -= 1) line += String.fromCodePoint(points[next() % points.length] ?? 0x80);
    lines.push(line + (ascii[next() % ascii.length] ?? "x"));
  }
  return lines;
}

describe("PRD-001.R65 review: svg, html and css hold nothing that runs script", () => {
  it("PRD-001.R65 review: refuses script elements, event handlers, frames, plugins, base, refresh and form actions in html", () => {
    const refused: readonly [string, string][] = [
      ["<!doctype html><title>t</title><script>alert(1)</script>", "html contains a script element"],
      ["<p>x</p><SCRIPT src=x.js></SCRIPT>", "html contains a script element"],
      ["<svg><svg:script>alert(1)</svg:script></svg>", "html contains a script element"],
      ['<img src="x.png" onerror="alert(1)">', "html contains an event handler attribute"],
      ["<img/src=x/ONERROR=alert(1)>", "html contains an event handler attribute"],
      ['<a title="x"onclick=alert(1)>a</a>', "html contains an event handler attribute"],
      ["<body\fonload=alert(1)>", "html contains an event handler attribute"],
      // A comment the reader may close earlier than the check would: every tag start counts.
      ['<!--><img src=x onerror=alert(1)>-->', "html contains an event handler attribute"],
      ['<p title="<img src=x onerror=alert(1)>">x</p>', "html contains an event handler attribute"],
      ['<iframe src="https://example.com"></iframe>', "html contains an iframe element"],
      ["<frameset><frame src=a.html></frameset>", "html contains a frameset element"],
      ['<object data="x.swf"></object>', "html contains an object element"],
      ['<embed src="x.swf">', "html contains an embed element"],
      ["<applet code=x></applet>", "html contains an applet element"],
      ['<base href="https://example.com/">', "html contains a base element"],
      ['<meta http-equiv="refresh" content="0;url=https://example.com">', "html contains a refresh"],
      ["<meta http-equiv=&#82;efresh content=0>", "html contains a refresh"],
      ['<form action="https://example.com/collect"><input name=p></form>', "html contains a form action"],
      ['<button formaction="https://example.com">go</button>', "html contains a form action"],
      ["<?xml-stylesheet type='text/xsl' href='x.xsl'?><p>x</p>", "html contains an xml-stylesheet instruction"],
      ["<p>\u001b(Bx</p>", "html contains a control character"],
    ];
    for (const [html, reason] of refused) expect(check("html", html), html).toBe(reason);
    expect(check("htm", "<script>x</script>")).toBe("htm contains a script element");
  });

  it("PRD-001.R65 review: refuses javascript:, vbscript: and html data URLs in any attribute, references decoded and white space dropped", () => {
    for (const href of [
      "javascript:alert(1)",
      " JavaScript:alert(1)",
      "java\tscript:alert(1)",
      "&#106;avascript&#58;alert(1)",
      "&#x6A;ava&Tab;script&colon;alert(1)",
      "jav&NewLine;ascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<p>x</p>",
      "data: text/html;base64,PHA+",
      "data:application/xhtml+xml,x",
    ]) {
      expect(check("html", `<a href="${href.replaceAll('"', "&quot;")}">x</a>`), href).toMatch(/^html contains a (javascript|vbscript|data): URL$/u);
    }
    expect(check("html", "<a href = javascript:alert(1)>x</a>")).toBe("html contains a javascript: URL");
    expect(check("html", "<a href='javascript:alert(1)'>x</a>")).toBe("html contains a javascript: URL");
    expect(check("svg", SVG('<a xlink:href="javascript:alert(1)"><text>x</text></a>'))).toBe("svg contains a javascript: URL");
  });

  it("PRD-001.R65 review: refuses css that runs script, in css files, style attributes and style elements, escapes and comments undone", () => {
    for (const css of [
      "p { width: expression(alert(1)) }",
      "p { width: EXPRESSION (alert(1)) }",
      "p { width: e\\78 pression(alert(1)) }",
      "p { width: exp/**/ression(alert(1)) }",
      "p { behavior: url(x.htc) }",
      "p { -moz-binding: url(x.xml#b) }",
      "p { background: url(javascript:alert(1)) }",
      "p { background: url('java\\script:alert(1)') }",
    ]) {
      expect(check("css", css), css).toMatch(/^css contains css that runs script/u);
      expect(check("html", `<style>${css}</style>`), css).toMatch(/^html contains css that runs script/u);
      expect(check("html", `<p style="${css.replaceAll("'", "&apos;")}">x</p>`), css).toMatch(/^html contains css that runs script/u);
    }
    expect(check("svg", SVG("<style>rect { behavior: url(x.htc) }</style>"))).toMatch(/^svg contains css that runs script/u);
    expect(check("html", '<p style="width: expr&#101;ssion(alert(1))">x</p>')).toMatch(/^html contains css that runs script/u);
  });

  it("PRD-001.R65 codex final recheck: a style element ends only at its own end tag, as HTML and XML read it (C5)", () => {
    const CSS = "p { behavior: url(x.htc) }";
    // An end tag whose name only starts with style, or has a prefix, ends nothing: it is markup inside the style element.
    for (const early of ["</styles>", "</style-x>", "</x:style>"]) {
      expect(check("html", `<style>p { color: red }${early}${CSS}</style><p>x</p>`), early).toBe("html contains a style element holding markup");
    }
    expect(check("svg", SVG(`<s:style xmlns:s="http://www.w3.org/2000/svg">p { color: red }</s:styles>${CSS}</s:style>`))).toBe("svg contains a style element holding markup");
    for (const end of ["</style>", "</STYLE>", "</style >", "</style/>"]) {
      expect(check("html", `<style>p { color: red }${end}<p>Notes on behavior: a talk</p>`), end).toBeUndefined();
    }
    expect(check("svg", SVG(`<s:style xmlns:s="http://www.w3.org/2000/svg">p { color: red }</s:style ><text>behavior: a talk</text>`))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: css hidden by a prefixed range, a commented or CDATA end tag, or a nested style is checked (C5)", () => {
    const OPEN = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg">';
    const refused = "svg contains a style element holding markup";
    // A prefixed style holding an unprefixed one that HTML ends later.
    expect(check("html", "<s:style><style></s:style>x{behavior:url(x.htc)}</style>")).toBe("html contains a style element holding markup");
    for (const hidden of ["<!-- </s:style> -->", "<![CDATA[ </s:style> ]]>", "<?pi </s:style> ?>", "<s:style></s:style>"]) {
      expect(check("svg", `${OPEN}<s:style>${hidden}x{behavior:url(x.htc)}</s:style></svg>`), hidden).toBe(refused);
    }
    expect(check("svg", `${OPEN}<s:style> a{} </s:style><text>Notes on behavior: a talk</text></svg>`)).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: a style element holds no markup but its own end tag (C5)", () => {
    const MARKUP = "svg contains a style element holding markup";
    const markup = [
      "x{behav<b/>ior:url(x.htc)}",
      "x{width:expr<x></x>ession(alert(1))}",
      "x{width:expr<!---->ession(alert(1))}",
      "x{behav<?x?>ior:url(x.htc)}",
      "<![CDATA[x{beha]]><![CDATA[vior:url(x.htc)}]]>",
      "x{background:url(java<!-- c -->script:alert(1))}",
      "<![CDATA[ rect { fill: red } ]]>",
      "<!-- rect { fill: red } -->",
      "<?x?>rect{}",
      "<style>a{}</style>",
      "x{}<_x/>",
    ];
    for (const css of markup) {
      expect(check("svg", SVG(`<style>${css}</style><rect/>`)), css).toBe(MARKUP);
    }
    expect(check("html", "<style>p{}</style-x>q{}</style>")).toBe("html contains a style element holding markup");
    expect(check("svg", SVG("<style>rect { fill: red } a > b { color: blue }</style><rect/>"))).toBeUndefined();
    // Any other `<` refuses, a media range included: XML allows no raw `<` in text anyway.
    expect(check("html", "<style>@media (width < 600px) { p { color: red } }</style><p>x</p>")).toBe("html contains a style element holding markup");
    expect(check("svg", SVG("<style>rect { fill: red }</style ><text>Notes on behavior: a talk</text>"))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: a style element's css starts after its start tag, whose attributes hold no < or > (C5)", () => {
    const MARKUP = "html contains a style element holding markup";
    for (const start of ['<style title="</style>">', "<style title='a>b'>", '<style title="<b>">', "<style title=a<b>", '<style "x">', "<style title=a\"b>", '<style title="x'])
      expect(check("html", `${start}x{behavior:url(x.htc)}</style><p>x</p>`), start).toBe(MARKUP);
    expect(check("html", `<style title='x' media="screen" data-x=y>p { color: red }</style><p>Notes on behavior: a talk</p>`)).toBeUndefined();
    expect(check("svg", SVG('<s:style xmlns:s="http://www.w3.org/2000/svg"/><rect/>'))).toBeUndefined();
  });

  it("PRD-001.R65 review: refuses svg scripts, handlers, foreignObject, handler elements and animated links", () => {
    const refused: readonly [string, string][] = [
      [SVG("<script>alert(1)</script>"), "svg contains a script element"],
      [SVG("<script><![CDATA[alert(1)]]></script>"), "svg contains a script element"],
      [SVG('<circle r="1"/>', ' onload="alert(1)"'), "svg contains an event handler attribute"],
      [SVG('<circle r="1" xlink:onclick="alert(1)"/>'), "svg contains an event handler attribute"],
      [SVG('<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>'), "svg contains a foreignobject element"],
      [SVG('<handler type="application/ecmascript">alert(1)</handler>'), "svg contains a handler element"],
      [SVG('<a><animate attributeName="href" values="javascript:alert(1)"/><text>x</text></a>'), "svg contains an animated link or event handler"],
      [SVG('<set attributeName="xlink:href" to="https://example.com"/>'), "svg contains an animated link or event handler"],
      [SVG('<set attributeName="onclick" to="alert(1)"/>'), "svg contains an animated link or event handler"],
      [`<?xml-stylesheet type="text/xsl" href="x.xsl"?>${SVG("")}`, "svg contains an xml-stylesheet instruction"],
    ];
    for (const [svg, reason] of refused) expect(check("svg", svg), svg).toBe(reason);
  });

  it("PRD-001.R65 review: plain svg, html and css pass, including prose about scripts and inert links", () => {
    const svg = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!-- Created with an editor (https://example.com/) -->',
      SVG(
        '<defs><linearGradient id="g"><stop offset="0" style="stop-color:#fff;stop-opacity:1"/></linearGradient><style>.a { fill: url(#g); }</style></defs>' +
          '<rect class="a" width="10" height="10" style="fill:url(#g)"/><image xlink:href="p.png" width="1" height="1"/>' +
          '<a href="https://example.com/docs?a=1&amp;b=2"><text>JavaScript: the guide, on one page</text></a><animate attributeName="opacity" values="0;1" dur="1s"/>',
        ' width="10" height="10" viewBox="0 0 10 10" version="1.1"',
      ),
    ].join("\n");
    expect(check("svg", svg)).toBeUndefined();
    const html = [
      "<!doctype html>",
      '<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Type" content="text/html; charset=utf-8">',
      "<title>Notes on JavaScript: a talk</title><style>body { font: 14px sans-serif } /* the expected behavior */ a:hover { color: red }</style></head>",
      '<body><h1 class="t" id="top">Turn on = off</h1><p>Use <code>&lt;script&gt;</code> and <code>el.onclick = f</code> with care.</p>',
      '<a href="https://example.com/?q=javascript">link</a> <a href="#top">top</a> <img src="data:image/png;base64,iVBORw0KGgo=" alt="x">',
      "<form><input name=q></form></body></html>",
    ].join("\n");
    expect(check("html", html)).toBeUndefined();
    expect(check("css", "@import url(base.css);\n/* comments */ a { color: #333; background: url(data:image/png;base64,iVBORw0KGgo=) }")).toBeUndefined();
    expect(activeContent("md", "<script>alert(1)</script>")).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: xht, xhtml, xml and any extension configured as markup or css get the same check (D5)", () => {
    const script = '<x xmlns:h="http://www.w3.org/1999/xhtml"><h:script>alert(1)</h:script></x>';
    for (const extension of ["xht", "xhtml", "xml"]) expect(activeContent(extension, script)?.message, extension).toBe(`${extension} contains a script element`);
    for (const mediaType of ["text/html", "text/xml", "application/xml", "application/xhtml+xml", "image/svg+xml", "application/rss+xml"]) {
      expect(activeContent("page", script, mediaType)?.message, mediaType).toBe("page contains a script element");
    }
    expect(activeContent("look", "p { behavior: url(x.htc) }", "text/css")?.message).toBe("look contains css that runs script (behavior:)");
    expect(activeContent("txt", script, "text/plain")).toBeUndefined();
    expect(activeContent("md", script, "text/markdown")).toBeUndefined();
    expect(activeContent("xml", '<?xml version="1.0"?><notes><note id="1">a &amp; b</note></notes>', "text/xml")).toBeUndefined();
  });

  it("PRD-001.R65 codex recheck: an extension and a configured type of different grammars get both checks (TASK-007 AC-2)", () => {
    const script = '<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>';
    expect(activeContent("xhtml", script, "text/css")?.message).toBe("xhtml contains a script element");
    expect(activeContent("svg", '<svg onload="alert(1)"/>', "text/css")?.message).toBe("svg contains an event handler attribute");
    expect(activeContent("css", script, "text/html")?.message).toBe("css contains a script element");
    expect(activeContent("xhtml", "p { behavior: url(x.htc) }", "text/css")?.message).toBe("xhtml contains css that runs script (behavior:)");
    expect(activeContent("xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><p>a</p></html>', "text/css")).toBeUndefined();
    expect(activeContent("css", "p { color: red }", "text/html")).toBeUndefined();
  });

  it("PRD-001.R65 review: an svg part of a docx is held to the same rule", () => {
    const docx = (svg: string): Buffer =>
      zip([
        { name: "[Content_Types].xml", data: contentTypes(DOCX_MAIN).replace("</Types>", '<Override PartName="/word/media/image1.svg" ContentType="image/svg+xml"/></Types>') },
        { name: "word/document.xml", data: "<w:document/>" },
        packageRels("word/document.xml"),
        { name: "word/media/image1.svg", data: svg },
      ]);
    expect(checkUpload("docx", docx(SVG('<rect width="1" height="1"/>')), LIMITS)).toBeUndefined();
    expect(checkUpload("docx", docx(SVG('<rect width="1" height="1" onclick="alert(1)"/>')), LIMITS)?.message).toBe("docx has an svg part that contains an event handler attribute");
    const entity = '<!DOCTYPE svg [<!ENTITY x "&#60;script&#62;alert(1)&#60;/script&#62;">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>';
    expect(checkUpload("docx", docx(entity), LIMITS)?.message).toBe("docx holds an image part its content does not match");
  });

  it("PRD-001.R65 review (sec-review DTD): a DTD internal subset or an entity or attribute-list declaration refuses", () => {
    const script = '<!ENTITY x "&#60;script&#62;alert(1)&#60;/script&#62;">';
    for (const extension of ["svg", "html"]) {
      expect(activeContent(extension, `<!DOCTYPE svg [${script}]><svg>&x;</svg>`)?.message).toBe(`${extension} contains a DTD internal subset`);
      expect(activeContent(extension, `<!doctype svg\n  [ <!ATTLIST svg onload CDATA "alert(1)"> ]><svg/>`)?.message).toBe(`${extension} contains a DTD internal subset`);
      expect(activeContent(extension, `<svg>${script}&x;</svg>`)?.message).toBe(`${extension} contains an entity or attribute-list declaration`);
    }
    expect(activeContent("svg", '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg/>')).toBeUndefined();
    expect(activeContent("html", "<!doctype html><p>[x]</p>")).toBeUndefined();
  });

  it("PRD-001.R65 review (M1): a token inside a quoted value or text hides no attribute after it", () => {
    const refused: readonly [string, string, string][] = [
      ["html", '<meta x="y style=z"http-equiv=refresh content=0;url=https://example.com/>', "html contains a refresh"],
      ["html", "<meta x='y style=z'http-equiv=refresh content=0;url=https://example.com/>", "html contains a refresh"],
      ["html", '<meta x="y attributename=z"http-equiv=refresh content=0>', "html contains a refresh"],
      ["html", "<p> style=a<meta/http-equiv=refresh content=0;url=https://example.com/>", "html contains a refresh"],
      ["svg", SVG('<set x="y style=z"attributeName=href to=https://example.com/ />'), "svg contains an animated link or event handler"],
      ["svg", SVG("<set x='y title=z'attributeName=onclick to=alert(1) />"), "svg contains an animated link or event handler"],
      ["html", '<p x="y title=z"style=width:expression(alert(1))>x</p>', "html contains css that runs script (expression()"],
      ["html", '<p x="y style=a/*"style=width:expr/**/ession(alert(1))>x</p>', "html contains css that runs script (expression()"],
    ];
    for (const [extension, text, reason] of refused) expect(check(extension, text), text).toBe(reason);
    expect(check("html", '<p title="a style=b"class=c style=color:red>x</p>')).toBeUndefined();
    // Each token after a quote reads to the end of the run again; past VALUE_FACTOR reads of the text the check refuses.
    expect(check("html", `<a style=${'x"style='.repeat(1000)}`)).toBe("html contains attribute values too complex to check");
  });

  it("PRD-001.R65 codex recheck: refuses markup and css that load a resource from elsewhere on open (TASK-007 AC-4)", () => {
    const EXTERNAL = (what: string): string => `contains an external resource (${what})`;
    const INLINE = (what: string): string => `contains an inline data URL that is not allowed here (${what})`;
    const refused: readonly [string, string, string][] = [
      ["html", '<link rel="stylesheet" href="https://example.com/x.css">', EXTERNAL("href")],
      ["html", "<link rel=stylesheet href=//example.com/x.css>", EXTERNAL("href")],
      ["html", '<link rel="stylesheet" href="data:text/css,p{}">', INLINE("href")],
      ["html", '<img src="https://example.com/p.png">', EXTERNAL("src")],
      ["html", '<img src="&#104;ttps://example.com/p.png">', EXTERNAL("src")],
      ["html", '<img src="http:example.com/p.png">', EXTERNAL("src")],
      ["html", '<img src=" \\\\host\\share\\p.png">', EXTERNAL("src")],
      ["html", '<img src="/\\host/p.png">', EXTERNAL("src")],
      ["html", '<img src="p.png" srcset="p2.png 2x, https://example.com/p.png 3x">', EXTERNAL("srcset")],
      ["html", '<video poster="https://example.com/p.png"></video>', EXTERNAL("poster")],
      ["html", '<body background="https://example.com/b.png">', EXTERNAL("background")],
      ["html", '<p style="background: url(https://example.com/b.png)">x</p>', EXTERNAL("css")],
      ["html", '<p style="background: url(\\68ttps://example.com/b.png)">x</p>', EXTERNAL("css")],
      ["html", '<style>@import "https://example.com/x.css";</style><p>x</p>', EXTERNAL("css")],
      ["html", "<style>@import url( //example.com/x.css );</style><p>x</p>", EXTERNAL("css")],
      ["html", '<style>p { background: image-set("p.png" 1x, "https://example.com/p.png" 2x) }</style><p>x</p>', EXTERNAL("css")],
      ["html", "<style>@font-face { font-family: f; src: url(https://example.com/f.woff2) }</style><p>x</p>", EXTERNAL("css")],
      ["html", '<meta http-equiv="Link" content="&lt;https://example.com/x.css&gt;; rel=stylesheet">', "contains a Link header"],
      ["svg", SVG('<image href="https://example.com/p.png" width="1" height="1"/>'), EXTERNAL("href")],
      ["svg", SVG('<use xlink:href="https://example.com/s.svg#a"/>'), EXTERNAL("href")],
      ["svg", SVG('<rect fill="url(https://example.com/s.svg#g)" width="1" height="1"/>'), EXTERNAL("css")],
      ["svg", SVG('<image href="p.png"/>', ' xml:base="https://example.com/"'), "contains an xml:base attribute"],
      // An a or area tag lets an external href through only where no reader can place it on another tag.
      ["html", '<link rel=stylesheet title=<a href="https://example.com/x.css">', EXTERNAL("href")],
      ["html", '<link title=">" x=<a href="https://example.com/x.css" rel=stylesheet>', EXTERNAL("href")],
      ["html", '<link z="<p>" x=<a href=https://example.com/x.css rel=stylesheet>', EXTERNAL("href")],
      // Before an external link, a tag no reader can end one way refuses, a quoted > included.
      ["html", '<p title="a > b"><a href="https://example.com/">x</a></p>', EXTERNAL("href")],
      ["html", '<p>x</p> href="https://example.com/x.css"', EXTERNAL("href")],
      ["css", '@import "https://example.com/x.css";', EXTERNAL("css")],
      ["css", "p { background: url('//example.com/b.png') }", EXTERNAL("css")],
    ];
    for (const [extension, text, reason] of refused) expect(check(extension, text), text).toBe(`${extension} ${reason}`);
    const passed: readonly [string, string][] = [
      ["html", '<p title="x"><a href="https://example.com/">x</a> <a href=//example.com/b>b</a></p><map><area href="https://example.com/" shape=rect coords="0,0,1,1"></map>'],
      ["html", '<p title="a > b">x</p><a href="#top">top</a>'],
      ["html", '<link rel="stylesheet" href="style.css"><img src="images/p.png" srcset="images/p2.png 2x" alt=""><img src="data:image/png;base64,iVBORw0KGgo="><a href="#top">top</a>'],
      ["svg", SVG('<a xlink:href="https://example.com/"><text>x</text></a><use href="#icon"/><image href="p.png" width="1" height="1"/><rect fill="url(#g)"/>')],
      ["css", '@namespace svg url(http://www.w3.org/2000/svg);\n@font-face { font-family: f; src: url(data:font/woff2;base64,AAAA) }\na[href^="http://"]::after { content: " (" attr(href) ")" }'],
    ];
    for (const [extension, text] of passed) expect(check(extension, text), text).toBeUndefined();
  });

  const EXTERNAL_CSS = (extension: string): string => `${extension} contains an external resource (css)`;
  const refusesAsCss = (cases: readonly [string, string][]): void => {
    for (const [extension, text] of cases) expect(check(extension, text), text).toBe(EXTERNAL_CSS(extension));
  };

  it("PRD-001.R65 Fable review: an @import split by a comment refuses, a /* in an earlier string apart (TASK-012 AC-1)", () => {
    refusesAsCss([
      ["css", '@import "/*.css"; @import/**/"https://example.com/x.css";'],
      ["css", "@import '/*.css'; @import/**/'//example.com/x.css';"],
      ["html", '<style>@import "/*.css"; @import/**/"https://example.com/x.css";</style><p>x</p>'],
    ]);
  });

  it("PRD-001.R65 Fable review: a css URL refuses after leading C0 controls, as a URL parser drops them (TASK-012 AC-2)", () => {
    refusesAsCss([
      ["css", 'body{background:url("\\1 https://example.com/x.png")}'],
      ["css", "body{background:url(\\1f //example.com/x.png)}"],
      ["css", '@import "\\1 https://example.com/x.css";'],
      ["css", 'p{background:image-set("\\1f\\1 https://example.com/x.png" 1x)}'],
      ["html", "<body style='background:url(\"\\1 https://example.com/x.png\")'>x</body>"],
      ["svg", SVG('<style>rect{fill:url("\\1 https://example.com/p.svg#a")}</style><rect/>')],
    ]);
  });

  it("PRD-001.R65 Fable review: an escaped @namespace, or one past a { or in a style attribute, exempts no url() (TASK-012 AC-3)", () => {
    refusesAsCss([
      ["css", 'li{list-style:\\@namespace url("https://example.com/x.png")}'],
      ["css", "li{list-style:\\@namespace url(https://example.com/x.png)}"],
      ["css", "li{list-style:\\40 namespace url(//example.com/x.png)}"],
      ["css", "p{color:red}\n@namespace x url(https://example.com/x.png);"],
      ["css", '@media all { li { list-style: x } } @namespace url("https://example.com/x.png");'],
      ["html", "<ul><li style='list-style:\\@namespace url(\"https://example.com/x.png\")'>x</li></ul>"],
      ["html", "<ul><li style='list-style:\\@namespace url(https://example.com/x.png)'>x</li></ul>"],
      ["svg", SVG('<rect style="list-style:\\@namespace url(https://example.com/x.png)"/>')],
    ]);
    const namespaces = [
      '@charset "utf-8";\n/* namespaces */\n@namespace url(http://www.w3.org/1999/xhtml);\n@namespace svg "http://www.w3.org/2000/svg";',
      '@namespace d url( "http://example.com/dtds/dictionary.rng" );\n@namespace epub "http://example.com/ops";\nsvg|rect, d|entry { fill: red }',
    ];
    for (const css of namespaces) {
      expect(check("css", css), css).toBeUndefined();
      expect(check("html", `<style>${css}</style><p>x</p>`), css).toBeUndefined();
    }
  });

  it("PRD-001.R65 Fable review: a quoted URL from elsewhere refuses wherever a reader may take a string as one, so a custom property cannot carry one into an image function (TASK-012 AC-4)", () => {
    refusesAsCss([
      ["css", ':root{--u:"https://example.com/x.png"} body{background:image-set(var(--u) 1x)}'],
      ["css", "body{--u:'//example.com/x.png';background:src(var(--u))}"],
      ["css", ':root{--u:"\\68ttps://example.com/x.png"}'],
      ["css", ':root{--u: "a.png" 1x,"https://example.com/x.png" 2x}'],
      ["css", ':root{--e:;--u:var(--e)"https://example.com/x.png"}'],
      ["css", 'p{background:image(rtl "https://example.com/x.png")}'],
      ["css", 'p{background:image-set(/* x */ "https://example.com/x.png" 1x)}'],
      ["html", "<html style='--u:\"https://example.com/x.png\"'><body style='background:image-set(var(--u) 1x)'>x</body></html>"],
      ["html", '<html style="--u:&quot;https://example.com/x.png&quot;"><body>x</body></html>'],
      ["html", '<style>:root{--u:"https://example.com/x.png"}</style><p style="background:image-set(var(--u) 1x)">x</p>'],
      ["svg", SVG('<style>:root{--u:"https://example.com/x.png"}</style><rect/>')],
      // Accepted false refusals: a string after a colon that starts like a scheme, and such a quoted URL in a comment.
      ["css", 'p::before{content:"Note: "}'],
      ["css", '/* source: "https://example.com/" */ p{color:red}'],
    ]);
    const passed = [
      'a[href^="http://"]::after, a[href^=\'mailto:\'], a[href *= "//"] { content: " (" attr(href) ")" }',
      'p { font-family: "Helvetica Neue", sans-serif; background: image-set("p.png" 1x, "data:image/png;base64,iVBORw0KGgo=" 2x) }',
      'q::before { content: "\\201C" } p::after { content: " (see http://example.com)" } /* don\'t change this: */',
      ':root { --u: "images/p.png" } p { background: image-set(var(--u) 1x) }',
      "/* theme 'A Name'\n   https://example.com/theme */ p { color: red }",
      "i { background: url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' xmlns:xlink='http://www.w3.org/1999/xlink' xml:space='preserve'%3E%3C/svg%3E\") }",
      // A comment loads nothing, so a quote after a name or `=` inside one passes since round H (refused before 9c9e130).
      '/*image() x="Note:"*/ p { color: red }',
    ];
    for (const css of passed) expect(check("css", css), css).toBeUndefined();
  });

  it("PRD-001.R65 security review: a quoted URL refuses after any character but a name or =, so { and ; hide none (TASK-012 AC-4)", () => {
    refusesAsCss([
      ["css", ':root{--u:{"https://example.com/x.png"}}'],
      ["css", ':root{--a:x;"https://example.com/x.png"}'],
      ["css", 'p{background:if(media(print): none;"https://example.com/x.png")}'],
      ["css", 'p{--u:["https://example.com/x.png"]}'],
      ["css", 'p{--u:x!"https://example.com/x.png"}'],
      ["css", 'p{--u:%"//example.com/x.png"}'],
      ["css", 'p{--u:""\n"https://example.com/x.png"}'],
      ["html", '<p style=\'--u:{"https://example.com/x.png"}\'>x</p>'],
    ]);
    expect(check("css", '@namespace svg "http://www.w3.org/2000/svg";\nsvg|a[href="http://example.com/"] { color: red }')).toBeUndefined();
    expect(check("css", 'p { position: fixed; /* "top: 0; right: 0;" would be better */ }')).toBeUndefined();
    refusesAsCss([["css", 'p { --u: /**/*"https://example.com/x.png" }']]);
  });

  it("PRD-001.R65 Fable review G: css holding a C0 control but tab, line feed, form feed or carriage return refuses, as markup does (TASK-012 AC-10)", () => {
    const refused = [
      // ISO-2022-JP, named by @charset or by the html that links the sheet, drops ESC ( B, so the reader sees what the UTF-8 reading hides.
      '@charset "iso-2022-jp";@import \u001b(B"https://example.com/x.css";',
      '@charset "iso-2022-jp";body{background:url(\u001b(Bhttps://example.com/x.png)}',
      "p{color:red}\u001b$Bp{color:blue}",
      "p{color:red}\u000e",
      "p{color:red}\u0000",
      "p{color:red}\u000b",
      "p{color:red}\u007f",
    ];
    for (const css of refused) expect(check("css", css), JSON.stringify(css)).toBe("css contains a control character");
    expect(activeContent("txt", refused[0] ?? "", "text/css")?.message).toBe("txt contains a control character");
    expect(check("css", "p {\n\tcolor: red;\f}\r\n")).toBeUndefined();
  });

  it("PRD-001.R65 Fable review G: text the check passes reads in no legacy encoding with ASCII the UTF-8 reading lacks (TASK-012 AC-11)", () => {
    // ASCII text with the shift sequences of ISO-2022-JP and ISO-2022-KR: passed, each decoder must read its ASCII as UTF-8 does.
    const shifts = ["\u001b(B", "\u001b(J", "\u001b(I", "\u001b$@", "\u001b$B", "\u001b$)C", "\u000e", "\u000f"];
    const misread: string[] = [];
    for (const shift of shifts) {
      const texts: readonly [string, string][] = [
        ["css", `@import ${shift}"https://example.com/x.css";`],
        ["css", `p{background:url(${shift}https://example.com/x.png)}`],
        ["html", `<p>${shift}x</p>`],
        ["svg", SVG(`<text>${shift}x</text>`)],
      ];
      for (const [extension, text] of texts) {
        if (activeContent(extension, text) !== undefined) continue;
        const bytes = Buffer.from(text, "utf8");
        for (const encoding of LEGACY_ENCODINGS) {
          // UTF-16 reads no ASCII from text without a zero byte (below).
          const want = encoding.startsWith("utf-16") ? "" : asciiOf(text);
          if (asciiOf(new TextDecoder(encoding).decode(bytes)) !== want) misread.push(`${encoding}: ${JSON.stringify(text)}`);
        }
      }
    }
    expect(misread).toEqual([]);
    // Every valid UTF-8 ending of non-ASCII text, then each ASCII character but line feed: a decoder may only take
    // that character as a trail byte (0x40 to 0x7E: GBK, gb18030, Big5, Shift_JIS, EUC-KR), never read other ASCII.
    const lines = trailCorpus();
    const bytes = Buffer.from(lines.join("\n"), "utf8");
    for (const encoding of LEGACY_ENCODINGS) {
      const read = new TextDecoder(encoding).decode(bytes);
      // UTF-16 reads a code unit below 0x80 only from a zero byte, a control the check refuses.
      if (encoding.startsWith("utf-16")) {
        if (asciiOf(read) !== "") misread.push(`${encoding}: ASCII from text without a zero byte`);
        continue;
      }
      const out = read.split("\n");
      if (out.length !== lines.length) misread.push(`${encoding}: ${String(out.length)} lines for ${String(lines.length)}`);
      for (const [i, line] of lines.entries()) {
        const want = asciiOf(line);
        const got = asciiOf(out[i] ?? "");
        if (got !== want && !(got === "" && /^[@-~]$/u.test(want))) misread.push(`${encoding}: ${JSON.stringify(line)} read as ${JSON.stringify(out[i])}`);
      }
    }
    expect(misread.slice(0, 5)).toEqual([]);
  }, 60_000);

  it("PRD-001.R65 Fable review G: a quoted URL from elsewhere refuses in any attribute value, as svg presentation attributes and animations take css (TASK-012 AC-12)", () => {
    refusesAsCss([
      ["svg", SVG('<rect width="9" height="9" mask="image-set(\'https://example.com/x.png\' 1x)"/>')],
      ["svg", SVG('<rect cursor="image-set(\'//example.com/x.png\' 1x), auto"/>')],
      ["svg", SVG('<rect><set attributeName="mask" to="image-set(\'https://example.com/x.png\' 1x)"/></rect>')],
      ["svg", SVG('<rect mask="image(rtl &quot;https://example.com/x.png&quot;)"/>')],
      ["svg", SVG('<rect mask=\'image-set("\\68ttps://example.com/x.png" 1x)\'/>')],
      ["svg", SVG('<rect><animate attributeName="cursor" values="auto;image-set(&#39;https://example.com/x.png&#39; 1x)"/></rect>')],
      ["html", '<svg><rect mask="image-set(\'https://example.com/x.png\' 1x)"/></svg>'],
    ]);
    const passed = [
      SVG('<rect mask="image-set(\'m.png\' 1x)" cursor="url(#c), auto" fill="url(#g)"/><text font-family="\'Helvetica Neue\', sans-serif">x</text>'),
      SVG('<a href="https://example.com/" title="He said \'see https://example.com/\'"><text>x</text></a>'),
    ];
    for (const svg of passed) expect(check("svg", svg), svg).toBeUndefined();
  });

  it("PRD-001.R65 Fable review H: an unquoted attribute value ends only at ASCII white space or >, as HTML ends it (TASK-012 AC-14)", () => {
    // Non-ASCII white space (U+00A0, U+1680, U+3000) is part of an unquoted value to an HTML reader.
    for (const space of ["\u00a0", "\u1680", "\u3000"]) {
      refusesAsCss([
        ["html", `<p style=/*${space}*/background:image-set('https://example.com/x.png'1x)>x</p>`],
        ["html", `<svg><rect mask=/*${space}*/image-set('https://example.com/x.png'1x)></svg>`],
        ["html", `<svg><rect mask=${space}'x'image-set('https://example.com/x.png'1x)></svg>`],
      ]);
    }
    expect(check("html", '<p title=a\u00a0b class=c>x</p><img src="images/p.png" alt="">')).toBeUndefined();
  });

  it("PRD-001.R65 Fable review H: a tag or prefix name ends only at ASCII white space, as XML readers accept U+1680 in a name (TASK-012 AC-15)", () => {
    const ns = ' xmlns:a\u1680="http://www.w3.org/2000/svg"';
    expect(check("svg", SVG("<a\u1680:script/>", ns))).toBe("svg contains a script element");
    expect(check("svg", SVG('<a\u1680:image href="https://example.com/x.png"/>', ns))).toBe("svg contains an external resource (href)");
    refusesAsCss([["svg", SVG("<a\u1680:style>p{background:image-set('https://example.com/x.png' 1x)}</a\u1680:style>", ns)]]);
  });

  it("PRD-001.R65 Fable review H: the @namespace url() exemption holds only in a style sheet, never across markup text (TASK-012 AC-16)", () => {
    refusesAsCss([
      ["svg", SVG('<rect mask="\\@namespace url(https://example.com/x.png)"/>')],
      ["svg", SVG('<rect mask="@namespace url(https://example.com/x.png)"/>')],
      ["html", '<p title="@namespace url(https://example.com/x.png)">x</p>'],
    ]);
    expect(check("css", "@namespace url(http://www.w3.org/1999/xhtml);")).toBeUndefined();
    expect(check("svg", SVG('<style>@namespace svg "http://www.w3.org/2000/svg";</style><rect/>'))).toBeUndefined();
  });

  it("TASK-019 AC-1: inline data of an image, font, audio or video type passes, but not a +xml document, a fragment, use, a non-icon link or @import", () => {
    const BAD = (extension: string, what: string): string => `${extension} contains an inline data URL that is not allowed here (${what})`;
    const FRAGMENT = (extension: string, what: string): string => `${extension} contains an inline data URL with a fragment (${what})`;
    const svg = "data:image/svg+xml;base64,PHN2Zy8+";
    // A: every 0.3.0 type passes, svg included, in css and in attributes.
    const passed: readonly [string, string][] = [
      ["css", `i { background: url("${svg}") }`],
      ["css", "@font-face { font-family: f; src: url(data:font/woff2;base64,AA) }"],
      ["css", "@font-face { font-family: f; src: url(data:application/font-woff;base64,AA), url(data:application/x-font-ttf;base64,AA) }"],
      ["css", "a { background: url(data:image/avif;base64,AA), url(data:image/bmp;base64,AA), url(data:image/x-icon;base64,AA), url(data:image/jpg;base64,AA) }"],
      ["html", `<img src="${svg}"><img src="data:image/avif;base64,AA" srcset="data:image/png;base64,AA 2x">`],
      ["html", '<video src="data:video/mp4;base64,AA" poster="data:image/png;base64,AA"></video><audio src="data:audio/mpeg;base64,AA"></audio>'],
      ["html", '<picture><source srcset="data:image/webp;base64,AA"></picture><input type="image" src="data:image/png;base64,AA"><body background="data:image/png;base64,AA">'],
      ["svg", SVG('<image width="1" height="1" xlink:href="data:image/png;base64,iVBORw0KGgo="/><image href="data:image/svg+xml;base64,PHN2Zy8+"/>')],
      ["html", '<link rel="icon" href="data:image/x-icon;base64,AA"><link rel="shortcut  ICON" href="data:image/vnd.microsoft.icon;base64,AA"><link rel="apple-touch-icon" href="data:image/png;base64,AA">'],
      ["html", '<img src="data:image/png;base64,AA%23x">'],
    ];
    for (const [extension, text] of passed) expect(check(extension, text), text).toBeUndefined();
    // A: other types, no type and +xml subtypes (but image/svg+xml) refuse.
    const types = ["text/css", "text/html", "application/octet-stream", "application/xhtml+xml", "font/svg+xml", "application/font-x+xml", "video/svg+xml", "image/png+xml", "image/foo+xml"];
    for (const type of types) {
      expect(check("css", `a { background: url(data:${type},x) }`), type).toBe(BAD("css", "css"));
      expect(check("html", `<img src="data:${type},x">`), type).toBe(BAD("html", "src"));
    }
    expect(check("css", "a { background: url(data:,x) }")).toBe(BAD("css", "css"));
    expect(check("html", '<video src="data:video/svg+xml,x"></video>')).toBe(BAD("html", "src"));
    expect(check("html", '<rect style="filter:url(data:font/svg+xml,x#f)"/>')).toBe(BAD("html", "css"));
    expect(check("svg", SVG('<rect filter="url(data:application/font-x+xml,x#f)"/>'))).toBe(BAD("svg", "css"));
    // B: a fragment refuses everywhere, `%23` does not.
    const fragments: readonly string[] = [
      `<rect filter="url(${svg}#f)"/>`,
      `<rect mask="url(${svg}#m)"/>`,
      `<rect fill="url(${svg}#g)"/>`,
      `<style>rect{clip-path:url(${svg}#c)}</style>`,
      `<rect style="filter:url('${svg}#f')"/>`,
      "<rect filter=\"url('data:image/svg+xml,x#f')\"/>",
    ];
    for (const inner of fragments) expect(check("svg", SVG(inner)), inner).toBe(FRAGMENT("svg", "css"));
    expect(check("css", "a { filter: url(data:font/svg+xml,x#f) }")).toBe(BAD("css", "css"));
    expect(check("css", "a { filter: url(data:image/png,x#f) }")).toBe(FRAGMENT("css", "css"));
    expect(check("svg", SVG(`<image href="${svg}#x"/>`))).toBe(FRAGMENT("svg", "href"));
    expect(check("html", `<a href="${svg}#x">x</a>`)).toBe(FRAGMENT("html", "href"));
    expect(check("html", '<img src="data:image/png;base64,AA#x">')).toBe(FRAGMENT("html", "src"));
    expect(check("html", '<img srcset="a.png 1x, data:image/png,AA#x 2x">')).toBe(FRAGMENT("html", "srcset"));
    // Browsers split srcset on ASCII white space only: a no-break space stays inside the URL, before its fragment.
    expect(check("html", "<img srcset=data:image/svg+xml,x\u00a0#f>")).toBe(FRAGMENT("html", "srcset"));
    // B: a `)` or the other quote inside a quoted URL, or an escape, does not end it.
    const hidden: readonly string[] = [
      '<rect filter="url(&quot;data:image/svg+xml,a)#f&quot;)"/>',
      '<rect filter="url(\'data:image/svg+xml,&quot;x&quot;#f\')"/>',
      '<rect filter="url(data:image/svg+xml,a\\29 b#f)"/>',
      '<rect filter="url(data:image/svg+xml,a\\23 f)"/>',
      '<rect filter="url(&quot;data:image/svg+xml,a\\22 b#f&quot;)"/>',
      '<style>rect{filter:url("data:image/svg+xml,a)b#f")}</style>',
      "<style>rect{filter:url('data:image/svg+xml,\"x\"#f')}</style>",
      "<style>rect{filter:url(data:image/svg+xml,a\\29 b#f)}</style>",
      '<style>rect{background:image-set("data:image/svg+xml,a)b#f" 1x)}</style>',
    ];
    for (const inner of hidden) expect(check("svg", SVG(inner)), inner).toBe(FRAGMENT("svg", "css"));
    expect(check("css", 'a{filter:url("data:image/svg+xml,a)b%23f")}')).toBeUndefined();
    expect(check("css", "a{background:url(data:image/png;base64,AA) no-repeat;fill:url(#g)}")).toBeUndefined();
    expect(check("svg", SVG('<rect filter="url(&quot;data:image/svg+xml,a)b%23f&quot;)"/>'))).toBeUndefined();
    // B: the scheme and the attribute may be spelled any way, and each URL is judged alone.
    const spelled: readonly string[] = [
      '<rect filter="url(DATA:image/svg+xml,x#f)"/>',
      '<rect fill="url(Data:image/svg+xml;base64,PHN2Zy8+#g)"/>',
      '<rect mask="url(&#68;ata:image/svg+xml,x#m)"/>',
      '<rect><animate attributeName="filter" values="url(DATA:image/svg+xml,x#f)"/></rect>',
      '<rect filter="url(data:image/png;base64,AA) url(data:image/svg+xml,x#f)"/>',
      '<rect filter="url(&quot;data:image/png,x&quot;) url(&quot;data:image/svg+xml,x#f&quot;)"/>',
      '<rect filter="url(&quot;data:image/png,x) url(data:image/svg+xml,x#f)"/>',
      '<rect filter="/*url(&quot;data:image/png,x*/ url(data:image/svg+xml,x#f)"/>',
      '<style>rect{filter:url(data:image/png,x);fill:url(DATA:image/svg+xml,x#f)}</style>',
      // A raw # in an inline svg refuses too (it fails closed); `%23` passes.
    ];
    for (const inner of spelled) expect(check("svg", SVG(inner)), inner).toBe(FRAGMENT("svg", "css"));
    expect(check("css", `a{background:url("data:image/svg+xml;utf8,<svg fill='#fff'/>")}`)).toBe(FRAGMENT("css", "css"));
    expect(check("svg", SVG('<rect filter="url(data:image/png,x) url(data:image/png,y) url(#g)"/>'))).toBeUndefined();
    expect(check("svg", SVG('<rect fill="url(DATA:image/svg+xml,%3Csvg fill=%27%23fff%27/%3E)"/>'))).toBeUndefined();
    // A list's `#` counts only in its own data candidate.
    expect(check("html", '<img srcset="a.png#x 1x, data:image/png;base64,AA 2x">')).toBeUndefined();
    expect(check("html", '<img srcset="a.png 1x, data:image/png,AA#x 2x">')).toBe(FRAGMENT("html", "srcset"));
    expect(check("html", '<img srcset="data:image/svg+xml,x#f 1x">')).toBe(FRAGMENT("html", "srcset"));
    // C: use refuses every data URL.
    for (const href of [`${svg}#x`, "data:image/png;base64,AA#x", "data:image/png;base64,AA", "data:video/mp4,x"]) {
      const text = SVG(`<use href="${href}"/>`);
      expect(check("svg", text), text).toMatch(/inline data URL/u);
    }
    expect(check("svg", SVG('<use href="data:image/png;base64,AA"/>'))).toBe(BAD("svg", "href"));
    expect(check("svg", SVG('<use xlink:href="data:image/png;base64,AA"/>'))).toBe(BAD("svg", "href"));
    expect(check("svg", SVG('<use href="https://example.com/x.svg#a"/>'))).toBe("svg contains an external resource (href)");
    expect(check("svg", SVG('<use href="#x"/><use href="icons.svg#x"/><a href="data:image/png;base64,AA"><text>x</text></a>'))).toBeUndefined();
    // D: a link passes data only for an icon rel, decided per tag.
    const links: readonly string[] = [
      '<link rel="stylesheet" href="data:image/png;base64,AA">',
      '<link rel="stylesheet" href="data:text/css,p{}">',
      '<link rel="preload" href="data:image/png;base64,AA" as="image">',
      '<link rel="prefetch" href="data:font/woff2,x">',
      '<link rel="manifest" href="data:image/png;base64,AA">',
      '<link href="data:image/png;base64,AA">',
      '<link rel="icon stylesheet" href="data:image/png;base64,AA">',
      '<link title=" rel=icon" rel=stylesheet href="data:image/png;base64,AA">',
      '<link rel=icon rel=stylesheet href="data:image/png;base64,AA">',
    ];
    for (const text of links) expect(check("html", text), text).toBe(BAD("html", "href"));
    // E: @import refuses any data URL.
    for (const text of ['@import "data:font/woff2,x";', "@import 'data:font/woff2,x';", "@import url(data:font/woff2,x);", "@import url('data:image/png,x');", "@import\ndata:font/woff2,x;"]) {
      expect(check("css", text), text).toBe(BAD("css", "css"));
    }
    expect(check("css", "@import url(base.css);\na { background: url(data:image/png;base64,AA) }")).toBeUndefined();
    // The https: use href and an anchor's data: type behave as in 0.3.0.
    expect(check("html", '<a href="data:text/plain,x">x</a>')).toBeUndefined();
  });

  it("TASK-019 AC-2: every extension and media type a browser or preview renders as markup gets the markup check", () => {
    const script = "<p onclick=alert(1)>x</p>";
    for (const extension of ["svg", "html", "htm", "shtml", "shtm", "xht", "xhtml", "xml", "xsl", "xslt", "rss", "atom", "rdf", "mml", "xhtm", "mathml", "xbl", "xul"]) {
      expect(activeContent(extension, script)?.message, extension).toBe(`${extension} contains an event handler attribute`);
    }
    for (const mediaType of ["text/html", "text/xml", "application/xml", "text/xsl", "text/x-server-parsed-html", "text/xml-external-parsed-entity", "application/xml-external-parsed-entity", "multipart/related", "message/rfc822", "application/xslt+xml", "application/atom+xml"]) {
      expect(activeContent("txt", script, mediaType)?.message, mediaType).toBe("txt contains an event handler attribute");
      expect(isActiveType(mediaType), mediaType).toBe(true);
    }
    expect(activeContent("txt", script, "text/plain")).toBeUndefined();
    expect(activeContent("xsl", "<p>plain</p>")).toBeUndefined();
    expect(activeContent("shtml", "<p>plain</p>", "text/x-server-parsed-html")).toBeUndefined();
  });

  it("TASK-019 AC-3: http-equiv passes only for an inert value", () => {
    for (const value of ["x-dns-prefetch-control", "set-cookie", "default-style", "X-DNS-Prefetch-Control", "", "content-type x"]) {
      expect(check("html", `<meta http-equiv="${value}" content="on">`), value).toBe("html contains an http-equiv value that is not inert");
    }
    expect(check("html", '<meta http-equiv="x-dns-prefetch-control" content="on">')).toBe("html contains an http-equiv value that is not inert");
    expect(check("html", "<meta http-equiv=x-dns-prefetch-control content=on>")).toBe("html contains an http-equiv value that is not inert");
    for (const value of ["content-type", "Content-Type", " content-type ", "content-language", "x-ua-compatible", "content-security-policy"]) {
      expect(check("html", `<meta http-equiv="${value}" content="text/html; charset=utf-8">`), value).toBeUndefined();
    }
  });

  it("PRD-001.R65 review: the markup check scales linearly on hostile shapes", ({ annotate }) => {
    const shapes: readonly [string, (n: number) => string][] = [
      ["tag starts", (n) => "<a ".repeat(n)],
      ["unclosed quoted values", (n) => '<a title="'.repeat(n)],
      ["unquoted style values", (n) => `<a/style=${"x/style=".repeat(n)}`],
      ["unquoted values of other attributes", (n) => `<a/t=${"x/t=".repeat(n)}`],
      ["quoted values of other attributes", (n) => `<a t="${"('a' t=".repeat(n)}`],
      ["style values after quotes", (n) => `<a style=${'x"style=/*'.repeat(n)}`],
      ["refresh values after tag starts", (n) => `<a http-equiv=${"x<a/http-equiv=".repeat(n)}`],
      ["equals signs", (n) => "=".repeat(n)],
      ["equals before references", (n) => '="&Tab;'.repeat(n)],
      ["style elements", (n) => "<style>".repeat(n)],
      ["style elements closed only for HTML", (n) => "<style></STYLE>".repeat(n)],
      ["prefixed style elements never closed", (n) => "<s:style></s:style ".repeat(n)],
      ["closed style elements", (n) => '<style media="all">a{}</style>'.repeat(n)],
      ["style start tags with long values", (n) => `<style title="${"x".repeat(n)}">a{}</style>`],
      ["style start tags never closed", (n) => "<style a='x' ".repeat(n)],
      ["css comments", (n) => `<style>${"/*".repeat(n)}`],
      ["long names", (n) => ` ${"x".repeat(n)}`],
      ["doctype starts", (n) => "<!doctype x".repeat(n)],
      ["external links in tags never closed", (n) => "<a href=//x ".repeat(n)],
      ["data links in tags never closed", (n) => "<a href=data:x ".repeat(n)],
      ["icon link with many data hrefs", (n) => `<link rel=icon ${'href="data:image/png,x" '.repeat(n)}>`],
      ["many icon links with data hrefs in one tag", (n) => `<link ${'rel=icon href="data:image/png,x" '.repeat(n)}>`],
      ["css data urls without an end", (n) => `<style>a{b:${"url(data:image/png,".repeat(n)}`],
      ["css data urls with fragments far off", (n) => `<style>a{b:${"url(data:image/png,x".repeat(n)}#`],
      ["many parentheses inside one quoted css data url", (n) => `<style>a{b:url("data:image/svg+xml,${")".repeat(n)}`],
      ["many quoted css data urls with escapes", (n) => `<style>a{b:${'url("data:image/png,\\)\\22 '.repeat(n)}`],
      ["many upper-case data values in attributes", (n) => `<rect ${'filter="url(DATA:image/png,x)" '.repeat(n)}/>`],
      ["many data urls of one kind in one value", (n) => `<rect filter="${"url(data:image/png,x) ".repeat(n)}"/>`],
      ["many unclosed quoted data urls", (n) => `<style>a{b:${"url('data:image/png,x ".repeat(n)}`],
      ["long css data types", (n) => `<style>a{b:url(data:image/${"x".repeat(n)}`],
      ["external links in anchors", (n) => '<a href="https://example.com/">x</a>'.repeat(n)],
      ["css urls", (n) => `<p style="${"url(".repeat(n)}">`],
      ["css strings after an image function", (n) => `<style>p{background:image-set(${'"a'.repeat(n)}`],
      ["css quotes after equals and white space", (n) => `<style>p{content:${'= \t"a'.repeat(n)}`],
      ["css strings padded with spaces", (n) => `<style>p{content:${" ".repeat(n)}"${" ".repeat(n)}a`],
      ["long css strings", (n) => `<style>p{content:"${"a".repeat(n)}`],
    ];
    const notes: string[] = [];
    for (const [name, make] of shapes) {
      const inputs = { 1: make(40_000), 4: make(160_000) };
      const { large, ratio, note } = scaling(name, (scale) => activeContent("html", inputs[scale]));
      notes.push(note);
      expect(ratio, `${name}: ratio of 4n to n`).toBeLessThan(LINEAR_RATIO);
      expect(large, `${name}: ms at 4n`).toBeLessThan(CEILING_MS);
    }
    void annotate(notes.join("; "));
  }, 300_000);
});

describe("TASK-024 markup declares no encoding but UTF-8", () => {
  const META = "a meta charset other than UTF-8 (save the file as UTF-8 and declare utf-8, or remove the meta)";
  const XML = "an XML encoding other than UTF-8 (save the file as UTF-8 and declare utf-8, or remove the encoding)";
  const HTTP = (content: string): string => `<meta http-equiv="Content-Type" content="${content}">`;

  it("TASK-024 AC-1: refuses a meta that declares another charset, in every form a browser reads", () => {
    const refused = [
      ...LEGACY_ENCODINGS.map((name) => `<meta charset="${name}">`),
      ...LEGACY_ENCODINGS.map((name) => HTTP(`text/html; charset=${name}`)),
      "<META CHARSET=Shift_JIS>",
      "<meta charset='shift_jis'>",
      "<meta\tcharset\n=\r\"\fshift_jis \">",
      "<meta/charset=shift_jis>",
      "<meta / / charset=shift_jis/>",
      '<meta a=">" charset=shift_jis>',
      "<meta a charset=shift_jis>",
      '<meta a="1"charset=shift_jis>',
      "<meta charset=utf-8 charset=big5>",
      '<meta charset="shift&#95;jis">',
      '<meta charset="">',
      "<meta charset=unicode-1-1-utf-8>",
      "<meta content='text/html;charset=euc-jp' http-equiv=content-type>",
      "<meta http-equiv=CONTENT-TYPE content=text/html;charset=big5>",
      HTTP("text/html; CharSet = 'gb18030'"),
      HTTP("text/html; charset x; charset=big5"),
      HTTP("text/html; charset='big5"),
      HTTP("text/html; charset&equals;big5"),
      HTTP("text/html; charset&#11;=shift_jis"),
      HTTP("text/html; charset&#x1;=&#x1f;shift_jis"),
      HTTP("text/html; charset&#x1f; = &#x1f;big5"),
      HTTP("text/html; charset=&#x1f;big5"),
      '<!-- <meta charset=big5> -->',
      '<p title="<meta charset=big5>">x</p>',
      `${" ".repeat(2000)}<meta charset=big5>`,
    ];
    for (const html of refused) expect(check("html", html), html).toBe(`html contains ${META}`);
    expect(check("svg", SVG('<meta charset="big5"/>'))).toBe(`svg contains ${META}`);
    expect(activeContent("xhtml", "<meta charset=big5 />")?.message).toBe(`xhtml contains ${META}`);
  });

  it("TASK-024 AC-1: a text of many open meta tags is refused, not read without end", () => {
    expect(check("html", `${"<meta a='".repeat(2)}${"<meta ".repeat(2000)}`)).toBe("html contains meta or link tags too complex to check");
  });

  it("TASK-024 AC-1: a long run of white space in a label is read in linear time", () => {
    const start = performance.now();
    expect(check("html", `<meta charset="a${" ".repeat(500_000)}a">`)).toBe(`html contains ${META}`);
    expect(performance.now() - start).toBeLessThan(CEILING_MS);
  });

  it("TASK-024 AC-2: utf-8, no declaration and charset= outside a meta tag pass", () => {
    const passed = [
      '<meta charset="utf-8"><p>x</p>',
      HTTP("text/html; charset&#11;=&#11;utf-8&#11;;x"),
      "<meta charset=UTF8>",
      "<meta charset=' Utf-8 ' />",
      HTTP("text/html; charset=utf-8"),
      HTTP("text/html;charset='UTF8';x=y"),
      HTTP("text/html"),
      '<meta name="description" content="about charset=shift_jis">',
      "<p>Set charset=shift_jis in the header.</p>",
      `<p data-js="var s = 'charset=big5';">x</p>`,
      "<style>p::after { content: 'charset=big5' }</style>",
      "<metadata charset=big5></metadata>",
      "<p>x</p>",
    ];
    for (const html of passed) expect(check("html", html), html).toBeUndefined();
  });

  it("TASK-024 AC-3: a UTF-16 or UTF-32 byte order mark is refused on upload and on a move to markup", () => {
    const le16 = Buffer.from("\ufeff<p>x</p>", "utf16le");
    const be16 = Buffer.from(le16).swap16();
    const units = [...Buffer.from("<p>x</p>")];
    const le32 = Buffer.from([0xff, 0xfe, 0, 0, ...units.flatMap((b) => [b, 0, 0, 0])]);
    const be32 = Buffer.from([0, 0, 0xfe, 0xff, ...units.flatMap((b) => [0, 0, 0, b])]);
    for (const bytes of [le16, be16, le32, be32]) {
      expect(checkUpload("html", bytes, LIMITS)?.code).toBe("not-utf8");
      // A move to a markup type that is not uploadable reads the bytes as this.
      expect(activeContent("shtml", bytes.toString("utf8"))?.message).toBe("shtml contains a control character");
    }
  });

  it("TASK-024 AC-4: refuses an XML declaration that names another encoding", () => {
    for (const declaration of [
      '<?xml version="1.0" encoding="shift_jis"?>',
      "<?xml version='1.0' encoding = 'ISO-8859-1'?>",
      '\ufeff<?xml version="1.0" encoding="utf-16"?>',
      '\n<?xml version="1.0"\nencoding="big5"?>',
    ]) {
      expect(check("svg", `${declaration}${SVG("")}`), declaration).toBe(`svg contains ${XML}`);
      for (const extension of ["xhtml", "xml", "html"]) expect(activeContent(extension, `${declaration}<p/>`)?.message, declaration).toBe(`${extension} contains ${XML}`);
    }
    for (const passed of ['<?xml version="1.0" encoding="UTF-8"?>', "<?xml version='1.0' encoding='utf8'?>", '<?xml version="1.0"?>', "<!-- encoding=big5 -->"]) {
      expect(check("svg", `${passed}${SVG("")}`), passed).toBeUndefined();
    }
  });

  it("TASK-024 AC-5: refuses a css file whose @charset names another encoding", () => {
    const CSS = "an @charset other than UTF-8 (save the file as UTF-8 and declare utf-8, or remove the @charset)";
    for (const css of [
      ...LEGACY_ENCODINGS.map((name) => `@charset "${name}";\na{}`),
      '\ufeff@charset "shift_jis";',
      "@CHARSET 'big5';",
      '@charset"gbk";',
      '@charset "";',
    ]) {
      expect(check("css", css), css).toBe(`css contains ${CSS}`);
    }
    expect(activeContent("txt", '@charset "big5";', "text/css")?.message).toBe(`txt contains ${CSS}`);
    for (const css of ['@charset "utf-8";\na{}', '@charset "UTF8";', "a::after { content: 'charset=big5' }", '/* @charset "big5"; */', 'a::after { content: \'@charset "big5"\' }', '@charset "utf-8";\n@charset "big5";']) expect(check("css", css), css).toBeUndefined();
    // A document's own encoding reads its style elements and attributes: a browser ignores @charset there.
    expect(check("html", '<style>@charset "big5";</style><p style=\'@charset "big5";\'>x</p>')).toBeUndefined();
  });

  it("TASK-024 AC-6: refuses a link or script charset other than utf-8", () => {
    const LINK = "a link charset other than UTF-8 (save the file as UTF-8 and declare utf-8, or remove the attribute)";
    for (const link of [
      '<link rel=stylesheet href="a.css" charset="shift_jis">',
      "<LINK CHARSET=gbk rel=stylesheet href=a.css>",
      '<link/charset="big5"/>',
      '<link rel=stylesheet charset="shift&#95;jis">',
      '<h:link xmlns:h="http://www.w3.org/1999/xhtml" rel="stylesheet" charset="big5"/>',
    ]) {
      expect(check("html", link), link).toBe(`html contains ${LINK}`);
    }
    expect(check("html", '<script charset="shift_jis" src="a.js"></script>')).toBe("html contains a script element");
    for (const passed of ['<link rel=stylesheet href="a.css" charset="UTF-8">', '<link rel=stylesheet href="a.css">', '<a href="a.html" charset="big5">x</a>']) {
      expect(check("html", passed), passed).toBeUndefined();
    }
  });
});
