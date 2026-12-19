import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DEFAULT_TYPES } from "../config/config.js";
import { base64Length, decodeBase64 } from "./base64.js";
import { checkUpload } from "./check.js";
import { checkPdf } from "./pdf.js";
import { hasSvgRoot, mentionsSvg } from "./svg.js";
import { cleanPdf, docx, odf, pdf, PPTX_MAIN, SAMPLES, XLSX_MAIN, zip } from "./testing.js";
import { NEVER_WRITE, UPLOAD_TYPES, uploadExtensions, uploadProblem } from "./types.js";
import { tags } from "./xml.js";
import { listZip, MAX_ENTRIES, readEntry } from "./zip.js";

const LIMITS = { inflateBytes: 8 * 1024 * 1024 };
const check = (extension: string, bytes: Uint8Array): string | undefined => checkUpload(extension, bytes, LIMITS)?.message;
const code = (extension: string, bytes: Uint8Array): string | undefined => checkUpload(extension, bytes, LIMITS)?.code;
const ODT = "application/vnd.oasis.opendocument.text";

describe("PRD-001.R65 upload types", () => {
  it("PRD-001.R65: the allowlist and the never list are disjoint", () => {
    expect(NEVER_WRITE.filter((extension) => Object.hasOwn(UPLOAD_TYPES, extension))).toEqual([]);
    for (const never of ["js", "mjs", "cjs", "docm", "xlsm", "pptm", "zip", "exe", "sh", "xhtml", "mht", "mhtml"]) expect(NEVER_WRITE).toContain(never);
    for (const safe of ["svg", "html", "htm", "css", "png", "pdf", "docx", "odt", "mp4"]) expect(Object.keys(UPLOAD_TYPES)).toContain(safe);
  });

  it("PRD-001.R65: configuration only narrows the allowlist, by extension and media type", () => {
    expect([...uploadExtensions(DEFAULT_TYPES, undefined)].sort()).toEqual(["gif", "jpeg", "jpg", "pdf", "png", "webp"]);
    expect([...uploadExtensions(DEFAULT_TYPES, ["png"])]).toEqual(["png"]);
    expect([...uploadExtensions(DEFAULT_TYPES, [])]).toEqual([]);
    const types = { ...DEFAULT_TYPES, svg: "image/svg+xml", js: "text/javascript", docx: "application/zip" };
    expect(uploadExtensions(types, undefined).has("svg")).toBe(true);
    expect(uploadExtensions(types, undefined).has("js")).toBe(false);
    expect(uploadExtensions(types, undefined).has("docx")).toBe(false);
    expect(uploadProblem(types, "js")).toMatch(/never uploadable/u);
    expect(uploadProblem(types, "foo")).toMatch(/not an uploadable type/u);
    expect(uploadProblem(types, "mp4")).toMatch(/listed in types/u);
    expect(uploadProblem(types, "docx")).toMatch(/must be mapped in types to application\/vnd/u);
  });
});

describe("PRD-001.R65 base64", () => {
  it("PRD-001.R65: decodes only canonical standard base64 with padding", () => {
    expect(decodeBase64("aGk=")).toEqual(Buffer.from("hi"));
    expect(decodeBase64("")).toEqual(Buffer.alloc(0));
    for (const bad of ["aGk", "aGk==", "aG k=", "aGk=\n", "aG-_", "aGl=", "a===", "aGk=aGk="]) expect(decodeBase64(bad)).toBeUndefined();
    expect(base64Length(3)).toBe(4);
    expect(base64Length(2 * 1024 * 1024)).toBe(2_796_204);
  });
});

describe("PRD-001.R65 signatures (R50 at upload)", () => {
  it("PRD-001.R65: every signature-checked sample passes and fails under another type", () => {
    for (const [extension, bytes] of Object.entries(SAMPLES)) {
      expect(check(extension, bytes), extension).toBeUndefined();
      expect(code(extension, Buffer.from("plain text")), extension).toBe("signature");
    }
    expect(check("jpeg", SAMPLES.jpg ?? Buffer.alloc(0))).toBeUndefined();
    expect(check("jpg", SAMPLES.png ?? Buffer.alloc(0))).toBe("content is not jpg: its signature does not match");
    expect(code("png", Buffer.alloc(0))).toBe("signature");
    expect(code("avif", SAMPLES.mp4 ?? Buffer.alloc(0))).toBe("signature");
    expect(code("pdf", Buffer.from("%PDX-"))).toBe("signature");
    expect(code("docx", cleanPdf())).toBe("signature");
  });

  it("PRD-001.R65: svg, html and css must be UTF-8; svg must have an <svg> root", () => {
    expect(check("html", Buffer.from("<!doctype html><title>page</title><p>text</p>"))).toBeUndefined();
    expect(check("css", Buffer.from("body { color: red }"))).toBeUndefined();
    expect(code("html", Buffer.from([0xc3, 0x28]))).toBe("not-utf8");
    expect(code("svg", Buffer.from([0x3c, 0x73, 0x76, 0x67, 0xff]))).toBe("not-utf8");
    expect(check("svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
    expect(check("svg", Buffer.from("<html><svg/></html>"))).toBe("svg must have an <svg> root element");
  });

  it("PRD-001.R65 Fable review: svg, html, htm and css also get the check of their configured media type (TASK-012 AC-5)", () => {
    const script = Buffer.from("<p>x</p><script>alert(1)</script>");
    expect(checkUpload("css", script, LIMITS, "text/html")?.message).toBe("css contains a script element");
    expect(checkUpload("css", script, LIMITS, "text/css")).toBeUndefined();
    expect(checkUpload("html", Buffer.from("<p>x</p>p { behavior: url(x.htc) }"), LIMITS, "text/css")?.message).toBe("html contains css that runs script (behavior:)");
    expect(checkUpload("htm", Buffer.from("<p>x</p>"), LIMITS, "text/css")).toBeUndefined();
  });

  it("PRD-001.R65 Fable review G: a non-text upload type configured as markup or css gets the text check of that media type (TASK-012 AC-13)", () => {
    // bmp's signature is ASCII, so bytes can be both a bmp and a page.
    expect(checkUpload("bmp", Buffer.from("BM<p>x</p><script>alert(1)</script>"), LIMITS, "text/html")?.message).toBe("bmp contains a script element");
    expect(checkUpload("bmp", Buffer.from('BM;@import "https://example.com/x.css";'), LIMITS, "text/css")?.message).toBe("bmp contains an external resource (css)");
    expect(checkUpload("bmp", Buffer.from("BM<p>x</p>"), LIMITS, "image/svg+xml")).toBeUndefined();
    // A page a browser reads in a legacy encoding is not checked: not UTF-8 refuses.
    expect(checkUpload("png", SAMPLES.png ?? Buffer.alloc(0), LIMITS, "text/html")).toMatchObject({ code: "not-utf8", message: "png content must be valid UTF-8 as text/html" });
    expect(checkUpload("bmp", Buffer.from("BM<p>x</p>"), LIMITS, "image/bmp")).toBeUndefined();
    expect(checkUpload("png", SAMPLES.png ?? Buffer.alloc(0), LIMITS, "image/png")).toBeUndefined();
  });

  it("PRD-001.R65 Fable review H: svg and Office XML names end only at XML white space, as readers accept U+1680 in a name (TASK-012 AC-15)", () => {
    expect(mentionsSvg('<a\u1680:svg xmlns:a\u1680="http://www.w3.org/2000/svg">')).toBe(true);
    expect(hasSvgRoot("<svg\u1680>")).toBe(false);
    const [tag] = tags("<a\u1680:object/>");
    expect(tag).toMatchObject({ name: "a\u1680:object", local: "object" });
  });

  it("PRD-001.R65: the svg root scan skips the prolog and refuses anything else first", () => {
    const ok = [
      "<svg>",
      "<svg/>",
      "\ufeff<svg width='1'>",
      '<?xml version="1.0"?>\n<!-- made by hand -->\n<svg\nxmlns="http://www.w3.org/2000/svg">',
      '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg>',
    ];
    for (const text of ok) expect(hasSvgRoot(text.replace(/^\ufeff/u, "")), text).toBe(true);
    const bad = [
      "",
      "svg",
      "<svgx>",
      "<SVG>",
      "<svg:svg>",
      "<html><svg>",
      "<!-- unterminated <svg>",
      "<?xml unterminated <svg>",
      '<!DOCTYPE svg [<!ENTITY a "b">]><svg>',
      "<!DOCTYPE svg><!DOCTYPE svg><svg>",
      "text<svg>",
    ];
    for (const text of bad) expect(hasSvgRoot(text), text).toBe(false);
  });
});

describe("PRD-001.R65 Office packages", () => {
  it("PRD-001.R65: a plain docx, xlsx, pptx, odt, ods and odp pass", () => {
    expect(check("docx", docx())).toBeUndefined();
    expect(check("xlsx", docx([], XLSX_MAIN))).toBeUndefined();
    expect(check("pptx", docx([], PPTX_MAIN))).toBeUndefined();
    expect(check("odt", odf(ODT))).toBeUndefined();
    expect(check("ods", odf("application/vnd.oasis.opendocument.spreadsheet"))).toBeUndefined();
    expect(check("odp", odf("application/vnd.oasis.opendocument.presentation"))).toBeUndefined();
    expect(check("docx", docx([{ name: "word/media/image1.png", data: SAMPLES.png ?? "" }]))).toBeUndefined();
  });

  it("PRD-001.R65: refuses macros, ActiveX, non-image embeddings and macro-enabled content types", () => {
    const refusals: [string, Buffer, string][] = [
      ["docx", docx([{ name: "word/vbaProject.bin", data: "x" }]), "docx contains a VBA macro project"],
      ["xlsx", docx([{ name: "xl/vbaData.bin", data: "x" }], XLSX_MAIN), "xlsx contains a VBA macro project"],
      ["docx", docx([{ name: "custom/VBAPROJECT.BIN", data: "x" }]), "docx contains a VBA macro project"],
      ["docx", docx([{ name: "word/activeX/activeX1.xml", data: "x" }]), "docx contains ActiveX controls"],
      ["pptx", docx([{ name: "ppt/embeddings/oleObject1.bin", data: "x" }], PPTX_MAIN), "pptx embeds an object that is not a raster image"],
      ["docx", docx([{ name: "word/embeddings/run.exe", data: "MZ" }]), "docx embeds an object that is not a raster image"],
      [
        "docx",
        docx([], "application/vnd.ms-word.document.macroEnabled.main+xml"),
        "docx declares macro-enabled content",
      ],
      ["xlsx", docx([], `${XLSX_MAIN}"/><Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject`), "xlsx declares macro-enabled content"],
      ["odt", odf(ODT, [{ name: "Basic/Standard/Module1.xml", data: "x" }]), "odt contains macros"],
      ["odt", odf(ODT, [{ name: "Scripts/python/run.py", data: "x" }]), "odt contains macros"],
    ];
    for (const [extension, bytes, message] of refusals) expect(check(extension, bytes), message).toBe(message);
  });

  it("PRD-001.R65: refuses a package that is not the kind its extension promises", () => {
    expect(check("xlsx", docx())).toBe("xlsx does not declare a xlsx main part");
    expect(check("docx", zip([{ name: "word/document.xml", data: "x" }]))).toBe("docx has no [Content_Types].xml");
    expect(check("odt", odf("application/vnd.oasis.opendocument.spreadsheet"))).toBe("odt mimetype entry does not name a odt document");
    expect(check("odt", zip([{ name: "content.xml", data: "x" }]))).toBe("odt has no mimetype entry");
  });

  it("PRD-001.R65: an inflate past its cap refuses (zip bomb), declared or actual", () => {
    const bomb = docx([], "a".repeat(2 * 1024 * 1024));
    expect(check("docx", bomb)).toBe("docx has an unreadable [Content_Types].xml");
    const listing = listZip(bomb);
    expect(listing.ok).toBe(true);
    if (!listing.ok) return;
    const entry = listing.entries[0];
    if (entry === undefined) throw new Error("no entry");
    expect(readEntry(bomb, { ...entry, size: 10 }, 100)).toEqual({ ok: false, problem: "too-large" });
    expect(readEntry(bomb, entry, entry.size)).toMatchObject({ ok: true });
  });

  it("PRD-001.R65: refuses a malformed central directory", () => {
    const good = docx();
    const problem = (bytes: Buffer): string => {
      const listing = listZip(bytes);
      return listing.ok ? "ok" : listing.problem;
    };
    expect(problem(good)).toBe("ok");
    const cdOffset = good.readUInt32LE(good.length - 6);
    const mutate = (edit: (b: Buffer) => void): Buffer => {
      const copy = Buffer.from(good);
      edit(copy);
      return copy;
    };
    expect(problem(good.subarray(0, good.length - 1))).toBe("no end of central directory record");
    expect(problem(Buffer.from("PK\x03\x04"))).toBe("no end of central directory record");
    expect(problem(mutate((b) => b.writeUInt32LE(0xffffffff, b.length - 6)))).toBe("ZIP64 is not supported");
    expect(problem(mutate((b) => b.writeUInt16LE(1, b.length - 18)))).toBe("multi-disk archives are not supported");
    expect(problem(mutate((b) => b.writeUInt32LE(b.readUInt32LE(b.length - 10) - 1, b.length - 10)))).toBe(
      "central directory does not end at its end record",
    );
    expect(problem(mutate((b) => b.writeUInt32LE(0, cdOffset)))).toBe("damaged central directory");
    expect(problem(mutate((b) => b.writeUInt16LE(0x0801, cdOffset + 8)))).toBe("encrypted entries are not supported");
    expect(problem(mutate((b) => b.writeUInt16LE(0x0801, 6)))).toBe("encrypted entries are not supported");
    expect(problem(mutate((b) => b.writeUInt16LE(12, cdOffset + 10)))).toBe("unsupported compression method");
    expect(problem(mutate((b) => b.writeUInt32LE(0xffffffff, cdOffset + 24)))).toBe("ZIP64 is not supported");
    expect(problem(mutate((b) => b.writeUInt32LE(0, 0)))).toBe("damaged local header");
    expect(problem(mutate((b) => b.write("X", 30, "latin1")))).toBe("local header names another entry");
    const overrun = (b: Buffer): void => {
      const size = b.readUInt32LE(cdOffset + 20) + 4096;
      b.writeUInt32LE(size, cdOffset + 20);
      b.writeUInt32LE(size, 18);
    };
    expect(problem(mutate(overrun))).toBe(
      "entry data overruns the central directory",
    );
    expect(problem(zip([{ name: "a", data: "1" }, { name: "A", data: "2" }]))).toBe("duplicate entry name");
    expect(problem(zip([{ name: "../a", data: "1" }]))).toBe("unsafe entry name");
    expect(problem(zip([{ name: "a\\b", data: "1" }]))).toBe("unsafe entry name");
    expect(problem(zip([{ name: "/a", data: "1" }]))).toBe("unsafe entry name");
    const many = zip(Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ name: String(i), data: "", method: 0 as const })));
    expect(problem(many)).toBe(`more than ${String(MAX_ENTRIES)} entries`);
    // Two directory records pointing at the same data: overlapping entries.
    const one = zip([{ name: "a", data: "x".repeat(100) }]);
    const oneCd = one.readUInt32LE(one.length - 6);
    const record = one.subarray(oneCd, one.length - 22);
    const twin = Buffer.from(record);
    twin.write("a", 46, "latin1");
    const overlapped = Buffer.concat([one.subarray(0, oneCd), record, twin, Buffer.alloc(22)]);
    overlapped.writeUInt32LE(0x06054b50, overlapped.length - 22);
    overlapped.writeUInt16LE(2, overlapped.length - 14);
    overlapped.writeUInt16LE(2, overlapped.length - 12);
    overlapped.writeUInt32LE(record.length * 2, overlapped.length - 10);
    overlapped.writeUInt32LE(oneCd, overlapped.length - 6);
    expect(problem(overlapped)).toBe("duplicate entry name");
    const renamed = Buffer.from(overlapped);
    renamed.write("b", oneCd + record.length + 46, "latin1");
    expect(problem(renamed)).toBe("entries overlap");
    expect(check("docx", mutate((b) => b.writeUInt32LE(0, cdOffset)))).toBe("docx is not a well-formed package: damaged central directory");
  });

  it("PRD-001.R65: refuses entries that overlap", () => {
    // Entry b's local header sits inside entry a's data.
    const inner = zip([{ name: "b", data: "y", method: 0 }]);
    const innerLocal = inner.subarray(0, inner.readUInt32LE(inner.length - 6));
    const aName = Buffer.from("a");
    const aData = Buffer.concat([innerLocal, Buffer.from("pad")]);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(aData.length, 18);
    local.writeUInt32LE(aData.length, 22);
    local.writeUInt16LE(aName.length, 26);
    const aLocal = Buffer.concat([local, aName, aData]);
    const cd = (name: string, offset: number, size: number): Buffer => {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt32LE(size, 20);
      header.writeUInt32LE(size, 24);
      header.writeUInt16LE(name.length, 28);
      header.writeUInt32LE(offset, 42);
      return Buffer.concat([header, Buffer.from(name)]);
    };
    const directory = Buffer.concat([cd("a", 0, aData.length), cd("b", 31, 1)]);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(2, 8);
    end.writeUInt16LE(2, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(aLocal.length, 16);
    const bytes = Buffer.concat([aLocal, directory, end]);
    const listing = listZip(bytes);
    expect(listing.ok ? "ok" : listing.problem).toBe("entries overlap");
  });
});

describe("PRD-001.R65 PDF", () => {
  it("PRD-001.R65: a clean PDF passes", () => {
    expect(check("pdf", cleanPdf())).toBeUndefined();
  });

  it("PRD-001.R65: refuses active features, raw, escaped or in an object stream", () => {
    const refusals: [Buffer, string][] = [
      [pdf("<< /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>"), "pdf contains JavaScript"],
      [pdf("<< /Type /Catalog /OpenAction << /S /J#61vaScript >> >>"), "pdf contains JavaScript"],
      [pdf({ objectStream: ["<< /S /JavaScript /JS (app.alert(1)) >>"] }), "pdf contains JavaScript"],
      [pdf({ objectStream: ["<</JS(x)>>"] }), "pdf contains JavaScript"],
      [pdf("<< /S /Launch /F (cmd.exe) >>"), "pdf contains a launch action"],
      [pdf("<< /Type /EmbeddedFile >>"), "pdf contains embedded files"],
      [pdf({ objectStream: ["<< /Names << /EmbeddedFiles 9 0 R >> >>"] }), "pdf contains embedded files"],
      [pdf("<< /Subtype /RichMedia >>"), "pdf contains rich media"],
      [pdf("<< /AcroForm << /XFA 9 0 R >> >>"), "pdf contains an XFA form"],
      [pdf("<< /Encrypt 9 0 R >>"), "pdf is encrypted, so it cannot be checked"],
    ];
    for (const [bytes, message] of refusals) expect(check("pdf", bytes), message).toBe(message);
    // Names are matched whole: /JSON and /Launcher are other names.
    expect(check("pdf", pdf("<< /JSON 1 /Launcher 2 >>"))).toBeUndefined();
  });

  it("PRD-001.R65: refuses a damaged object stream and an inflate past the cap (zip bomb)", () => {
    const damaged = Buffer.concat([
      Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter /FlateDecode >>\nstream\n", "latin1"),
      deflateSync(Buffer.from("x".repeat(1000))).subarray(0, 8),
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]);
    expect(check("pdf", damaged)).toBe("pdf has a damaged compressed stream");
    const bomb = pdf({ objectStream: Buffer.alloc(1024 * 1024) });
    expect(checkPdf(bomb, 1024 * 1024)).toBeUndefined();
    expect(checkPdf(bomb, 1024 * 1024 - 1)?.message).toBe("pdf expands past the check limit");
    expect(checkPdf(pdf({ objectStream: Buffer.alloc(600_000) }, { objectStream: Buffer.alloc(600_000) }), 1_000_000)?.message).toBe("pdf expands past the check limit");
  });
});
