import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DEFAULT_BOUNDS } from "../config/config.js";
import { checkUpload } from "./check.js";
import { CEILING_MS, LINEAR_RATIO, scaling } from "./testing.js";

/** The production limits at the default bounds: inflate budget four times the largest upload. */
const LIMITS = { inflateBytes: 4 * DEFAULT_BOUNDS.uploadBytes };
const check = (bytes: Uint8Array): string | undefined => checkUpload("pdf", bytes, LIMITS)?.message;
const JS = "<< /S /JavaScript /JS (app.alert(1)) >>";
const NESTED = "pdf nests object streams deeper than the check decodes";

/** Expects the check of `make(n)` and `make(4n)` to scale linearly (see `scaling`), the larger under CEILING_MS; adds the timing note to `notes`. */
function expectLinear(name: string, make: (scale: 1 | 4) => Uint8Array, notes: string[]): void {
  const inputs = { 1: make(1), 4: make(4) };
  const { large, ratio, note } = scaling(name, (scale) => checkUpload("pdf", inputs[scale], LIMITS));
  notes.push(note);
  expect(ratio, `${name}: ratio of 4n to n`).toBeLessThan(LINEAR_RATIO);
  expect(large, `${name}: ms at 4n`).toBeLessThan(CEILING_MS);
}

/** `unit` repeated after a PDF header to exactly `size` bytes. */
function repeated(unit: string, size: number): Buffer {
  const head = "%PDF-1.7\n";
  const body = unit.repeat(Math.ceil((size - head.length) / unit.length)).slice(0, size - head.length);
  return Buffer.from(head + body, "latin1");
}

/** A Flate object stream object holding `member` as object `number`; padded so deflate never falls back to a stored block, which would show the member in the raw file. */
function objectStream(number: number, member: Buffer): Buffer {
  const index = `${String(number)} 0\n`;
  const data = deflateSync(Buffer.concat([Buffer.from(index, "latin1"), member, Buffer.from(`\n${" ".repeat(1024)}`, "latin1")]));
  return Buffer.concat([
    Buffer.from(`<< /Type /ObjStm /N 1 /First ${String(index.length)} /Filter /FlateDecode /Length ${String(data.length)} >>\nstream\n`, "latin1"),
    data,
    Buffer.from("\nendstream", "latin1"),
  ]);
}

/** A PDF whose object 1 is `levels` object streams nested, the innermost holding `member` as object 100. */
function nestedPdf(levels: number, member: string | Buffer): Buffer {
  let object = typeof member === "string" ? Buffer.from(member, "latin1") : member;
  for (let level = 0; level < levels; level += 1) object = objectStream(100 + level, object);
  return body(object);
}

/** A PDF of the given objects, numbered from 1. */
function body(...objects: readonly (string | Buffer)[]): Buffer {
  return Buffer.concat([
    Buffer.from("%PDF-1.7\n", "latin1"),
    ...objects.map((object, i) => Buffer.concat([Buffer.from(`${String(i + 1)} 0 obj\n`, "latin1"), Buffer.from(object), Buffer.from("\nendobj\n", "latin1")])),
    Buffer.from("trailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1"),
  ]);
}

/** The review's sample: object 6, an object stream inside object stream 5, holds object 7, a JavaScript action; a cross-reference stream says so. */
function nestedObjStmPdf(): Buffer {
  const outer = deflateSync(Buffer.concat([Buffer.from("6 0\n", "latin1"), objectStream(7, Buffer.from("<< /S /JavaScript /JS (app.alert\\(1\\)) >>", "latin1"))]));
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (bytes: Buffer): void => {
    parts.push(bytes);
    size += bytes.length;
  };
  push(Buffer.from("%PDF-1.7\n", "latin1"));
  const body = (n: number, text: string): void => {
    offsets[n] = size;
    push(Buffer.from(`${String(n)} 0 obj\n${text}\nendobj\n`, "latin1"));
  };
  body(1, "<< /Type /Catalog /Pages 2 0 R /OpenAction 7 0 R >>");
  body(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  body(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>");
  offsets[5] = size;
  push(Buffer.from(`5 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${String(outer.length)} >>\nstream\n`, "latin1"));
  push(outer);
  push(Buffer.from("\nendstream\nendobj\n", "latin1"));
  const xrefAt = size;
  const row = (type: number, a: number, b: number): Buffer => {
    const r = Buffer.alloc(7);
    r.writeUInt8(type, 0);
    r.writeUInt32BE(a, 1);
    r.writeUInt16BE(b, 5);
    return r;
  };
  const rows = Buffer.concat([
    row(0, 0, 65535),
    row(1, offsets[1] ?? 0, 0),
    row(1, offsets[2] ?? 0, 0),
    row(1, offsets[3] ?? 0, 0),
    row(0, 0, 0),
    row(1, offsets[5], 0),
    row(2, 5, 0),
    row(2, 6, 0),
    row(1, xrefAt, 0),
  ]);
  push(Buffer.from(`8 0 obj\n<< /Type /XRef /Size 9 /W [1 4 2] /Root 1 0 R /Length ${String(rows.length)} >>\nstream\n`, "latin1"));
  push(rows);
  push(Buffer.from(`\nendstream\nendobj\nstartxref\n${String(xrefAt)}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

/** A cross-reference stream object whose type 2 entries name each of `objectStreams`. */
function xrefNaming(...objectStreams: number[]): string {
  const rows = Buffer.concat(objectStreams.map((n) => Buffer.from([2, 0, 0, 0, n, 0, 0])));
  return `<< /Type /XRef /W [1 4 2] /Length ${String(rows.length)} >>\nstream\n${rows.toString("latin1")}\nendstream`;
}

/** A deterministic generator of PDF-flavored noise: tokens a hostile file would repeat, in random order. */
function noise(seed: number, size: number): Buffer {
  const tokens = ["1", "0", "12", " ", "\n", "\r", "%", "% ", "obj", "<<", ">>", "stream\n", "endstream", "(", ")", "\\", "[", "]", "<", ">", "/", "R", "/Length 5", "/Type /ObjStm", "/First 4", "/W [1 2 1]", "/FontFile", "/URI", "#4a", "endobj"];
  let state = seed;
  const parts: string[] = ["%PDF-1.7\n"];
  let length = parts[0]?.length ?? 0;
  while (length < size) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const token = tokens[state % tokens.length] ?? " ";
    parts.push(token);
    length += token.length;
  }
  return Buffer.from(parts.join("").slice(0, size), "latin1");
}

/** Shapes that made an earlier parser backtrack or rescan: each unit repeated to fill the file. */
const ADVERSARIAL: Readonly<Record<string, string>> = {
  "comment spaces (the review's ReDoS)": "% ",
  "header tokens": "1 0 ",
  "headers in strings": "1 0 obj (",
  "headers over comment lines": "1 %c\n0 %d\n",
  "comments after dictionaries": ">> %",
  "dictionaries before streams": ">>\nstream\n",
  "font files in strings": "/FontFile (",
  "uris in strings": "/URI (",
  "nested arrays": "1 0 obj [",
  "nested dictionaries": "1 0 obj <</A ",
  "digit runs": "1234567890 ",
  "obj keywords": "obj ",
  "lines": "\r",
};

describe("PRD-001.R65 review: PDF headers are found by a linear lexer", () => {
  it("PRD-001.R65 review: the review's comment sample scales linearly", async ({ annotate }) => {
    const notes: string[] = [];
    expectLinear("comment sample", (scale) => Buffer.from(`%PDF-1.7\n1 ${"% ".repeat(40 * scale)}x`, "latin1"), notes);
    await annotate(notes.join("; "));
  });

  it("PRD-001.R65 review: each adversarial shape scales linearly from 16 to 64 KiB", async ({ annotate }) => {
    const notes: string[] = [];
    for (const [name, unit] of Object.entries(ADVERSARIAL)) expectLinear(name, (scale) => repeated(unit, 16 * 1024 * scale), notes);
    await annotate(notes.join("; "));
  });

  it("PRD-001.R65 review: each adversarial shape and random noise scales linearly up to the upload limit", async ({ annotate }) => {
    const quarter = DEFAULT_BOUNDS.uploadBytes / 4;
    const notes: string[] = [];
    for (const [name, unit] of Object.entries(ADVERSARIAL)) expectLinear(name, (scale) => repeated(unit, quarter * scale), notes);
    for (const seed of [1, 2, 3, 4]) expectLinear(`seed ${String(seed)}`, (scale) => noise(seed, quarter * scale), notes);
    await annotate(notes.join("; "));
  }, 120_000);

  it("PRD-001.R65 review: a header split by comments on separate lines still owns its stream", () => {
    expect(check(Buffer.from("%PDF-1.7\n1 %a\n0 %b\nobj\n<< /Length 4 >>\nstream\nabcd\nendstream\nendobj\n", "latin1"))).toBeUndefined();
    expect(check(Buffer.from(`%PDF-1.7\n1 %a\n0\n%b\nobj\n<< /Type /ObjStm /N 1 /First 0 /Filter /ASCIIHexDecode /Length 2 >>\nstream\n30\nendstream\nendobj\n`, "latin1"))).toBe(
      "pdf has an object stream the check cannot decode",
    );
  });

  it("PRD-001.R65 review: a dictionary then stream with no header refuses, a header glued to a word does not count", () => {
    expect(check(Buffer.from("%PDF-1.7\nx1 0 obj\n<< /Length 4 >>\nstream\nabcd\nendstream\n", "latin1"))).toBe("pdf has a malformed stream");
    expect(check(Buffer.from("%PDF-1.7\n1 0 %c obj\n<< /Length 4 >>\nstream\nabcd\nendstream\n", "latin1"))).toBe("pdf has a malformed stream");
  });
});

describe("PRD-001.R65 review: object streams nested in object streams", () => {
  it("PRD-001.R65 review: the review's sample is refused for its JavaScript", () => {
    expect(check(nestedObjStmPdf())).toBe("pdf contains JavaScript");
  });

  it("PRD-001.R65 review: JavaScript four object streams deep is found, five deep refuses", () => {
    expect(check(nestedPdf(2, JS))).toBe("pdf contains JavaScript");
    expect(check(nestedPdf(4, JS))).toBe("pdf contains JavaScript");
    expect(check(nestedPdf(4, "<< /Type /Font >>"))).toBeUndefined();
    expect(check(nestedPdf(5, "<< /Type /Font >>"))).toBe(NESTED);
  });

  it("PRD-001.R65 review: a Flate stream inside an object stream is inflated and scanned", () => {
    const data = deflateSync(Buffer.from(JS, "latin1"));
    const member = Buffer.concat([Buffer.from(`<< /Filter /FlateDecode /Length ${String(data.length)} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
    expect(check(nestedPdf(1, member))).toBe("pdf contains JavaScript");
  });

  it("PRD-001.R65 review: a stream in an object stream that no member offset claims refuses", () => {
    expect(check(nestedPdf(1, "<< /Length 4 >>\nstream\nabcd\nendstream"))).toBeUndefined();
    expect(check(nestedPdf(1, "<< /A 1 >>\n<< /Length 4 >>\nstream\nabcd\nendstream"))).toBe("pdf has a malformed stream");
  });

  it("PRD-001.R65 review: a nested stream a cross-reference stream names as an object stream decodes strictly", () => {
    const member = Buffer.from("<< /Filter /ASCIIHexDecode /Length 4 >>\nstream\n3130\nendstream", "latin1");
    expect(check(body(objectStream(100, member)))).toBeUndefined();
    expect(check(body(objectStream(100, member), xrefNaming(100)))).toBe("pdf has an object stream the check cannot decode");
  });
});
