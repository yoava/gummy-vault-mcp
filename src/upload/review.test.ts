import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { FakeAudit } from "../audit/testing.js";
import { DEFAULT_BOUNDS } from "../config/config.js";
import type { Identity, WriteTools } from "../contracts.js";
import { FactStore } from "../policy/facts.js";
import { fakeCrypt, rulesFromGrants } from "../policy/testing.js";
import { isTextPath, mediaTypeOf, TypeVault } from "../policy/vault.js";
import { createTools } from "../view/tools.js";
import { checkUpload } from "./check.js";
import { CEILING_MS, contentTypes, docx, LINEAR_RATIO, odf, packageRels, pdf, SAMPLES, scaling, withXref, zip } from "./testing.js";

const LIMITS = { inflateBytes: 8 * 1024 * 1024 };
const check = (extension: string, bytes: Uint8Array): string | undefined => checkUpload(extension, bytes, LIMITS)?.message;
const JS = "<< /S /JavaScript /JS (app.alert(1)) >>";
const ODT = "application/vnd.oasis.opendocument.text";
const DOCX_MAIN = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const UNDECODABLE = "pdf has an object stream the check cannot decode";
const RELS_ROOT = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';

/** A PDF of one stream object, with a cross-reference table: its dictionary, the text between `stream` and the data, and the data. */
function streamPdf(dictionary: string, data: Buffer, keyword = "stream\n"): Buffer {
  return withXref(Buffer.concat([Buffer.from(`%PDF-1.7\n1 0 obj\n${dictionary}\n${keyword}`, "latin1"), data, Buffer.from("\nendstream\nendobj\n", "latin1")]));
}

/** An object stream's content holding `dicts` from object 100. */
function objects(...dicts: string[]): Buffer {
  const index = dicts.map((_, i) => `${String(100 + i)} 0`).join(" ");
  return Buffer.from(`${index}\n${dicts.join("\n")}`, "latin1");
}

function deflateTimes(data: Buffer, times: number): Buffer {
  let out = data;
  for (let i = 0; i < times; i += 1) out = deflateSync(out);
  return out;
}

/** PNG Sub predictor, one byte per pixel, rows of `columns` bytes. */
function pngSub(data: Buffer, columns: number): Buffer {
  const rows: Buffer[] = [];
  for (let at = 0; at < data.length; at += columns) {
    const row = Buffer.alloc(columns);
    data.copy(row, 0, at, Math.min(at + columns, data.length));
    const out = Buffer.alloc(columns + 1);
    out[0] = 1;
    for (let i = 0; i < columns; i += 1) out[i + 1] = ((row[i] ?? 0) - (i === 0 ? 0 : (row[i - 1] ?? 0)) + 256) & 0xff;
    rows.push(out);
  }
  return Buffer.concat(rows);
}

describe("PRD-001.R65 review: PDF object streams decode completely", () => {
  it("PRD-001.R65 review: refuses an object stream under any filter but Flate, abbreviations included", () => {
    const hex = Buffer.from(`${objects(JS).toString("hex")}>`, "latin1");
    for (const filter of ["/AHx", "/A85", "/LZW", "/RL", "/ASCIIHexDecode", "/DCTDecode", "/JBIG2Decode", "/CCF", "[/Fl /AHx]", "9 0 R"]) {
      expect(check("pdf", streamPdf(`<< /Type /ObjStm /N 1 /First 6 /Filter ${filter} >>`, hex)), filter).toBe(UNDECODABLE);
    }
    expect(check("pdf", streamPdf("<< /Type /XRef /Filter /JBIG2Decode >>", hex))).toBe(UNDECODABLE);
    expect(check("pdf", streamPdf("<< /Type /XObject /Type /ObjStm /Filter /AHx >>", hex))).toBe(UNDECODABLE);
  });

  it("PRD-001.R65 review: undoes a PNG predictor on an object stream and refuses any other predictor", () => {
    const encoded = pngSub(objects(JS), 16);
    expect(check("pdf", streamPdf("<< /Type /ObjStm /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 16 >> >>", deflateSync(encoded)))).toBe(
      "pdf contains JavaScript",
    );
    expect(check("pdf", streamPdf("<< /Type /ObjStm /Filter /Fl /DecodeParms << /Predictor 2 /Columns 16 >> >>", deflateSync(objects(JS))))).toBe(UNDECODABLE);
    // No /Predictor means predictor 1, no prediction (F35).
    expect(check("pdf", streamPdf("<< /Type /ObjStm /Filter /FlateDecode /DecodeParms << /Columns 16 >> >>", deflateSync(objects(JS))))).toBe("pdf contains JavaScript");
    const xref = streamPdf("<< /Type /XRef /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >> >>", deflateSync(Buffer.alloc(10)));
    expect(check("pdf", xref)).toBeUndefined();
  });

  it("PRD-001.R65 review: refuses an object stream nested past the layer limit, raw deflate, or a keyword without an end of line", () => {
    const deep = streamPdf("<< /Type /ObjStm /Filter [/Fl /Fl /Fl /Fl /Fl] >>", deflateTimes(objects(JS), 5));
    expect(check("pdf", deep)).toBe("pdf nests compression deeper than the check unwraps");
    expect(check("pdf", streamPdf("<< /Type /ObjStm /Filter /FlateDecode >>", deflateRawSync(objects(JS))))).toBe(UNDECODABLE);
    expect(check("pdf", streamPdf("<< /Type /ObjStm /Filter /FlateDecode >>", deflateSync(objects(JS)), "stream x\n"))).toBe("pdf has a malformed stream");
  });

  it("PRD-001.R65 review: finds an object stream after white space past its keyword, or hidden in another stream's data", () => {
    expect(check("pdf", streamPdf("<< /Type /ObjStm /Filter /FlateDecode >>", deflateSync(objects(JS)), "stream \t\r\n"))).toBe("pdf contains JavaScript");
    const hidden = Buffer.concat([
      Buffer.from("%PDF-1.7\n1 0 obj\n<< /Length 4 >>\nstream\nAAAA\n2 0 obj\n<< /Type /ObjStm /Filter /AHx >>\nstream\n", "latin1"),
      Buffer.from(`${objects(JS).toString("hex")}>\nendstream\nendobj\n`, "latin1"),
    ]);
    // A stream starting before the previous stream's first endstream refuses before either decodes.
    expect(check("pdf", hidden)).toBe("pdf has a malformed stream");
  });

  it("PRD-001.R65 review: refuses no content or image stream for failing to decode", () => {
    expect(check("pdf", streamPdf("<< /Subtype /Image /Filter /RunLengthDecode >>", Buffer.from([0x02, 0x41, 0x42, 0x43, 0x80])))).toBeUndefined();
    expect(check("pdf", streamPdf("<< /Filter /FlateDecode >>", deflateRawSync(Buffer.from("BT (a stream) Tj ET"))))).toBeUndefined();
    expect(check("pdf", streamPdf("<< /Filter /FlateDecode /Filter /FlateDecode >>", deflateSync(Buffer.from("BT ET"))))).toBeUndefined();
  });

  it("PRD-001.R65 review: refuses remote go-to, form submit, import data, additional actions and attachments", () => {
    const refusals: [string, string][] = [
      ["<< /S /GoToR /F (\\\\\\\\attacker.example\\\\share\\\\x.pdf) >>", "pdf contains a go-to action to another file"],
      ["<< /S /GoToE /T << /R /C >> >>", "pdf contains a go-to action to another file"],
      ["<< /S /SubmitForm /F (https://example.com/c) >>", "pdf contains a form submit action"],
      ["<< /S /Imp#6FrtData /F (x.fdf) >>", "pdf contains an import data action"],
      ["<< /Type /Page /AA << /O 9 0 R >> >>", "pdf contains additional actions"],
      ["<< /Type /Annot /Subtype /FileAttachment /FS << /EF << /F 9 0 R >> >> >>", "pdf contains embedded files"],
    ];
    for (const [object, message] of refusals) expect(check("pdf", pdf(object)), object).toBe(message);
    expect(check("pdf", pdf({ objectStream: ["<< /S /SubmitForm >>"] }))).toBe("pdf contains a form submit action");
  });

  it("PRD-001.R65 review: refuses a javascript: link however its string is written, and an indirect URI", () => {
    const links = [
      "(javascript:app.alert(1))",
      "(JavaScript:x)",
      "(  java\\tscript:x)",
      "(\\152avascript:x)",
      "(java\\\nscript:x)",
      `<${Buffer.from("javascript:x").toString("hex")}>`,
      `<feff${Buffer.from("javascript:x", "utf16le").swap16().toString("hex")}>`,
      "9 0 R",
    ];
    for (const link of links) expect(check("pdf", pdf(`<< /S /URI /URI ${link} >>`)), link).toBe("pdf contains a javascript: link");
    expect(check("pdf", pdf({ objectStream: ["<< /S /URI /URI (javascript:x) >>"] }))).toBe("pdf contains a javascript: link");
    expect(check("pdf", pdf("<< /S /URI /URI (https://example.com/javascript:x) >>"))).toBeUndefined();
    expect(check("pdf", pdf("<< /S /URI /URI 2 0 R >>", "(https://example.com/)"))).toBeUndefined();
    expect(check("pdf", pdf("<< /S /URI /URI 2 0 R >>", "(javascript:x)"))).toBe("pdf contains a javascript: link");
    expect(check("pdf", pdf("<< /S /URI /URI 2 0 R >>", "3 0 R", "(https://example.com/)"))).toBe("pdf contains a javascript: link");
    expect(check("pdf", pdf("<< /S /URI /URI 101 0 R >>", { objectStream: ["<< /Type /Annot >>", "(javascript:x)"] }))).toBe("pdf contains a javascript: link");
    expect(check("pdf", pdf("<< /S /URI /URI 101 0 R >>", { objectStream: ["<< /Type /Annot >>", "(https://example.com/)"] }))).toBeUndefined();
  });
});

describe("PRD-001.R65 review: the Office main part", () => {
  const NO_MAIN = "docx has no main part its package relationship names with its type";
  const TWICE = "docx declares a content type or relationship id twice";
  const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const relationship = (id: string, target: string, kind = "officeDocument"): string => `<Relationship Id="${id}" Type="${R}/${kind}" Target="${target}"/>`;
  const built = (rels: string | undefined, types = contentTypes(DOCX_MAIN)): Buffer =>
    zip([
      { name: "[Content_Types].xml", data: types },
      { name: "word/document.xml", data: "<w:document/>" },
      { name: "word/other.xml", data: "<w:document/>" },
      ...(rels === undefined ? [] : [{ name: "_rels/.rels", data: `${RELS_ROOT}${rels}</Relationships>` }]),
    ]);

  it("PRD-001.R65 review: the officeDocument relationship must name one existing part of the main type", () => {
    expect(check("docx", built(relationship("rId1", "word/document.xml")))).toBeUndefined();
    expect(check("docx", built(relationship("rId1", "/word/document.xml")))).toBeUndefined();
    expect(check("docx", built(undefined))).toBe(NO_MAIN);
    expect(check("docx", built(""))).toBe(NO_MAIN);
    expect(check("docx", built(relationship("rId1", "word/missing.xml")))).toBe(NO_MAIN);
    expect(check("docx", built(relationship("rId1", "word/other.xml")))).toBe(NO_MAIN);
    expect(check("docx", built(relationship("rId1", "word/document.xml") + relationship("rId2", "word/other.xml")))).toBe(NO_MAIN);
    // The main type declared on an absent part, as the old helper did, no longer passes.
    const elsewhere = contentTypes(DOCX_MAIN).replace('PartName="/word/document.xml"', 'PartName="/part0.xml"');
    expect(check("docx", built(relationship("rId1", "word/document.xml"), elsewhere))).toBe(NO_MAIN);
  });

  it("PRD-001.R65 review: refuses a content type declared twice and a relationship id repeated in one part", () => {
    const main = relationship("rId1", "word/document.xml");
    expect(check("docx", built(main, contentTypes(DOCX_MAIN).replace("</Types>", '<Default Extension="XML" ContentType="application/xml"/></Types>')))).toBe(TWICE);
    expect(check("docx", built(main, contentTypes(DOCX_MAIN).replace("</Types>", '<Override PartName="/word/document.xml" ContentType="application/xml"/></Types>')))).toBe(TWICE);
    expect(check("docx", built(main + relationship("rId1", "word/other.xml", "styles")))).toBe(TWICE);
    expect(check("docx", built(main + relationship("rId2", "word/other.xml", "styles")))).toBeUndefined();
  });
});

describe("PRD-001.R65 review: Office XML parts", () => {
  it("PRD-001.R65 review: decodes character references in content types", () => {
    const withType = (override: string): Buffer =>
      zip([
        { name: "[Content_Types].xml", data: contentTypes(DOCX_MAIN).replace("</Types>", `${override}</Types>`) },
        { name: "word/document.xml", data: "<w:document/>" },
        packageRels("word/document.xml"),
      ]);
    expect(check("docx", withType('<Override PartName="/a.bin" ContentType="application/vnd.ms-office.vba&#80;roject"/>'))).toBe("docx declares macro-enabled content");
    expect(check("docx", withType('<Override PartName="/c.xml" ContentType="application/vnd.ms-office.active&#x58;+xml"/>'))).toBe("docx contains ActiveX controls");
    expect(
      check("docx", withType('<Override PartName="/e.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.external&#76;ink+xml"/>')),
    ).toBe("docx links external workbooks");
  });

  it("PRD-001.R65 review: refuses a DOCTYPE or ENTITY declaration in any XML part", () => {
    const doctype = '<!DOCTYPE x [<!ENTITY e "External">]>';
    const types = zip([
      { name: "[Content_Types].xml", data: doctype + contentTypes(DOCX_MAIN) },
      { name: "word/document.xml", data: "<w:document/>" },
      packageRels("word/document.xml"),
    ]);
    expect(check("docx", types)).toBe("docx has an unreadable [Content_Types].xml");
    expect(check("docx", docx([{ name: "word/_rels/document.xml.rels", data: `${doctype}${RELS_ROOT}</Relationships>` }]))).toBe("docx has an unreadable XML part");
    expect(check("odt", odf(ODT, [{ name: "META-INF/manifest.xml", data: `${doctype}<manifest:manifest/>` }]))).toBe("odt has an unreadable XML part");
  });

  it("PRD-001.R65 review: refuses DDE fields, split, commented or simple, and external workbook parts", () => {
    const fields = [
      '<w:r><w:instrText xml:space="preserve"> DDEAUTO c:\\\\windows\\\\system32\\\\cmd.exe "/k calc.exe" </w:instrText></w:r>',
      "<w:instrText>DD</w:instrText><w:instrText>E cmd</w:instrText>",
      "<w:instrText>DD<!-- x -->EAUTO cmd</w:instrText>",
      "<w:instrText><![CDATA[ DDEAUTO cmd ]]></w:instrText>",
      "<w:instrText>&#68;DE cmd</w:instrText>",
      '<w:fldSimple w:x="a>b" w:instr=" DDE cmd"/>',
    ];
    for (const body of fields) {
      expect(check("docx", docx([{ name: "word/settings.xml", data: `<w:settings>${body}</w:settings>` }])), body).toBe("docx contains a DDE field");
    }
    expect(check("docx", docx([{ name: "word/settings.xml", data: '<w:instrText> HYPERLINK "https://example.com/hidden" </w:instrText>' }]))).toBeUndefined();
    const xlsx = docx([{ name: "xl/externalLinks/externalLink1.xml", data: "<externalLink/>" }], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml");
    expect(check("xlsx", xlsx)).toBe("xlsx links external workbooks");
  });

  it("PRD-001.R65 review: refuses ODF event listeners, scripts and script links", () => {
    const listener =
      '<office:event-listeners><script:event-listener script:event-name="dom:load" xlink:href="vnd.sun.star.script:Tools.Misc.Foo?location=application"/></office:event-listeners>';
    const events = "odt contains event listeners or scripts";
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: listener }]))).toBe(events);
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: '<text:a xlink:href="vnd.sun.star.&#115;cript:X?location=application"/>' }]))).toBe("odt has a hyperlink that is not http, https or mailto");
    expect(check("odt", odf(ODT, [{ name: "settings.xml", data: '<office:scripts><office:script script:language="ooo:Basic"/></office:scripts>' }]))).toBe(events);
    expect(check("odt", odf(ODT, [{ name: "settings.xml", data: "<office:scripts/>" }]))).toBeUndefined();
  });

  it("PRD-001.R65 review: refuses any embedding that is not a raster image by name and signature", () => {
    const refusals: [string, Buffer][] = [
      ["word/embeddings/Microsoft_Word_Document.docx", docx()],
      ["word/embeddings/oleObject1.bin", Buffer.from("x")],
      ["word/embeddings/run.exe", Buffer.from("MZ")],
      ["word/embeddings/image1.png", Buffer.from("MZ not a png")],
    ];
    for (const [name, data] of refusals) expect(check("docx", docx([{ name, data }])), name).toBe("docx embeds an object that is not a raster image");
    expect(check("docx", docx([{ name: "word/embeddings/image1.png", data: SAMPLES.png ?? "" }]))).toBeUndefined();
  });

  it("PRD-001.R65 review: refuses an external relationship other than a hyperlink, in any .rels part", () => {
    const rels = (attributes: string): Buffer =>
      docx([{ name: "word/_rels/settings.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" ${attributes}/></Relationships>` }]);
    const type = (name: string): string => `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${name}" Target="https://example.com/t"`;
    const external = "docx links an external template or object";
    for (const name of ["attachedTemplate", "oleObject", "frame", "subDocument", "image"]) {
      expect(check("docx", rels(`${type(name)} TargetMode="External"`)), name).toBe(external);
    }
    expect(check("docx", rels(`${type("attachedTemplate")} TargetMode='&#69;xternal'`))).toBe(external);
    expect(check("docx", rels(`Target="a>b" Type="x/frame" TargetMode = "External"`))).toBe(external);
    const linked = (attributes: string, document: string): Buffer =>
      docx([
        { name: "word/_rels/settings.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" ${attributes}/></Relationships>` },
        { name: "word/settings.xml", data: document },
      ]);
    expect(check("docx", linked(`${type("hyperlink")} TargetMode="External"`, '<w:hyperlink r:id="r1"/>'))).toBeUndefined();
    expect(check("docx", rels(`${type("attachedTemplate")} TargetMode="Internal"`))).toBe(external);
    expect(check("docx", rels(`${type("frame")} TargetMode="Internal"`))).toBe("docx links a target outside the package");
  });
});

describe("PRD-001.R65 review: second opinion", () => {
  const hyperlink = 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/i.png" TargetMode="External"';
  const withLink = (document: string, rels = "word/_rels/document.xml.rels"): Buffer =>
    zip([
      { name: "[Content_Types].xml", data: contentTypes(DOCX_MAIN) },
      { name: "word/document.xml", data: document },
      packageRels("word/document.xml"),
      { name: rels, data: `${RELS_ROOT}<Relationship Id="r1" ${hyperlink}/></Relationships>` },
    ]);
  const external = "docx links an external template or object";

  it("PRD-001.R65 review: an external hyperlink relationship may be named only by a hyperlink element", () => {
    expect(check("docx", withLink('<w:document><w:hyperlink r:id="r1"><w:r/></w:hyperlink></w:document>'))).toBeUndefined();
    expect(check("docx", withLink('<w:document><a:blip r:link="r1"/></w:document>'))).toBe(external);
    expect(check("docx", withLink('<w:document><v:imagedata r:id=" r1"/></w:document>'))).toBe(external);
    expect(check("docx", withLink("<w:document/>", "word/media/_rels/x.bin.rels"))).toBe(external);
    const shadowed = zip([
      { name: "[Content_Types].xml", data: contentTypes(DOCX_MAIN) },
      { name: "word/document.xml", data: '<w:document><a:blip r:link="r1"/></w:document>' },
      packageRels("word/document.xml"),
      { name: "word/_rels/document.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" ${hyperlink}/></Relationships>` },
      { name: "word/x_rels/document.xml.rels", data: `${RELS_ROOT}<Relationship Id="r9" ${hyperlink}/></Relationships>` },
    ]);
    expect(check("docx", shadowed)).toBe(external);
  });

  it("PRD-001.R65 review: refuses an OLE object, package, control or VBA relationship wherever its part sits", () => {
    const related = (kind: string): Buffer =>
      docx([
        { name: "word/_rels/document.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" Type="http://example.com/relationships/${kind}" Target="media/x.png"/></Relationships>` },
        { name: "word/media/x.png", data: SAMPLES.png ?? "" },
      ]);
    expect(check("docx", related("oleObject"))).toBe("docx embeds an object that is not a raster image");
    expect(check("docx", related("package"))).toBe("docx links a part its relationship type does not fit");
    expect(check("docx", related("control"))).toBe("docx contains ActiveX controls");
    expect(check("docx", related("vbaProject"))).toBe("docx contains a VBA macro project");
    expect(check("docx", related("image"))).toBeUndefined();
  });

  it("PRD-001.R65 review: an XML part must be UTF-8 by its bytes and declaration, and a comment opener in CDATA hides nothing", () => {
    const listener = "<office:event-listeners/>";
    const unreadable = "odt has an unreadable XML part";
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: Buffer.from(`<a>${listener}</a>`, "utf16le") }]))).toBe(unreadable);
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: `<?xml version="1.0" encoding="UTF-7"?><a>+ADw-office:event-listeners/+AD4-</a>` }]))).toBe(unreadable);
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: `<?xml version="1.0" encoding="utf-8"?><a/>` }]))).toBeUndefined();
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: `<a><![CDATA[ <!-- ]]>${listener}<!-- --></a>` }]))).toBe("odt contains event listeners or scripts");
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: "<a><!-- open" }]))).toBe(unreadable);
  });

  it("PRD-001.R65 review: reads each Word field's own code, so a DDE word inside an argument is no DDE field", () => {
    const field = (code: string, kind = "end"): string =>
      `<w:fldChar w:fldCharType="begin"/><w:instrText>${code}</w:instrText><w:fldChar w:fldCharType="${kind}"/>`;
    const body = (xml: string): Buffer => docx([{ name: "word/settings.xml", data: `<w:settings>${xml}</w:settings>` }]);
    expect(check("docx", body(field(' HYPERLINK "https://example.com/DDE/x" ')))).toBeUndefined();
    expect(check("docx", body('<w:fldSimple w:instr=" HYPERLINK https://example.com/dde"/>'))).toBeUndefined();
    expect(check("docx", body(field(" HYPERLINK x ") + field(" DDE cmd ")))).toBe("docx contains a DDE field");
    expect(check("docx", body(`<w:fldChar w:fldCharType="begin"/><w:instrText> IF </w:instrText>${field(" DDEAUTO cmd ", "separate")}<w:fldChar w:fldCharType="end"/><w:fldChar w:fldCharType="end"/>`))).toBe(
      "docx contains a DDE field",
    );
  });

  it("PRD-001.R65 review: refuses OpenDocument DDE links and OLE objects", () => {
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: '<text:dde-connection-decls><text:dde-connection-decl office:dde-application="cmd"/></text:dde-connection-decls>' }]))).toBe(
      "odt contains a DDE field",
    );
    expect(check("odt", odf(ODT, [{ name: "Object 1", data: "x" }]))).toBe("odt embeds an object that is not a raster image");
    expect(check("odt", odf(ODT, [{ name: "META-INF/manifest.xml", data: '<manifest:file-entry manifest:media-type="application/vnd.sun.star.oleobject" manifest:full-path="x"/>' }]))).toBe(
      "odt embeds an object that is not a raster image",
    );
    expect(check("odt", odf(ODT, [{ name: "Object 1/content.xml", data: "<office:document-content/>" }]))).toBeUndefined();
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: "<draw:frame><draw:object-ole><office:binary-data>QQ==</office:binary-data></draw:object-ole></draw:frame>" }]))).toBe(
      "odt embeds an object that is not a raster image",
    );
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: '<\u00e9:dde-link \u00e9:x="1"/>' }]))).toBe("odt contains a DDE field");
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: '<draw:image xlink:href="https://example.com/i.png"/>' }]))).toBe("odt links a target outside the package");
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: '<text:a xlink:href="https://example.com/"/><draw:image xlink:href="Pictures/i.png"/>' }]))).toBeUndefined();
  });

  it("PRD-001.R65 review: refuses an object stream by /First, /F or /DP, and a stream no header owns", () => {
    const hex = Buffer.from(Buffer.from(objects(JS)).toString("hex"), "latin1");
    expect(check("pdf", streamPdf("<< /N 1 /First 6 /Filter /AHx >>", hex))).toBe(UNDECODABLE);
    expect(check("pdf", streamPdf("<< /Type /ObjStm /N 1 /First 6 /F /AHx >>", hex))).toBe(UNDECODABLE);
    expect(check("pdf", streamPdf("<< /Type /ObjStm /N 1 /First 6 /Filter /Fl /DP << /Predictor 2 >> >>", deflateSync(objects(JS))))).toBe(UNDECODABLE);
    const predicted = deflateSync(pngSub(objects(JS), 5));
    expect(check("pdf", streamPdf("<< /Type /ObjStm /N 1 /First 6 /Filter [/FlateDecode] /DecodeParms << /Predictor 11 /Columns 5 >> >>", predicted))).toBe(UNDECODABLE);
    expect(check("pdf", streamPdf("<< /Type /ObjStm /N 1 /First 6 /Filter /FlateDecode /DecodeParms [<< /Predictor 11 /Columns 5 >>] >>", predicted))).toBe(UNDECODABLE);
    // A header-shaped comment or string inside the real dictionary does not take the stream from it; a header inside another object refuses.
    expect(check("pdf", streamPdf("<< /Type /ObjStm /N 1 /First 6 /Filter /AHx %2 0 obj << /Type /XObject\n>>", hex))).not.toBeUndefined();
    expect(check("pdf", streamPdf("<< /Type /ObjStm /N 1 /First 6 /Filter /AHx /X (2 0 obj 1) >>", hex))).toBe("pdf has a malformed stream");
    const headless = Buffer.concat([Buffer.from("%PDF-1.7\n1 0 %c\nobj\n<< /Type /ObjStm /Filter /AHx >>\nstream\n", "latin1"), hex, Buffer.from("\nendstream\nendobj\n", "latin1")]);
    expect(check("pdf", headless)).toBe(UNDECODABLE);
    const orphan = Buffer.concat([Buffer.from("%PDF-1.7\n[ << /Type /ObjStm /Filter /AHx >>\nstream\n", "latin1"), hex, Buffer.from("\nendstream\n", "latin1")]);
    expect(check("pdf", orphan)).toBe("pdf has a malformed stream");
  });

  it("PRD-001.R65 review: frames object stream data by /Length, so its bytes may hold the word endstream", () => {
    const content = objects("<< /Title (endstream) >>");
    const stored = deflateSync(content, { level: 0 });
    expect(stored.includes("endstream")).toBe(true);
    expect(check("pdf", streamPdf(`<< /Type /ObjStm /N 1 /First 6 /Filter /FlateDecode /Length ${String(stored.length)} >>`, stored))).toBeUndefined();
  });

  it("PRD-001.R65 review: a hostile PDF costs bounded work", () => {
    // Each shape repeats a unit `count * scale` times; work must grow no faster than linearly with `scale`.
    const hostile: [string, (scale: 1 | 4) => Buffer][] = [
      ["open strings", (scale) => Buffer.from(`%PDF-1.7\n${"1 0 obj (".repeat(50_000 * scale)}`, "latin1")],
      ["uri strings", (scale) => Buffer.from(`%PDF-1.7\n${"/URI (".repeat(75_000 * scale)}`, "latin1")],
      ["dictionary comments", (scale) => Buffer.from(`%PDF-1.7\n1 0 obj << ${">> %>> ".repeat(62_500 * scale)}\n`, "latin1")],
      ["stream words", (scale) => Buffer.from(`%PDF-1.7\n1 0 obj\n<< >>\nendobj\n${"x stream ".repeat(50_000 * scale)}`, "latin1")],
      ["long number", (scale) => Buffer.from(`%PDF-1.7\n1 0 obj\n${"1".repeat(375_000 * scale)}x\nendobj\n`, "latin1")],
      ["null objects", (scale) => Buffer.from(`%PDF-1.7\n${"1 0 obj null ".repeat(37_500 * scale)}<< /URI 1 0 R >>`, "latin1")],
    ];
    for (const [name, make] of hostile) {
      const inputs = { 1: make(1), 4: make(4) };
      const { large, ratio } = scaling(name, (scale) => {
        check("pdf", inputs[scale]);
      });
      expect(ratio, `${name}: ratio of 4n to n`).toBeLessThan(LINEAR_RATIO);
      expect(large, `${name}: CPU ms at 4n`).toBeLessThan(CEILING_MS);
    }
  }, 60_000);

  it("PRD-001.R65 review: names that fold to one after full case folding are duplicates", () => {
    const bytes = docx([
      { name: "word/Stra\u00dfe.xml", data: "<x/>" },
      { name: "word/STRASSE.xml", data: "<x/>" },
    ]);
    expect(check("docx", bytes)).toBe("docx is not a well-formed package: duplicate entry name");
  });
});

interface LocalOptions {
  /** Flags in both headers, unless `centralFlags` sets the directory's. */
  readonly flags?: number;
  readonly centralFlags?: number;
  readonly method?: number;
  readonly descriptor?: Buffer;
  /** Extra fields of the local header and of the directory record. */
  readonly localExtra?: Buffer;
  readonly centralExtra?: Buffer;
}

/** One deflated ZIP entry: its local record (header, name, data, descriptor) and its central directory record. */
function entry(name: string, data: Buffer, offset: number, local: LocalOptions = {}): { local: Buffer; central: Buffer } {
  const packed = deflateRawSync(data);
  const n = Buffer.from(name);
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  head.writeUInt16LE(20, 4);
  head.writeUInt16LE(local.flags ?? 0, 6);
  head.writeUInt16LE(local.method ?? 8, 8);
  head.writeUInt32LE(crc32(data), 14);
  head.writeUInt32LE(packed.length, 18);
  head.writeUInt32LE(data.length, 22);
  head.writeUInt16LE(n.length, 26);
  const localExtra = local.localExtra ?? Buffer.alloc(0);
  const centralExtra = local.centralExtra ?? Buffer.alloc(0);
  head.writeUInt16LE(localExtra.length, 28);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(local.centralFlags ?? local.flags ?? 0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(n.length, 28);
  central.writeUInt16LE(centralExtra.length, 30);
  central.writeUInt32LE(offset, 42);
  return { local: Buffer.concat([head, n, localExtra, packed, local.descriptor ?? Buffer.alloc(0)]), central: Buffer.concat([central, n, centralExtra]) };
}

function endRecord(count: number, size: number, offset: number, comment: number): Buffer {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment, 20);
  return end;
}

/** A docx's local records and directory records; `options` shape the second local header, `hidden` adds an unlisted local entry. */
function records(options: LocalOptions = {}, hidden?: Buffer): { locals: Buffer[]; directory: Buffer[]; offset: number; extra?: Buffer } {
  const parts: [string, Buffer][] = [
    ["[Content_Types].xml", Buffer.from(contentTypes(DOCX_MAIN))],
    ["word/document.xml", Buffer.from("<w:document/>")],
    ["_rels/.rels", Buffer.from(packageRels("word/document.xml").data)],
  ];
  let offset = 0;
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  for (const [i, [name, data]] of parts.entries()) {
    const record = entry(name, data, offset, i === 1 ? options : {});
    locals.push(record.local);
    directory.push(record.central);
    offset += record.local.length;
  }
  if (hidden === undefined) return { locals, directory, offset };
  const record = entry("word/vbaProject.bin", hidden, offset);
  locals.push(record.local);
  return { locals, directory, offset: offset + record.local.length, extra: record.central };
}

describe("PRD-001.R65 review: strict ZIP structure", () => {
  it("PRD-001.R65 review: refuses a second end record and an unlisted local entry", () => {
    const { locals, directory, offset, extra } = records({}, Buffer.from("VBA"));
    if (extra === undefined) throw new Error("no hidden entry");
    const clean = Buffer.concat(directory);
    // One defect: a second end record inside the first's comment; the entries and directory are otherwise exact.
    const plain = records();
    const plainDirectory = Buffer.concat(plain.directory);
    const inner = endRecord(3, plainDirectory.length, plain.offset, 5);
    const twoEnds = Buffer.concat([...plain.locals, plainDirectory, endRecord(3, plainDirectory.length, plain.offset, inner.length), inner]);
    expect(check("docx", twoEnds)).toBe("docx is not a well-formed package: more than one end of central directory record");
    const gap = Buffer.concat([...locals, clean, endRecord(3, clean.length, offset, 0)]);
    expect(check("docx", gap)).toBe("docx is not a well-formed package: unlisted bytes between entries");
  });

  it("PRD-001.R65 review: refuses a local header whose method, flags or data descriptor differ from the directory", () => {
    const build = (options: LocalOptions): Buffer => {
      const { locals, directory, offset } = records(options);
      const all = Buffer.concat(directory);
      return Buffer.concat([...locals, all, endRecord(3, all.length, offset, 0)]);
    };
    expect(check("docx", build({}))).toBeUndefined();
    expect(check("docx", build({ method: 0 }))).toBe("docx is not a well-formed package: local header flags or method differ from the central directory");
    expect(check("docx", build({ flags: 0x0800, centralFlags: 0 }))).toBe("docx is not a well-formed package: local header flags or method differ from the central directory");
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    expect(check("docx", build({ flags: 0x0008, descriptor }))).toBe("docx is not a well-formed package: data descriptor differs from the central directory");
  });

  it("PRD-001.R65 review: refuses a Unicode Path extra field and extra fields that differ between the headers", () => {
    const build = (options: LocalOptions): Buffer => {
      const { locals, directory, offset } = records(options);
      const all = Buffer.concat(directory);
      return Buffer.concat([...locals, all, endRecord(3, all.length, offset, 0)]);
    };
    const field = (id: number, data: Buffer): Buffer => {
      const head = Buffer.alloc(4);
      head.writeUInt16LE(id, 0);
      head.writeUInt16LE(data.length, 2);
      return Buffer.concat([head, data]);
    };
    const timestamp = field(0x5455, Buffer.from([1, 0, 0, 0, 0]));
    const other = field(0xcafe, Buffer.from([1, 2]));
    expect(check("docx", build({ localExtra: other, centralExtra: other }))).toBeUndefined();
    // Office and Apple pad local headers (0xa220); Info-ZIP writes a longer local timestamp.
    const padding = field(0xa220, Buffer.alloc(8));
    expect(check("docx", build({ localExtra: Buffer.concat([padding, timestamp, other]), centralExtra: Buffer.concat([other, field(0x5455, Buffer.from([1]))]) }))).toBeUndefined();
    const unicodePath = field(0x7075, Buffer.concat([Buffer.from([1, 0, 0, 0, 0]), Buffer.from("word/vbaProject.bin")]));
    expect(check("docx", build({ localExtra: unicodePath, centralExtra: unicodePath }))).toBe("docx is not a well-formed package: Unicode Path extra fields are not supported");
    expect(check("docx", build({ localExtra: unicodePath }))).toBe("docx is not a well-formed package: Unicode Path extra fields are not supported");
    expect(check("docx", build({ localExtra: other }))).toBe("docx is not a well-formed package: local header extra fields differ from the central directory");
    expect(check("docx", build({ localExtra: other, centralExtra: field(0xcafe, Buffer.from([1, 3])) }))).toBe(
      "docx is not a well-formed package: local header extra fields differ from the central directory",
    );
    expect(check("docx", build({ localExtra: other, centralExtra: other.subarray(0, 5) }))).toBe("docx is not a well-formed package: damaged extra field");
    expect(check("docx", build({ localExtra: other.subarray(0, 5), centralExtra: other }))).toBe("docx is not a well-formed package: damaged extra field");
  });

  it("PRD-001.R65 review: refuses names equal after NFC and case folding", () => {
    const bytes = docx([
      { name: "word/caf\u00e9.xml", data: "<x/>" },
      { name: "word/CAFE\u0301.xml", data: "<x/>" },
    ]);
    expect(check("docx", bytes)).toBe("docx is not a well-formed package: duplicate entry name");
  });
});

describe("PRD-001.R65 review: inflate budget", () => {
  it("PRD-001.R65 review: the check inflates at most four times min(uploadBytes, fileBytes)", async () => {
    const created: string[] = [];
    const writer = {
      create: (rel: string) => {
        created.push(rel);
        return Promise.resolve({ ok: true as const, revision: "r" });
      },
      update: () => Promise.reject(new Error("unused")),
      move: () => Promise.reject(new Error("unused")),
      trash: () => Promise.reject(new Error("unused")),
    };
    const types = { md: "text/markdown", pdf: "application/pdf" };
    const tools = createTools({
      vault: new TypeVault({ types }, {} as never),
      audit: new FakeAudit(),
      access: rulesFromGrants([{ issuer: "https://x.example", subject: "alice", tools: ["*"], paths: ["**"] }]),
      facts: new FactStore({ root: "/private/tmp", maxContentBytes: 1024 }),
      bounds: { ...DEFAULT_BOUNDS, uploadBytes: 1024 * 1024 * 1024, fileBytes: 64 * 1024 },
      writes: {
        writer,
        crypt: fakeCrypt(),
        textPath: (rel) => isTextPath(types, rel),
        mediaType: (rel) => mediaTypeOf(types, rel),
        uploads: new Set(["pdf"]),
      },
    });
    const alice: Identity = { issuer: "https://x.example", subject: "alice", email: "a@example.com" };
    const bomb = pdf({ objectStream: Buffer.alloc(4 * 64 * 1024 + 1) });
    const reply = await (tools.writes as WriteTools).create(alice, { path: "bomb.pdf", bytes: bomb.toString("base64") });
    expect(reply).toMatchObject({ ok: false, message: "pdf expands past the check limit" });
    expect(created).toEqual([]);
  });

  it("PRD-001.R65 review: every OpenDocument member inflates within the budget, and an svg member is checked as svg", () => {
    const bomb = Buffer.alloc(LIMITS.inflateBytes + 1);
    for (const name of ["Thumbnails/data.bin", "Pictures/image1.svg", "Configurations2/accelerator/current.dat"]) {
      expect(check("odt", odf(ODT, [{ name, data: bomb }])), name).toBe("odt expands past the check limit");
    }
    const svg = (body: string): Buffer => odf(ODT, [{ name: "Pictures/image1.svg", data: `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>` }]);
    expect(check("odt", svg("<script>alert(1)</script>"))).toBe("odt has an svg part that contains a script element");
    expect(check("odt", svg('<a href="javascript:alert(1)"><rect/></a>'))).toBe("odt has an svg part that contains a javascript: URL");
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1.svg", data: "<html><svg/></html>" }]))).toBe("odt holds an image part its content does not match");
    expect(check("odt", svg('<rect width="1" height="1"/>'))).toBeUndefined();
  });
});

describe("PRD-001.R65 review: write targets", () => {
  const writes: string[] = [];
  const writer = {
    create: (rel: string) => {
      writes.push(`create ${rel}`);
      return Promise.resolve({ ok: true as const, revision: "r" });
    },
    update: (rel: string) => {
      writes.push(`update ${rel}`);
      return Promise.resolve({ ok: true as const, revision: "r" });
    },
    move: async (from: string, to: string, approve: (touched: object) => Promise<string | undefined>) => {
      const outcome = await approve({ kind: "file", entries: [], made: [] });
      if (outcome !== undefined) return { ok: false as const, reason: "refused" as const, refusal: outcome };
      writes.push(`move ${from} ${to}`);
      return { ok: true as const };
    },
    trash: () => Promise.reject(new Error("unused")),
  };
  // Configuration that would allow every name: the view must still refuse.
  /** Never-listed since review-s6b: scripts, shortcuts, legacy and add-in Office files, installers and images. */
  const ADDED = ["vbs", "vbe", "jse", "wsf", "wsh", "hta", "scr", "com", "pif", "cpl", "msc", "lnk", "url", "reg", "inf", "psm1", "applescript", "workflow", "terminal", "bash", "zsh", "fish", "pl", "php", "xlsb", "xlam", "ppam", "ppsm", "sldm", "xla", "doc", "xls", "ppt", "dot", "xlt", "pot", "cab", "iso", "img", "zst", "lz", "xar", "apk", "deb", "rpm", "whl", "msix", "appx"];
  const types = { md: "text/markdown", js: "text/javascript", command: "text/plain", pdf: "application/pdf", html: "text/html", ...Object.fromEntries(ADDED.map((extension) => [extension, "text/plain"])) };
  const tools = createTools({
    vault: new TypeVault({ types }, {} as never),
    audit: new FakeAudit(),
    access: rulesFromGrants([{ issuer: "https://x.example", subject: "alice", tools: ["*"], paths: ["**"] }]),
    facts: new FactStore({ root: "/private/tmp", maxContentBytes: 1024 }),
    bounds: DEFAULT_BOUNDS,
    writes: { crypt: fakeCrypt(), writer: writer as never, textPath: () => true, mediaType: (rel) => mediaTypeOf(types, rel), uploads: new Set(["js", "pdf"]) },
  });
  const alice: Identity = { issuer: "https://x.example", subject: "alice", email: "a@example.com" };
  const view = tools.writes as WriteTools;

  it("PRD-001.R65 review: the never list refuses create from content or bytes, edit and move targets whatever types says", async () => {
    const refused = [
      await view.create(alice, { path: "x.js", content: "alert(1)" }),
      await view.create(alice, { path: "notes/run.command", content: "open -a Calculator" }),
      await view.create(alice, { path: "x.js", bytes: Buffer.from("alert(1)").toString("base64") }),
      await view.edit(alice, { path: "x.js", revision: "r", content: "alert(2)" }),
      await view.move(alice, { path: "a.md", to: "run.command" }),
    ];
    for (const reply of refused) expect(reply).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
  });

  it("PRD-001.R65 review: no write makes a name holding a bidirectional control", async () => {
    const names = ["notes/‮txt.exe.md", "a⁦.md", "‏b.md", "‪c/d.md"];
    for (const path of names) {
      expect(await view.create(alice, { path, content: "x" }), path).toMatchObject({ ok: false });
      expect(await view.move(alice, { path: "a.md", to: path }), path).toMatchObject({ ok: false });
    }
    expect(writes).toEqual([]);
    expect(await view.create(alice, { path: "ok.md", content: "x" })).toMatchObject({ ok: true });
    expect(writes).toEqual(["create ok.md"]);
  });

  it("PRD-001.R65 review: text create refuses scripts, shortcuts, legacy Office files and installers; html follows the text-type rule", async () => {
    writes.length = 0;
    for (const extension of ADDED) {
      expect(await view.create(alice, { path: `notes/x.${extension}`, content: "x" }), extension).toMatchObject({ ok: false });
      expect(await view.move(alice, { path: "a.md", to: `x.${extension}` }), extension).toMatchObject({ ok: false });
    }
    expect(writes).toEqual([]);
    expect(await view.create(alice, { path: "page.html", content: "<p>x</p>" })).toMatchObject({ ok: true });
    expect(writes).toEqual(["create page.html"]);
  });
});

describe("PRD-001.R65 review: round three", () => {
  /** Object 2: a stream of `dictionary` over `data`; object 3, when `xref` is set: a cross-reference stream naming object 2 an object stream. */
  function xrefPdf(dictionary: string, data: Buffer, xref: boolean): Buffer {
    const entries = deflateSync(Buffer.from([0, 0, 0, 1, 9, 0, 2, 2, 0]));
    return Buffer.concat([
      Buffer.from(`%PDF-1.7\n2 0 obj\n${dictionary}\nstream\n`, "latin1"),
      data,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
      ...(xref ? [Buffer.from("3 0 obj\n<< /Type /XRef /W [1 1 1] /Size 3 /Filter /FlateDecode >>\nstream\n", "latin1"), entries, Buffer.from("\nendstream\nendobj\n", "latin1")] : []),
    ]);
  }
  const hex = Buffer.from(objects(JS).toString("hex"), "latin1");

  it("PRD-001.R65 review: a stream is an object stream by /Type, /First, or when a cross-reference stream names it one", () => {
    expect(check("pdf", streamPdf("<< /First 6 /Filter /AHx >>", hex))).toBe(UNDECODABLE);
    expect(check("pdf", streamPdf("<< /N 1 /Filter /AHx >>", hex))).toBeUndefined();
    expect(check("pdf", withXref(xrefPdf("<< /Filter /AHx >>", hex, false)))).toBeUndefined();
    expect(check("pdf", xrefPdf("<< /Filter /AHx >>", hex, true))).toBe(UNDECODABLE);
  });

  it("PRD-001.R65 review: inflates and scans every Flate stream within the budget, refusing only a container that does not decode", () => {
    expect(check("pdf", streamPdf("<< /Filter /FlateDecode >>", deflateSync(Buffer.from(JS))))).toBe("pdf contains JavaScript");
    expect(check("pdf", streamPdf("<< /Filter [/FlateDecode /FlateDecode] >>", deflateTimes(Buffer.from(JS), 2)))).toBe("pdf contains JavaScript");
    expect(check("pdf", streamPdf("<< /Filter /FlateDecode >>", Buffer.from([0x78, 0x9c, 0xff, 0xff])))).toBeUndefined();
    expect(check("pdf", streamPdf("<< /Filter /FlateDecode >>", deflateSync(Buffer.alloc(LIMITS.inflateBytes + 1))))).toBe("pdf expands past the check limit");
  });

  const docxWith = (extra: { name: string; data: string | Buffer }[], overrides = ""): Buffer =>
    zip([
      { name: "[Content_Types].xml", data: contentTypes(DOCX_MAIN).replace("</Types>", `${overrides}</Types>`) },
      { name: "word/document.xml", data: "<w:document/>" },
      packageRels("word/document.xml"),
      ...extra,
    ]);

  it("PRD-001.R65 review: Office parts are judged by declared content type: XML scanned, raster checked, anything else or undeclared refused", () => {
    expect(check("docx", docxWith([{ name: "word/x.foo", data: "x" }]))).toBe("docx holds a part with no declared content type");
    expect(check("docx", docxWith([{ name: "word/media/i.dat", data: "x" }], '<Override PartName="/word/media/i.dat" ContentType="image/x-emf"/>'))).toBe(
      "docx holds a part that is neither XML, an image, printer settings nor a font",
    );
    expect(check("docx", docxWith([{ name: "word/media/i.png", data: "<w:instrText> DDE cmd </w:instrText>" }], '<Override PartName="/word/media/i.png" ContentType="application/xml"/>'))).toBe(
      "docx contains a DDE field",
    );
    expect(check("docx", docxWith([{ name: "word/media/i.png", data: "MZ" }]))).toBe("docx holds an image part its content does not match");
    expect(check("docx", docxWith([{ name: "word/media/i.png", data: SAMPLES.png ?? "" }]))).toBeUndefined();
  });

  it("PRD-001.R65 review: a relationship target must stay inside the package, as a relative or package-rooted reference", () => {
    const related = (target: string, kind = "styles"): Buffer =>
      docxWith([
        { name: "word/_rels/document.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" Type="http://example.com/relationships/${kind}" Target="${target}"/></Relationships>` },
        { name: "word/styles.xml", data: "<w:styles/>" },
        { name: "word/media/i.png", data: SAMPLES.png ?? "" },
      ]);
    const outside = "docx links a target outside the package";
    for (const target of ["//host/word/styles.xml", "\\word\\styles.xml", "media\\i.png", "../../styles.xml", "/../x.xml", "https://example.com/x", "%2e%2e/%2e%2e/x.xml", "file:///etc/x"]) {
      expect(check("docx", related(target)), target).toBe(outside);
    }
    expect(check("docx", related("/word/styles.xml"))).toBeUndefined();
    expect(check("docx", related("missing.xml"))).toBeUndefined();
    expect(check("docx", related("NULL"))).toBeUndefined();
    expect(check("docx", related("styles.xml"))).toBeUndefined();
    expect(check("docx", related("./media/i.png", "image"))).toBeUndefined();
    expect(check("docx", related("../word/styles.xml"))).toBeUndefined();
    expect(check("docx", related("styles.xml", "aFChunk"))).toBe("docx embeds an object that is not a raster image");
  });

  it("PRD-001.R65 review: an OpenDocument href outside a hyperlink stays a relative reference inside the package", () => {
    const outside = "odt links a target outside the package";
    for (const href of ["/etc/x.png", "..\\x.png", "../x.odt", "file:///x.png"]) {
      expect(check("odt", odf(ODT, [{ name: "styles.xml", data: `<draw:image xlink:href="${href}"/>` }])), href).toBe(outside);
    }
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: '<draw:object xlink:href="./Object 1"/>' }]))).toBeUndefined();
  });
});

describe("PRD-001.R65 review: write target segments", () => {
  const writes: string[] = [];
  const writer = {
    create: (rel: string) => {
      writes.push(`create ${rel}`);
      return Promise.resolve({ ok: true as const, revision: "r" });
    },
    update: () => Promise.reject(new Error("unused")),
    move: async (from: string, to: string, approve: (touched: object) => Promise<string | undefined>) => {
      const outcome = await approve({ kind: "folder", entries: [], made: [] });
      if (outcome !== undefined) return { ok: false as const, reason: "refused" as const, refusal: outcome };
      writes.push(`move ${from} ${to}`);
      return { ok: true as const };
    },
    trash: () => Promise.reject(new Error("unused")),
  };
  const types = { md: "text/markdown" };
  const tools = createTools({
    vault: new TypeVault({ types }, {} as never),
    audit: new FakeAudit(),
    access: rulesFromGrants([{ issuer: "https://x.example", subject: "alice", tools: ["*"], paths: ["**"] }]),
    facts: new FactStore({ root: "/private/tmp", maxContentBytes: 1024 }),
    bounds: DEFAULT_BOUNDS,
    writes: { crypt: fakeCrypt(), writer: writer as never, textPath: () => true, mediaType: (rel) => mediaTypeOf(types, rel), uploads: new Set<string>() },
  });
  const alice: Identity = { issuer: "https://x.example", subject: "alice", email: "a@example.com" };
  const view = tools.writes as WriteTools;

  it("PRD-001.R65 review: no write makes a folder of a never-written type, such as an x.app bundle", async () => {
    for (const path of ["tools/x.app/run.md", "x.workflow/a.md", "a/b.APP/c/d.md", "p.prefpane/a.md", "k.kext/a.md", "f.framework/a.md"]) {
      expect(await view.create(alice, { path, content: "x" }), path).toMatchObject({ ok: false });
    }
    expect(await view.move(alice, { path: "notes", to: "y.app" })).toMatchObject({ ok: false });
    expect(await view.move(alice, { path: "notes", to: "z.app/notes" })).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
  });

  it("PRD-001.R65 review: the Arabic letter mark counts as a bidirectional control", async () => {
    expect(await view.create(alice, { path: "a؜.md", content: "x" })).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
  });

  it("PRD-001.R65 review: a folder is refused only for a code bundle extension; the never list judges file names", async () => {
    const made: string[] = [];
    const folderWriter = {
      ...writer,
      create: (rel: string) => {
        made.push(`create ${rel}`);
        return Promise.resolve({ ok: true as const, revision: "r" });
      },
      move: async (from: string, to: string, approve: (touched: object) => Promise<string | undefined>) => {
        const outcome = await approve({ kind: "folder", entries: [], made: [] });
        if (outcome !== undefined) return { ok: false as const, reason: "refused" as const, refusal: outcome };
        made.push(`move ${from} ${to}`);
        return { ok: true as const };
      },
    };
    const folders = createTools({
      vault: new TypeVault({ types }, {} as never),
      audit: new FakeAudit(),
      access: rulesFromGrants([{ issuer: "https://x.example", subject: "alice", tools: ["*"], paths: ["**"] }]),
      facts: new FactStore({ root: "/private/tmp", maxContentBytes: 1024 }),
      bounds: DEFAULT_BOUNDS,
      writes: { crypt: fakeCrypt(), writer: folderWriter as never, textPath: () => true, mediaType: (rel) => mediaTypeOf(types, rel), uploads: new Set<string>() },
    }).writes as WriteTools;
    for (const path of ["clients/example.com/a.md", "v1.img/a.md", "run.hta/a.md", "x.command/a.md", "x.zip/a.md"]) {
      expect(await folders.create(alice, { path, content: "x" }), path).toMatchObject({ ok: true });
    }
    expect(await folders.move(alice, { path: "notes", to: "example.com" })).toMatchObject({ ok: true });
    expect(await folders.move(alice, { path: "notes", to: "archive.zip" })).toMatchObject({ ok: true });
    for (const to of ["y.app", "y.bundle", "y.scptd", "y.appex", "y.qlgenerator", "y.xpc", "y.mpkg", "y.saver", "y.plugin", "y.action", "y.pkg", "y.WORKFLOW"]) {
      expect(await folders.move(alice, { path: "notes", to }), to).toMatchObject({ ok: false });
    }
    expect(made).toEqual([
      "create clients/example.com/a.md",
      "create v1.img/a.md",
      "create run.hta/a.md",
      "create x.command/a.md",
      "create x.zip/a.md",
      "move notes example.com",
      "move notes archive.zip",
    ]);
  });
});

describe("PRD-001.R65 review: calibration on real files", () => {
  const SHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const SLIDES = "application/vnd.openxmlformats-officedocument.presentationml";
  const DRAWING = "application/vnd.openxmlformats-officedocument";
  const EMF = Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.alloc(36), Buffer.from(" EMF", "latin1"), Buffer.alloc(40)]);
  const WMF = Buffer.concat([Buffer.from([0xd7, 0xcd, 0xc6, 0x9a]), Buffer.alloc(40)]);
  const types = (main: string, ...overrides: string[]): string => contentTypes(main).replace("</Types>", `${overrides.join("")}</Types>`);

  it("PRD-001.R65 review: an xlsx with comments, a VML drawing and printer settings passes", () => {
    const xlsx = zip([
      {
        name: "[Content_Types].xml",
        data: types(
          `${SHEET}.sheet.main+xml`,
          `<Default Extension="vml" ContentType="${DRAWING}.vmlDrawing"/>`,
          `<Override PartName="/xl/comments1.xml" ContentType="${SHEET}.comments+xml"/>`,
          `<Override PartName="/xl/printerSettings/printerSettings1.bin" ContentType="${SHEET}.printerSettings"/>`,
        ),
      },
      { name: "xl/workbook.xml", data: "<workbook/>" },
      packageRels("xl/workbook.xml"),
      { name: "xl/worksheets/sheet1.xml", data: '<worksheet><legacyDrawing r:id="rId2"/></worksheet>' },
      {
        name: "xl/worksheets/_rels/sheet1.xml.rels",
        data:
          `${RELS_ROOT}<Relationship Id="rId1" Type="http://example.com/printerSettings" Target="../printerSettings/printerSettings1.bin"/>` +
          '<Relationship Id="rId2" Type="http://example.com/vmlDrawing" Target="/xl/drawings/vmlDrawing1.vml"/>' +
          '<Relationship Id="rId3" Type="http://example.com/comments" Target="../comments1.xml"/></Relationships>',
      },
      { name: "xl/comments1.xml", data: "<comments><commentList/></comments>" },
      { name: "xl/drawings/vmlDrawing1.vml", data: '<xml xmlns:v="urn:schemas-microsoft-com:vml"><v:shape id="_x0000_s1025"/></xml>' },
      { name: "xl/printerSettings/printerSettings1.bin", data: Buffer.from([0x50, 0x00, 0x72, 0x00, 0x01, 0x04]) },
    ]);
    expect(check("xlsx", xlsx)).toBeUndefined();
    const elsewhere = zip([
      { name: "[Content_Types].xml", data: types(`${SHEET}.sheet.main+xml`, `<Override PartName="/xl/printerSettings1.bin" ContentType="${SHEET}.printerSettings"/>`) },
      { name: "xl/printerSettings1.bin", data: "x" },
    ]);
    expect(check("xlsx", elsewhere)).toBe("xlsx holds a part that is neither XML, an image, printer settings nor a font");
    const scanned = zip([
      { name: "[Content_Types].xml", data: types(`${SHEET}.sheet.main+xml`, `<Default Extension="vml" ContentType="${DRAWING}.vmlDrawing"/>`) },
      { name: "xl/drawings/vmlDrawing1.vml", data: '<!DOCTYPE x [<!ENTITY e "x">]><xml/>' },
    ]);
    expect(check("xlsx", scanned)).toBe("xlsx has an unreadable XML part");
  });

  it("PRD-001.R65 review: a docx with an emf, a wmf or an svg passes when its declared type and content match", () => {
    const media = (name: string, type: string, data: string | Buffer): Buffer =>
      zip([
        { name: "[Content_Types].xml", data: types(DOCX_MAIN, `<Override PartName="/word/media/${name}" ContentType="${type}"/>`) },
        { name: "word/document.xml", data: "<w:document/>" },
        packageRels("word/document.xml"),
        { name: `word/media/${name}`, data },
      ]);
    expect(check("docx", media("image1.emf", "image/x-emf", EMF))).toBeUndefined();
    expect(check("docx", media("image1.wmf", "image/x-wmf", WMF))).toBeUndefined();
    expect(check("docx", media("image1.svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
    expect(check("docx", media("image1.emf", "image/x-emf", "MZ not a metafile"))).toBe("docx holds an image part its content does not match");
    expect(check("docx", media("image1.emf", "application/octet-stream", EMF))).toBe("docx holds a part that is neither XML, an image, printer settings nor a font");
    expect(check("docx", media("image1.svg", "image/svg+xml", "<html/>"))).toBe("docx holds an image part its content does not match");
    expect(check("docx", media("image1.svg", "image/svg+xml", '<svg><w:fldSimple w:instr="DDE x"/></svg>'))).toBe("docx contains a DDE field");
  });

  it("PRD-001.R65 review: a pptx with an embedded font passes, only under fonts/ with the font type", () => {
    const font = (name: string, type: string): Buffer =>
      zip([
        { name: "[Content_Types].xml", data: types(`${SLIDES}.presentation.main+xml`, `<Override PartName="/${name}" ContentType="${type}"/>`) },
        { name: "ppt/presentation.xml", data: "<p:presentation/>" },
        packageRels("ppt/presentation.xml"),
        { name, data: Buffer.from([0, 1, 0, 0, 0, 9]) },
      ]);
    expect(check("pptx", font("ppt/fonts/font1.fntdata", "application/x-fontdata"))).toBeUndefined();
    expect(check("pptx", font("ppt/fonts/font1.odttf", `${DRAWING}.obfuscatedFont`))).toBeUndefined();
    expect(check("pptx", font("ppt/media/font1.fntdata", "application/x-fontdata"))).toBe("pptx holds a part that is neither XML, an image, printer settings nor a font");
    expect(check("pptx", font("ppt/fonts/font1.fntdata", `${DRAWING}.obfuscatedFont`))).toBe("pptx holds a part that is neither XML, an image, printer settings nor a font");
  });

  it("PRD-001.R65 review: an OpenDocument template link may be relative or a file URL with no host", () => {
    const meta = (href: string): Buffer => odf(ODT, [{ name: "meta.xml", data: `<office:meta><meta:template xlink:href="${href}"/></office:meta>` }]);
    for (const href of ["../../Templates/report.ott", "file:///home/x/report.ott", "file:///C:/Templates/report.ott"]) {
      expect(check("odt", meta(href)), href).toBeUndefined();
    }
    for (const href of ["https://example.com/t.ott", "file://host.example.com/t.ott", "file:////host/t.ott", "//host/t.ott", "\\\\host\\t.ott", "/etc/t.ott"]) {
      expect(check("odt", meta(href)), href).toBe("odt links a target outside the package");
    }
    expect(check("odt", odf(ODT, [{ name: "styles.xml", data: '<meta:template xlink:href="../t.ott"/>' }]))).toBe("odt links a target outside the package");
  });

  it("PRD-001.R65 review: a PDF with an ICC profile and a Type1C font whose bytes spell /AA passes", () => {
    expect(check("pdf", streamPdf("<< /N 3 /Alternate /DeviceRGB /Filter /FlateDecode >>", Buffer.from([0x78, 0x9c, 0xff, 0xff])))).toBeUndefined();
    const font = deflateSync(Buffer.from("\x01\x00\x04\x02/AA/x/JavaScript", "latin1"));
    expect(check("pdf", streamPdf("<< /Subtype /Type1C /Filter /FlateDecode >>", font))).toBeUndefined();
    expect(check("pdf", streamPdf("<< /Length1 9 /Filter /FlateDecode >>", font))).toBeUndefined();
    expect(check("pdf", streamPdf("<< /Subtype /Image /Filter /FlateDecode >>", font))).toBeUndefined();
    const described = Buffer.concat([
      Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /FontDescriptor /FontFile3 2 0 R >>\nendobj\n2 0 obj\n<< /Filter /FlateDecode >>\nstream\n", "latin1"),
      font,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]);
    expect(check("pdf", withXref(described))).toBeUndefined();
    expect(check("pdf", streamPdf("<< /Filter /FlateDecode >>", font))).toBe("pdf contains additional actions");
    expect(check("pdf", streamPdf("<< /Subtype /Type1C /Type /ObjStm /Filter /FlateDecode >>", deflateSync(objects(JS))))).toBe("pdf contains JavaScript");
  });

  it("PRD-001.R65 review: a reference with a control character, edge white space or a colon before its first slash refuses", () => {
    const related = (target: string): Buffer =>
      zip([
        { name: "[Content_Types].xml", data: contentTypes(DOCX_MAIN) },
        { name: "word/document.xml", data: "<w:document/>" },
        packageRels("word/document.xml"),
        { name: "word/_rels/document.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" Type="http://example.com/styles" Target="${target}"/></Relationships>` },
      ]);
    for (const target of ["&#9;javascript:alert(1)", "&#10;\\\\host\\x", " //host/x", "styles.xml ", "a&#127;.xml", "%09javascript:x", "%0a//host/x", "c:x.xml", "a:b/c.xml"]) {
      expect(check("docx", related(target)), target).toBe("docx links a target outside the package");
    }
    expect(check("docx", related("a/b:c.xml"))).toBeUndefined();
    for (const href of ["&#9;javascript:x", "%20../x", "x:y"]) {
      expect(check("odt", odf(ODT, [{ name: "styles.xml", data: `<draw:image xlink:href="${href}"/>` }])), href).toBe("odt links a target outside the package");
      expect(check("odt", odf(ODT, [{ name: "meta.xml", data: `<meta:template xlink:href="${href}"/>` }])), href).toBe("odt links a target outside the package");
    }
  });
});

describe("PRD-001.R65 review: relationship kinds and VML", () => {
  const SHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const VML_TYPE = "application/vnd.openxmlformats-officedocument.vmlDrawing";
  const xlsx = (extra: { name: string; data: string | Buffer }[], overrides = ""): Buffer =>
    zip([
      {
        name: "[Content_Types].xml",
        data: contentTypes(`${SHEET}.sheet.main+xml`).replace(
          "</Types>",
          `<Default Extension="vml" ContentType="${VML_TYPE}"/><Override PartName="/xl/printerSettings/printerSettings1.bin" ContentType="${SHEET}.printerSettings"/>${overrides}</Types>`,
        ),
      },
      { name: "xl/workbook.xml", data: "<workbook/>" },
      packageRels("xl/workbook.xml"),
      { name: "xl/printerSettings/printerSettings1.bin", data: "x" },
      { name: "xl/media/i.png", data: SAMPLES.png ?? "" },
      ...extra,
    ]);
  const linking = (kind: string, target: string): Buffer =>
    xlsx([{ name: "xl/_rels/workbook.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" Type="http://example.com/relationships/${kind}" Target="${target}"/></Relationships>` }]);

  it("PRD-001.R65 review: a relationship's target part must fit its type: printer settings, fonts and images only under their own types", () => {
    const misfit = "xlsx links a part its relationship type does not fit";
    expect(check("xlsx", linking("printerSettings", "printerSettings/printerSettings1.bin"))).toBeUndefined();
    expect(check("xlsx", linking("image", "media/i.png"))).toBeUndefined();
    expect(check("xlsx", linking("styles", "printerSettings/printerSettings1.bin"))).toBe(misfit);
    expect(check("xlsx", linking("worksheet", "media/i.png"))).toBe(misfit);
    expect(check("xlsx", linking("attachedTemplate", "printerSettings/printerSettings1.bin"))).toBe("xlsx links an external template or object");
    expect(check("xlsx", linking("package", "printerSettings/printerSettings1.bin"))).toBe(misfit);
    expect(check("xlsx", linking("image", "printerSettings/printerSettings1.bin"))).toBe(misfit);
    expect(check("xlsx", linking("styles", "workbook.xml"))).toBeUndefined();
    expect(check("xlsx", linking("styles", "missing.bin"))).toBeUndefined();
    const fonts = (kind: string): Buffer =>
      zip([
        {
          name: "[Content_Types].xml",
          data: contentTypes("application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml").replace(
            "</Types>",
            '<Override PartName="/ppt/fonts/f.fntdata" ContentType="application/x-fontdata"/></Types>',
          ),
        },
        { name: "ppt/presentation.xml", data: "<p:presentation/>" },
        packageRels("ppt/presentation.xml"),
        { name: "ppt/fonts/f.fntdata", data: "x" },
        { name: "ppt/_rels/presentation.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" Type="http://example.com/relationships/${kind}" Target="fonts/f.fntdata"/></Relationships>` },
      ]);
    expect(check("pptx", fonts("font"))).toBeUndefined();
    expect(check("pptx", fonts("slide"))).toBe("pptx links a part its relationship type does not fit");
  });

  it("PRD-001.R65 review: VML refuses src and href outside the package and any macro binding, and allows relationship ids", () => {
    const vml = (body: string): Buffer => xlsx([{ name: "xl/drawings/vmlDrawing1.vml", data: `<xml xmlns:v="urn:schemas-microsoft-com:vml">${body}</xml>` }]);
    const outside = "xlsx links a target outside the package";
    expect(check("xlsx", vml('<v:shape><v:imagedata o:relid="rId1" r:id="rId2" o:title=""/></v:shape>'))).toBeUndefined();
    expect(check("xlsx", vml('<v:shape><v:imagedata src="../media/i.png"/></v:shape>'))).toBeUndefined();
    for (const attribute of ['src="\\\\host\\x.png"', 'o:href="https://example.com/x"', 'href="file:///x"', 'z:href="//host/x"', 'src="&#9;javascript:x"']) {
      expect(check("xlsx", vml(`<v:shape><v:imagedata ${attribute}/></v:shape>`)), attribute).toBe(outside);
    }
    const macro = "xlsx binds a macro";
    expect(check("xlsx", vml('<v:shape><x:ClientData ObjectType="Button"><x:FmlaMacro>[0]!Run</x:FmlaMacro></x:ClientData></v:shape>'))).toBe(macro);
    expect(check("xlsx", vml('<v:shape o:macro=""/>'))).toBe(macro);
    expect(check("xlsx", vml('<v:shape><x:ClientData ObjectType="Note"><x:Row>1</x:Row><x:FmlaLink>A1</x:FmlaLink></x:ClientData></v:shape>'))).toBeUndefined();
    // Outside VML parts, VML links still refuse, and only a non-empty macro attribute binds one.
    const drawing = (body: string): Buffer => xlsx([{ name: "xl/drawings/drawing1.xml", data: body }]);
    expect(check("xlsx", drawing('<xdr:wsDr><xdr:sp macro="" textlink=""/></xdr:wsDr>'))).toBeUndefined();
    expect(check("xlsx", drawing('<xdr:wsDr><xdr:sp macro="[0]!Run"/></xdr:wsDr>'))).toBe(macro);
    expect(check("xlsx", drawing('<formControlPr objectType="Button" fmlaMacro="[1]!Run"/>'))).toBe(macro);
    expect(check("docx", docx([{ name: "word/x.xml", data: '<w:pict><v:imagedata src="\\\\host\\x.png"/></w:pict>' }]))).toBe("docx links a target outside the package");
    expect(check("xlsx", xlsx([], `<Override PartName="/xl/macrosheets/sheet1.xml" ContentType="application/vnd.ms-excel.macrosheet+xml"/>`))).toBe(
      "xlsx declares macro-enabled content",
    );
  });
});

describe("PRD-001.R65 review: custom XML, link attributes and svg fragments", () => {
  const item = (options: { type?: string; link?: string; name?: string; body?: string }): Buffer => {
    const name = options.name ?? "customXml/item1.xml";
    return zip([
      {
        name: "[Content_Types].xml",
        data: contentTypes(DOCX_MAIN).replace("</Types>", options.type === undefined ? "</Types>" : `<Override PartName="/${name}" ContentType="${options.type}"/></Types>`),
      },
      { name: "word/document.xml", data: "<w:document/>" },
      packageRels("word/document.xml"),
      { name, data: options.body ?? '<data><link href="https://example.com/x"/></data>' },
      {
        name: "word/_rels/document.xml.rels",
        data: `${RELS_ROOT}<Relationship Id="r1" Type="http://example.com/relationships/${options.link ?? "customXml"}" Target="../${name}"/></Relationships>`,
      },
    ]);
  };
  const outside = "docx links a target outside the package";

  it("PRD-001.R65 review: only plain custom XML data reached by custom XML relationships skips the link checks", () => {
    expect(check("docx", item({}))).toBeUndefined();
    expect(check("docx", item({ type: "text/xml" }))).toBeUndefined();
    expect(check("docx", item({ name: "customXml/itemProps1.xml", type: "application/vnd.openxmlformats-officedocument.customXmlProperties+xml", link: "customXmlProps" }))).toBeUndefined();
    expect(check("docx", item({ link: "drawing" }))).toBe(outside);
    expect(check("docx", item({ link: "vmlDrawing" }))).toBe(outside);
    expect(check("docx", item({ type: "application/vnd.openxmlformats-officedocument.drawing+xml" }))).toBe(outside);
    expect(check("docx", item({ name: "customXml/item1.vml", type: "application/vnd.openxmlformats-officedocument.vmlDrawing" }))).toBe(outside);
    expect(check("docx", item({ name: "word/item1.xml" }))).toBe(outside);
  });

  it("PRD-001.R65 review: every attribute ending in href or src is checked, and VML values that read as URLs or network paths refuse", () => {
    const part = (body: string): Buffer => docx([{ name: "word/x.xml", data: body }]);
    for (const attribute of ['althref="https://example.com/x"', 'o:althref="//host/x"', 'v:imgsrc="\\\\host\\x"', 'lowsrc="javascript:x"']) {
      expect(check("docx", part(`<w:pict><v:shape ${attribute}/></w:pict>`)), attribute).toBe(outside);
    }
    const SHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml";
    const vml = (body: string): Buffer =>
      zip([
        {
          name: "[Content_Types].xml",
          data: contentTypes(`${SHEET}.sheet.main+xml`).replace("</Types>", '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/></Types>'),
        },
        { name: "xl/workbook.xml", data: "<workbook/>" },
        packageRels("xl/workbook.xml"),
        { name: "xl/drawings/vmlDrawing1.vml", data: `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">${body}</xml>` },
      ]);
    for (const attribute of ['o:target="https://example.com/x"', 'v:file="\\\\host\\share\\x.png"', 'title="//host/x"', 'o:link="file:x"']) {
      expect(check("xlsx", vml(`<v:shape ${attribute}/>`)), attribute).toBe("xlsx links a target outside the package");
    }
    expect(
      check("xlsx", vml('<v:shape id="_x0000_s1025" type="#_x0000_t202" style="position:absolute;margin-left:59pt;visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto"><v:path o:connecttype="none"/></v:shape>')),
    ).toBeUndefined();
  });

  it("PRD-001.R65 review: an svg media part with internal fragments and a data: image passes, an external reference refuses", () => {
    const svg = (body: string): string =>
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><linearGradient id="grad1"/></defs>${body}</svg>`;
    const inside =
      '<rect fill="url(#grad1)" href="#grad1"/><use xlink:href="#a"/><image href="data:image/png;base64,iVBORw0KGgo="/><image xlink:href="data:image/png;base64,iVBORw0KGgo="/>';
    const docxSvg = (body: string): Buffer =>
      zip([
        { name: "[Content_Types].xml", data: contentTypes(DOCX_MAIN).replace("</Types>", '<Default Extension="svg" ContentType="image/svg+xml"/></Types>') },
        { name: "word/document.xml", data: "<w:document/>" },
        packageRels("word/document.xml"),
        { name: "word/media/image1.svg", data: svg(body) },
      ]);
    const pptxSvg = (body: string): Buffer =>
      zip([
        {
          name: "[Content_Types].xml",
          data: contentTypes("application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml").replace(
            "</Types>",
            '<Default Extension="svg" ContentType="image/svg+xml"/></Types>',
          ),
        },
        { name: "ppt/presentation.xml", data: "<p:presentation/>" },
        packageRels("ppt/presentation.xml"),
        { name: "ppt/media/image1.svg", data: svg(body) },
        { name: "ppt/slides/_rels/slide1.xml.rels", data: `${RELS_ROOT}<Relationship Id="r1" Type="http://example.com/relationships/image" Target="../media/image1.svg"/></Relationships>` },
      ]);
    expect(check("docx", docxSvg(inside))).toBeUndefined();
    expect(check("pptx", pptxSvg(inside))).toBeUndefined();
    // The markup rule refuses a load from elsewhere first (TASK-007 AC-4); the package link rule stays behind it.
    expect(check("docx", docxSvg('<image href="https://example.com/x.png"/>'))).toBe("docx has an svg part that contains an external resource (href)");
    expect(check("pptx", pptxSvg('<use xlink:href="\\\\host\\x.svg#a"/>'))).toBe("pptx has an svg part that contains an external resource (href)");
  });
});
