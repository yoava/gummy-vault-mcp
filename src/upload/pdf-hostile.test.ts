import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DEFAULT_BOUNDS } from "../config/config.js";
import { checkUpload } from "./check.js";
import { CEILING_MS, cpuTime, LINEAR_RATIO, pdf, scaling, withXref } from "./testing.js";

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

/** A PDF of the given objects, numbered from 1, with a cross-reference table. */
function body(...objects: readonly (string | Buffer)[]): Buffer {
  return withXref(
    Buffer.concat([
      Buffer.from("%PDF-1.7\n", "latin1"),
      ...objects.map((object, i) => Buffer.concat([Buffer.from(`${String(i + 1)} 0 obj\n`, "latin1"), Buffer.from(object), Buffer.from("\nendobj\n", "latin1")])),
    ]),
  );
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
    expect(check(withXref(Buffer.from("%PDF-1.7\n1 %a\n0 %b\nobj\n<< /Length 4 >>\nstream\nabcd\nendstream\nendobj\n", "latin1")))).toBeUndefined();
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

/** The third review's sample: object 5's dictionary holds a second header `6 0 obj << /Length L >>`, so a strict parser gives its stream to object 6; pdf.js reads object 5 as an object stream holding object 7, an OpenAction JavaScript, which a cross-reference stream points to. */
function shadowedObjStmPdf(): Buffer {
  const data = deflateSync(Buffer.from(`7 0\n<< /S /JavaScript /JS (app.alert\\(1\\)) >>\n${" ".repeat(1024)}`, "latin1"));
  const objects: [number, Buffer][] = [
    [1, Buffer.from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction 7 0 R >>\nendobj\n", "latin1")],
    [2, Buffer.from("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n", "latin1")],
    [3, Buffer.from("3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>\nendobj\n", "latin1")],
    [5, Buffer.concat([Buffer.from(`5 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode 6 0 obj << /Length ${String(data.length)} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream\nendobj\n", "latin1")])],
  ];
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n", "latin1")];
  const offsets = new Map<number, number>();
  let size = parts[0]?.length ?? 0;
  for (const [number, raw] of objects) {
    offsets.set(number, size);
    parts.push(raw);
    size += raw.length;
  }
  const row = (type: number, a: number, b: number): Buffer => {
    const out = Buffer.alloc(7);
    out.writeUInt8(type, 0);
    out.writeUInt32BE(a, 1);
    out.writeUInt16BE(b, 5);
    return out;
  };
  const rows: Buffer[] = [];
  for (let number = 0; number <= 8; number += 1) {
    const at = number === 8 ? size : offsets.get(number);
    rows.push(number === 7 ? row(2, 5, 0) : at !== undefined ? row(1, at, 0) : row(0, 0, number === 0 ? 65535 : 0));
  }
  const xref = Buffer.concat(rows);
  parts.push(Buffer.from(`8 0 obj\n<< /Type /XRef /Size 9 /W [1 4 2] /Root 1 0 R /Length ${String(xref.length)} >>\nstream\n`, "latin1"), xref);
  parts.push(Buffer.from(`\nendstream\nendobj\nstartxref\n${String(size)}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

describe("PRD-001.R65 review: stream data is framed in one pass", () => {
  it("PRD-001.R65 review: streams with no endstream refuse, and their check scales linearly at 2 and 8 MiB under the ceiling", async ({ annotate }) => {
    const unit = "1 0 obj<</F/Fl>>stream\n";
    // Each stream opens with a zlib header and closes its object, so all of them reach the one endstream at the end.
    const zlibUnit = "1 0 obj<</F/Fl>>stream\nx\x9c endobj\n";
    const shapes: Record<string, (scale: 1 | 4) => Buffer> = {
      "the review's streams with no endstream": (scale) => repeated(unit, 2 * 1024 * 1024 * scale),
      "zlib streams sharing one endstream": (scale) => Buffer.concat([repeated(zlibUnit, 2 * 1024 * 1024 * scale - 10), Buffer.from("endstream\n", "latin1")]),
    };
    const notes: string[] = [];
    for (const [name, make] of Object.entries(shapes)) {
      const inputs = { 1: make(1), 4: make(4) };
      expect(check(inputs[4]), name).not.toBeUndefined();
      const { large, ratio, note } = scaling(name, (scale) => checkUpload("pdf", inputs[scale], LIMITS));
      notes.push(note);
      expect(ratio, `${name}: ratio of 4n to n`).toBeLessThan(LINEAR_RATIO);
      expect(large, `${name}: CPU ms at 8 MiB`).toBeLessThan(CEILING_MS);
    }
    await annotate(notes.join("; "));
  }, 120_000);

  it("PRD-001.R65 review: many tiny zlib streams are charged per inflate, at 2 and 8 MiB under the ceiling and 256 MB, scaling linearly", async ({ annotate }) => {
    const empty = deflateSync(Buffer.alloc(0));
    /** Numbered objects built by `make` up to `size` bytes. */
    const numbered = (size: number, make: (i: number) => Buffer): Buffer => {
      const parts: Buffer[] = [Buffer.from("%PDF-1.7\n", "latin1")];
      let total = parts[0]?.length ?? 0;
      for (let i = 1; ; i += 1) {
        const part = make(i);
        if (total + part.length > size) break;
        parts.push(part);
        total += part.length;
      }
      return Buffer.concat(parts);
    };
    const shapes: Record<string, (scale: 1 | 4) => Buffer> = {
      "the review's bad zlib streams": (scale) => numbered(2 * 1024 * 1024 * scale, (i) => Buffer.from(`${String(i)} 0 obj<<>>stream\nx\x9cZZZZ\nendstream\nendobj\n`, "latin1")),
      "empty zlib streams": (scale) =>
        numbered(2 * 1024 * 1024 * scale, (i) => Buffer.concat([Buffer.from(`${String(i)} 0 obj<</Length ${String(empty.length)}>>stream\n`, "latin1"), empty, Buffer.from("\nendstream\nendobj\n", "latin1")])),
    };
    const MB = 1024 * 1024;
    const notes: string[] = [];
    for (const [name, make] of Object.entries(shapes)) {
      const inputs = { 1: make(1), 4: make(4) };
      for (const scale of [1, 4] as const) {
        const rss = process.memoryUsage().rss;
        const peak = process.resourceUsage().maxRSS * 1024;
        expect(check(inputs[scale]), `${name} at ${String(2 * scale)} MiB`).toBe("pdf is too complex to check");
        const grown = Math.max(process.memoryUsage().rss - rss, process.resourceUsage().maxRSS * 1024 - peak);
        notes.push(`${name} ${String(2 * scale)} MiB: +${String(Math.round(grown / MB))} MB`);
        expect(grown, `${name} at ${String(2 * scale)} MiB: memory growth`).toBeLessThan(256 * MB);
      }
      const { large, ratio, note } = scaling(name, (scale) => checkUpload("pdf", inputs[scale], LIMITS));
      notes.push(note);
      expect(ratio, `${name}: ratio of 4n to n`).toBeLessThan(LINEAR_RATIO);
      expect(large, `${name}: CPU ms at 8 MiB`).toBeLessThan(CEILING_MS);
    }
    await annotate(notes.join("; "));
  }, 120_000);

  it("PRD-001.R65 review: a stream starting inside another stream's data, before its first endstream, refuses", () => {
    const shared = body("<< /A 1 >>\nstream\nx\x9c", "<< /B 2 >>\nstream\nx\x9c\nendstream");
    expect(check(shared)).toBe("pdf has a malformed stream");
    expect(check(body("<< /A 1 >>\nstream\nx\x9c\nendstream", "<< /B 2 >>\nstream\nx\x9c\nendstream"))).toBeUndefined();
  });

  it("PRD-001.R65 review: a stream with no endstream after it refuses as damaged", () => {
    const data = deflateSync(Buffer.from("1 0 << /A 1 >>", "latin1"));
    const open = Buffer.concat([Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode >>\nstream\n", "latin1"), data]);
    expect(check(open)).toBe("pdf has a damaged compressed stream");
  });
});

describe("PRD-001.R65 review: the check fails closed where PDF parsers disagree", () => {
  it("PRD-001.R65 review: the review's object stream shadowed by a nested header refuses", () => {
    expect(check(shadowedObjStmPdf())).toBe("pdf has a malformed stream");
  });

  it("PRD-001.R65 review: an object header inside another object's dictionary refuses, with or without a stream", () => {
    expect(check(body("<< /A 1 >>", "<< /B 2 3 0 obj << /C 4 >> >>"))).toBe("pdf has a malformed stream");
    expect(check(body("<< /A 1 >>", "<< /B 2 >>"))).toBeUndefined();
  });

  it("PRD-001.R65 review: an endobj inside a string, a comment or a name does not close an object", () => {
    const raw = (first: string): Buffer => withXref(Buffer.from(`%PDF-1.7\n1 0 obj\n${first}\n2 0 obj\n<< /B 2 >>\nendobj\n`, "latin1"));
    expect(check(raw("<< /A (x endobj)"))).toBe("pdf has a malformed stream");
    expect(check(raw("<< /A 1 % endobj"))).toBe("pdf has a malformed stream");
    expect(check(raw("<< /A /endobj"))).toBe("pdf has a malformed stream");
    expect(check(raw("<< /A (x endobj) >> % endobj\nendobj"))).toBeUndefined();
    // A stream object may end at its framed endstream with no endobj, as some writers emit.
    expect(check(raw("<< /Length 2 >>\nstream\nab\nendstream"))).toBeUndefined();
    expect(check(raw("<< /Length 2 /T (endobj) >>\nstream\nab\nendstream % endobj"))).toBeUndefined();
  });

  it("PRD-001.R65 review: a stream whose owning dictionary the strict parser cannot read refuses", () => {
    const data = deflateSync(Buffer.from("7 0 << /A 1 >>", "latin1"));
    const object = Buffer.concat([Buffer.from("<< /Type /ObjStm /N 1 /First 4 6 /Filter /FlateDecode >>\nstream\n", "latin1"), data, Buffer.from("\nendstream", "latin1")]);
    expect(check(body(object))).toBe("pdf has a malformed stream");
  });

  it("PRD-001.R65 review: stream data with a zlib header is inflated and scanned whatever filter it declares, images and fonts excepted", () => {
    const data = deflateSync(Buffer.from(`${JS}\n${" ".repeat(1024)}`, "latin1"));
    const stream = (dict: string): Buffer => Buffer.concat([Buffer.from(`${dict}\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
    expect(check(body(stream(`<< /Length ${String(data.length)} >>`)))).toBe("pdf contains JavaScript");
    expect(check(body(stream("<< /Filter /DCTDecode >>")))).toBe("pdf contains JavaScript");
    expect(check(body(stream("<< /Filter /ASCIIHexDecode >>")))).toBe("pdf contains JavaScript");
    expect(check(body(stream("<< /Subtype /Image /Width 1 /Height 1 /Filter /DCTDecode >>")))).toBeUndefined();
  });
});

describe("PRD-001.R65 codex: object streams decode under the default predictor (F35)", () => {
  const member = Buffer.from("100 0\n<< /Type /Font >>", "latin1");
  const objStm = (parms: string): Buffer => {
    const data = deflateSync(member);
    return Buffer.concat([Buffer.from(`<< /Type /ObjStm /N 1 /First 6 /Filter /FlateDecode${parms} /Length ${String(data.length)} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
  };

  it("PRD-001.R65 codex: /Predictor 1 and an empty /DecodeParms mean no prediction; TIFF predictor 2 still refuses", () => {
    expect(check(body(objStm(" /DecodeParms << /Predictor 1 >>")))).toBeUndefined();
    expect(check(body(objStm(" /DecodeParms << >>")))).toBeUndefined();
    expect(check(body(objStm(" /DecodeParms << /Predictor 2 /Columns 4 >>")))).toBe("pdf has an object stream the check cannot decode");
  });
});

describe("PRD-001.R65 codex: a /URI value the check cannot read refuses (F31)", () => {
  const UNREADABLE = "pdf has a link the check cannot read";
  const JS_LINK = "pdf contains a javascript: link";

  it("PRD-001.R65 codex: a hex string with a non-hex digit, an unclosed string or a malformed number refuses; no value at a dictionary end passes", () => {
    expect(check(body("<< /S /URI /URI <61z62> >>"))).toBe(UNREADABLE);
    expect(check(body("<< /S /URI /URI (javascript:x >>"))).toBe(UNREADABLE);
    expect(check(body("<< /S /URI /URI --2 >>"))).toBe(UNREADABLE);
    expect(check(body("<< /S /URI /URI <6874747073> >>"))).toBeUndefined();
    expect(check(body("<< /Type /Action /S /URI>>"))).toBeUndefined();
  });

  it("PRD-001.R65 codex: a reference written with signed or decimal numbers resolves as pdf.js reads it", () => {
    for (const ref of ["+2 0 R", "2.0 0 R", "2 +0 R", "+2 -0 R"]) expect(check(body(`<< /S /URI /URI ${ref} >>`, "(javascript:x)")), ref).toBe(JS_LINK);
    expect(check(body("<< /S /URI /URI +2 0 R >>", "(https://example.com/)"))).toBeUndefined();
    expect(check(body("<< /S /URI /URI -2 0 R >>", "(https://example.com/)"))).toBe(JS_LINK);
  });
});

describe("PRD-001.R65 codex: object stream offsets are read as a reader reads them (F33)", () => {
  const UNDECODABLE = "pdf has an object stream the check cannot decode";
  /** Object 2: an object stream whose content is `index` then `members`, with `/N n` and `/First` at the members. */
  const withIndex = (index: string, members: string, n: number, first = index.length): Buffer => {
    const data = deflateSync(Buffer.from(index + members, "latin1"));
    return Buffer.concat([Buffer.from(`<< /Type /ObjStm /N ${String(n)} /First ${String(first)} /Filter /FlateDecode /Length ${String(data.length)} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
  };
  const LINK = "<< /S /URI /URI 101 0 R >>";
  const MEMBERS = "<< /Type /Annot >>\n(https://example.com/)\n";

  it("PRD-001.R65 codex: reads the pairs through comments and finds each member", () => {
    expect(check(body(LINK, withIndex("100 0 % the annotation\n101 19\n", MEMBERS, 2)))).toBeUndefined();
    expect(check(body(LINK, withIndex("100 0 101 19\n", MEMBERS, 2)))).toBeUndefined();
  });

  it("PRD-001.R65 codex: refuses fewer pairs than /N, pairs past /First, offsets out of order or past the content, and a non-integer", () => {
    const refusals: [string, number, number?][] = [
      ["100 0\n", 2],
      ["100 0          \n", 2],
      ["100 0 101 19\n", 2, 8],
      ["100 19 101 0\n", 2],
      ["100 0 101 19 102 900\n", 3],
      ["100 0 101 1.5\n", 2],
      ["100 0 101 -19\n", 2],
      ["100 0 101 19 R\n", 2],
    ];
    for (const [index, n, first] of refusals) expect(check(body(LINK, withIndex(index, MEMBERS, n, first))), index).toBe(UNDECODABLE);
  });

  it("PRD-001.R65 codex: refuses a huge /N before reading any pair", () => {
    // Constant work: CPU time, not wall time, so a busy host does not fail it.
    const spent = cpuTime(() => {
      expect(check(body(LINK, withIndex("100 0 101 19\n", MEMBERS, 1_000_000_000)))).toBe(UNDECODABLE);
    });
    expect(spent, "CPU ms").toBeLessThan(1000);
  });
});

describe("PRD-001.R65 codex: a stream that is both an object stream and a cross-reference stream refuses (S1)", () => {
  const UNDECODABLE = "pdf has an object stream the check cannot decode";
  /** Object 2: a Flate stream of `content` under `keys`. */
  const stream = (keys: string, content: string): Buffer => {
    const data = deflateSync(Buffer.from(content, "latin1"));
    return Buffer.concat([Buffer.from(`<< ${keys} /Filter /FlateDecode /Length ${String(data.length)} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
  };
  const LINK = "<< /S /URI /URI 101 0 R >>";
  const MEMBERS = "100 0 101 19\n<< /Type /Annot >>\n(https://example.com/)\n";

  it("PRD-001.R65 codex: refuses /W beside /N, /First or /Type /ObjStm, and reads an object stream by /Type alone", () => {
    for (const keys of ["/Type /ObjStm /N 2 /First 13 /W [1 1 1]", "/N 2 /First 13 /W [1 1 1]", "/Type /XRef /First 13 /W [1 1 1]", "/Type /ObjStm /W [1 1 1]"]) {
      expect(check(body(LINK, stream(keys, MEMBERS))), keys).toBe(UNDECODABLE);
    }
    expect(check(body(LINK, stream("/Type /ObjStm", MEMBERS)))).toBe(UNDECODABLE);
    expect(check(body(LINK, stream("/Type /ObjStm /N 2 /First 13", MEMBERS)))).toBeUndefined();
  });
});

describe("PRD-001.R65 codex: names are read in strings too, and font programs from real descriptors (F34)", () => {
  it("PRD-001.R65 codex: a name inside an object's string, outside it, in an unclosed string or in stream data refuses", () => {
    expect(check(body("<< /Title (Paper /JS edition) /Subject (see /URI (javascript:x)) >>"))).toBe("pdf contains JavaScript");
    expect(check(pdf({ objectStream: ["<< /Title (Paper /Launch edition) >>"] }))).toBe("pdf contains a launch action");
    expect(check(body("<< /Title (Paper) /JS (x) >>"))).toBe("pdf contains JavaScript");
    expect(check(body("<< /Title (Paper /JS edition >>"))).toBe("pdf contains JavaScript");
    expect(check(body(Buffer.from("<< /Length 14 >>\nstream\nBT (/JS) Tj ET\nendstream", "latin1")))).toBe("pdf contains JavaScript");
    // A string running past the next member's offset hides nothing from it.
    const index = "100 0 101 8\n";
    const members = "<< /T (x << /S /JavaScript >> ) >>";
    const data = deflateSync(Buffer.from(index + members, "latin1"));
    const overlapping = Buffer.concat([Buffer.from(`<< /Type /ObjStm /N 2 /First ${String(index.length)} /Filter /FlateDecode /Length ${String(data.length)} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
    expect(check(body(overlapping))).toBe("pdf contains JavaScript");
  });

  it("PRD-001.R65 codex: only a /FontDescriptor's own reference, generation included, exempts a font program", () => {
    const font = deflateSync(Buffer.from("\x01\x00\x04\x02/AA/x", "latin1"));
    const program = Buffer.concat([Buffer.from(`<< /Filter /FlateDecode /Length ${String(font.length)} >>\nstream\n`, "latin1"), font, Buffer.from("\nendstream", "latin1")]);
    const AA = "pdf contains additional actions";
    expect(check(body("<< /Type /FontDescriptor /FontFile3 2 0 R >>", program))).toBeUndefined();
    expect(check(body("<< /Type /FontDescriptor /Font#46ile2 2 0 R >>", program))).toBeUndefined();
    expect(check(body("<< /Type /Font /FontDescriptor << /Type /FontDescriptor /FontFile 2 0 R >> >>", program))).toBeUndefined();
    expect(check(body("<< /Type /FontDescriptor % /FontFile2 2 0 R\n>>", program))).toBe(AA);
    expect(check(body("<< /Type /FontDescriptor /Note (/FontFile2 2 0 R) >>", program))).toBe(AA);
    expect(check(body("<< /Type /FontDescriptor /FontFile2 2 1 R >>", program))).toBe(AA);
    expect(check(body("<< /Type /Font /FontFile2 2 0 R >>", program))).toBe(AA);
  });
});

describe("PRD-001.R65 codex: a failed inflate is charged for what it produced (F32)", () => {
  /** Zlib data that inflates to `size` zero bytes, then fails its checksum. */
  const lateFailure = (size: number): Buffer => {
    const data = deflateSync(Buffer.alloc(size));
    data[data.length - 1] = (data.at(-1) ?? 0) ^ 0xff;
    return data;
  };
  const streamOf = (data: Buffer): Buffer => Buffer.concat([Buffer.from(`<< /Filter /FlateDecode /Length ${String(data.length)} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);

  it("PRD-001.R65 codex: a stream failing late passes alone, and many exhaust the budget at bounded cost", () => {
    const MiB = 1024 * 1024;
    expect(check(body(streamOf(lateFailure(MiB))))).toBeUndefined();
    const stream = streamOf(lateFailure(MiB));
    const many = (scale: 1 | 4): Buffer => body(...Array.from({ length: 50 * scale }, () => stream));
    // The budget caps the work, so four times the streams must cost about the same, not four times more.
    const inputs = { 1: many(1), 4: many(4) };
    const { large, ratio } = scaling("late failing streams", (scale) => {
      expect(checkUpload("pdf", inputs[scale], { inflateBytes: 8 * MiB })?.message).toBe("pdf expands past the check limit");
    });
    expect(ratio, "ratio of 4n to n").toBeLessThan(LINEAR_RATIO);
    expect(large, "CPU ms at 4n").toBeLessThan(CEILING_MS);
  });
});

describe("PRD-001.R65 codex: streams and objects are framed by whole keywords and resolved lengths (F30)", () => {
  const MALFORMED_STREAM = "pdf has a malformed stream";
  const raw = (text: string): Buffer => withXref(Buffer.from(`%PDF-1.7\n${text}`, "latin1"));

  it("PRD-001.R65 codex: endstream and endobj count only as whole keywords, the last object included", () => {
    expect(check(raw("1 0 obj\n<< /Length 4 >>\nstream\nabcd\nendstreaming\nendobj\n"))).not.toBeUndefined();
    expect(check(raw("1 0 obj\n<< >>\nstream\nabcd\nendstreaming\nendobj\n"))).not.toBeUndefined();
    expect(check(raw("1 0 obj\n<< /A 1 >>\nendobjx\n"))).toBe(MALFORMED_STREAM);
    expect(check(raw("1 0 obj\n<< /A 1 >>\nendobj\n2 0 obj\n<< /B 2 >>\n(x)"))).toBe(MALFORMED_STREAM);
    expect(check(raw("1 0 obj\n<< /Length 4 >>\nstream\nabcd\nendstream\nendobj\n"))).toBeUndefined();
    // A writer may end the last object at the cross-reference section instead of endobj.
    expect(check(raw("1 0 obj\n<< /A 1 >>\nendobj\n2 0 obj\n<< /B 2 >>\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\n"))).toBeUndefined();
  });

  it("PRD-001.R65 codex: an indirect /Length is resolved and must place the endstream the check framed", () => {
    const objects = (data: string, length: string, ...more: string[]): Buffer =>
      raw([`1 0 obj\n<< /Length ${length} >>\nstream\n${data}\nendstream\nendobj\n`, ...more.map((m, i) => `${String(i + 2)} 0 obj\n${m}\nendobj\n`)].join(""));
    const payload = "AAAA\nendstream\nBBBB";
    expect(check(objects(payload, "2 0 R", String(payload.length)))).toBe(MALFORMED_STREAM);
    expect(check(objects("AAAA", "2 0 R", "4"))).toBeUndefined();
    expect(check(objects("AAAA", "2 0 R", "3"))).toBe(MALFORMED_STREAM);
    expect(check(objects("AAAA", "2 0 R", "(4)"))).toBe(MALFORMED_STREAM);
    expect(check(objects("AAAA", "9 0 R"))).toBeUndefined();
    expect(check(Buffer.concat([objects("AAAA", "2 0 R", "4"), Buffer.from("2 0 obj\n5\nendobj\n", "latin1")]))).toBe(MALFORMED_STREAM);
  });
});

describe("PRD-001.R65 codex: no string is skipped, framed or not (sec-review 1-3)", () => {
  const raw = (text: string): Buffer => withXref(Buffer.from(`%PDF-1.7\n${text}`, "latin1"));
  const JAVASCRIPT = "pdf contains JavaScript";

  it("PRD-001.R65 codex: a string of an unframed or a framed object hides nothing, /Encrypt included", () => {
    expect(check(raw("1 0 obj\n<< /T (x /JavaScript y) >>\n"))).toBe(JAVASCRIPT);
    expect(check(raw("1 0 obj\n<< /T (x /JavaScript y) >>\n(z)"))).toBe(JAVASCRIPT);
    expect(check(raw("1 0 obj\n<< /T (x /Encrypt y) >>\nendobj\n"))).toBe("pdf is encrypted, so it cannot be checked");
    expect(check(raw("1 0 obj\n<< /T (x /JavaScript y) >>\nendobj\n"))).toBe(JAVASCRIPT);
  });

  it("PRD-001.R65 codex: a string swallowing a trailer, xref or endobj hides nothing", () => {
    expect(check(raw("1 0 obj\n<< /T (x\ntrailer\n<< /Root 1 0 R /OpenAction << /S /JavaScript >> >>\n) >>\nendobj\n"))).toBe(JAVASCRIPT);
    expect(check(raw("1 0 obj\n<< /T (x endobj 2 0 obj << /S /JavaScript >> ) >>\nendobj\n"))).not.toBeUndefined();
  });

  it("PRD-001.R65 codex: a header inside a comment or stream data starts no skipped string", () => {
    expect(check(raw("1 0 obj\n<< >>\nendobj\n%2 0 obj (\n/JavaScript\n%)\nendobj\n"))).toBe(JAVASCRIPT);
    expect(check(raw("1 0 obj\n<< /Length 12 >>\nstream\n2 0 obj (\n/JavaScript\n)\nendstream\nendobj\n"))).toBe(JAVASCRIPT);
  });
});

/** A PDF written object by object, recording each object's offset for its cross-reference entries. */
class PdfWriter {
  private readonly parts: Buffer[] = [];
  size = 0;
  readonly offsets = new Map<number, number>();

  constructor(version = "1.7") {
    this.push(`%PDF-${version}\n%\xe2\xe3\xcf\xd3\n`);
  }

  push(bytes: Buffer | string): void {
    const buffer = typeof bytes === "string" ? Buffer.from(bytes, "latin1") : bytes;
    this.parts.push(buffer);
    this.size += buffer.length;
  }

  /** Object `n`: `value`, then `data` as its stream when given. */
  object(n: number, value: string, data?: Buffer): void {
    this.offsets.set(n, this.size);
    if (data === undefined) {
      this.push(`${String(n)} 0 obj\n${value}\nendobj\n`);
      return;
    }
    this.push(`${String(n)} 0 obj\n${value.replace(/>>$/u, `/Length ${String(data.length)} >>`)}\nstream\n`);
    this.push(data);
    this.push("\nendstream\nendobj\n");
  }

  /** A classic table of one subsection per `[start, count]`, its trailer and `startxref`; returns the table's offset. */
  table(subsections: readonly (readonly [number, number])[], trailer: string, entry = (n: number): string => this.entry(n)): number {
    const at = this.size;
    const rows = subsections.map(([start, count]) => `${String(start)} ${String(count)}\n${Array.from({ length: count }, (_, k) => entry(start + k)).join("")}`);
    this.push(`xref\n${rows.join("")}trailer\n${trailer}\nstartxref\n${String(at)}\n%%EOF\n`);
    return at;
  }

  /** The classic table entry of object `n`: in use at its offset, or free. */
  entry(n: number): string {
    const offset = this.offsets.get(n);
    return offset === undefined ? "0000000000 65535 f \n" : `${String(offset).padStart(10, "0")} 00000 n \n`;
  }

  bytes(): Buffer {
    return Buffer.concat(this.parts);
  }
}

describe("PRD-001.R65 codex: reader-shaped PDFs pass and each cross-reference defect refuses (F29, F36)", () => {
  const NO_XREF = "pdf has no cross-reference section the check can read";
  const MALFORMED_STREAM = "pdf has a malformed stream";
  const LINK = "<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /A << /S /URI /URI 5 0 R >> >>";

  /** Catalog, pages, a page with a link annotation whose URI is indirect, the URI; a classic table. */
  const classic = (entry?: (writer: PdfWriter, n: number) => string): { writer: PdfWriter; xref: number } => {
    const writer = new PdfWriter();
    writer.object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    writer.object(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    writer.object(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots [4 0 R] >>");
    writer.object(4, LINK);
    writer.object(5, "(https://example.com/)");
    const xref = writer.table([[0, 6]], "<< /Size 6 /Root 1 0 R >>", entry === undefined ? undefined : (n) => entry(writer, n));
    return { writer, xref };
  };

  /** `classic`, then an update that redefines the URI as `uri`, its table naming the first by /Prev. */
  const updated = (uri: string, prev?: number): Buffer => {
    const { writer, xref } = classic();
    writer.object(5, uri);
    writer.table([[0, 1], [5, 1]], `<< /Size 6 /Root 1 0 R /Prev ${String(prev ?? xref)} >>`);
    return writer.bytes();
  };

  /** A row of a cross-reference stream with /W [1 2 1]. */
  const row = (type: number, field: number, last: number): Buffer => Buffer.from([type, field >> 8, field & 0xff, last]);

  /**
   * Catalog in the body; pages and page as members of object stream 2;
   * object 5 a cross-reference stream under a PNG Up predictor, unless
   * `plain`. `rows` may rewrite the rows before they are encoded.
   */
  const compressed = (rows: (rows: Buffer[]) => Buffer[] = (r) => r, plain = false, widths = "[1 2 1]"): Buffer => {
    const writer = new PdfWriter("1.5");
    writer.object(1, "<< /Type /Catalog /Pages 3 0 R >>");
    const members = "<< /Type /Pages /Kids [4 0 R] /Count 1 >>\n<< /Type /Page /Parent 3 0 R /MediaBox [0 0 100 100] >>\n";
    const index = `3 0 4 ${String(members.indexOf("\n") + 1)}\n`;
    writer.object(2, `<< /Type /ObjStm /N 2 /First ${String(index.length)} /Filter /FlateDecode >>`, deflateSync(Buffer.from(index + members, "latin1")));
    const at = writer.size;
    const raw = rows([row(0, 0, 255), row(1, writer.offsets.get(1) ?? 0, 0), row(1, writer.offsets.get(2) ?? 0, 0), row(2, 2, 0), row(2, 2, 1), row(1, at, 0)]);
    let data = Buffer.concat(raw);
    let parms = "";
    if (!plain) {
      // PNG Up: each row is tagged 2 and stored as its difference from the row above.
      data = Buffer.concat(raw.map((r, k) => Buffer.from([2, ...r.map((byte, i) => (byte - (raw[k - 1]?.[i] ?? 0) + 256) & 0xff)])));
      parms = " /DecodeParms << /Predictor 12 /Columns 4 >>";
    }
    writer.object(5, `<< /Type /XRef /Size 6 /W ${widths} /Root 1 0 R /Filter /FlateDecode${parms} >>`, deflateSync(data));
    writer.push(`startxref\n${String(at)}\n%%EOF\n`);
    return writer.bytes();
  };

  it("PRD-001.R65 codex: a classic table, a PNG-predicted cross-reference stream with compressed members, and an incremental update pass", () => {
    expect(check(classic().writer.bytes())).toBeUndefined();
    expect(check(compressed())).toBeUndefined();
    expect(check(compressed(undefined, true))).toBeUndefined();
    expect(check(updated("(https://example.com/new)"))).toBeUndefined();
    // The sweep reads every revision, so a link the update replaces or adds is checked either way.
    expect(check(updated("(javascript:app.alert(1))"))).toBe("pdf contains a javascript: link");
  });

  it("PRD-001.R65 codex: refuses a file with no startxref, or one leading to no section when objects are defined twice", () => {
    expect(check(Buffer.from("%PDF-2.0\n", "latin1"))).toBe(NO_XREF);
    const bytes = classic().writer.bytes();
    const cut = bytes.subarray(0, bytes.lastIndexOf("startxref"));
    expect(check(cut)).toBe(NO_XREF);
    const twice = updated("(https://example.com/new)");
    const misplaced = Buffer.from(twice.toString("latin1").replace(/startxref\n(\d+)\n%%EOF\n$/u, (_, at: string) => `startxref\n${String(Number(at) - 3)}\n%%EOF\n`), "latin1");
    expect(check(misplaced)).toBe(NO_XREF);
    // A reader rebuilds the table of a file defining each object once, finding what the sweep saw.
    const once = Buffer.from(bytes.toString("latin1").replace(/startxref\n(\d+)\n/u, (_, at: string) => `startxref\n${String(Number(at) - 3)}\n`), "latin1");
    expect(check(once)).toBeUndefined();
  });

  /** `bytes` with the number after its last `startxref` preceded by `gap`. */
  const gapped = (bytes: Buffer, gap: string): Buffer => Buffer.from(bytes.toString("latin1").replace(/startxref\n(\d+)\n%%EOF\n$/u, (_, at: string) => `startxref${gap}${at}\n%%EOF\n`), "latin1");

  it("PRD-001.R65 codex: a comment between startxref and its offset refuses unless the body is rebuildable (TASK-018 AC-1)", () => {
    // PDF.js reads no offset past the comment and rebuilds the table; the chain the offset leads to is never what it reads.
    expect(check(gapped(updated("(https://example.com/new)"), " %c\n"))).toBe(NO_XREF);
    expect(check(gapped(compressed(), " %c\n"))).toBe(NO_XREF);
    expect(check(gapped(classic().writer.bytes(), " %c\n"))).toBeUndefined();
    expect(check(gapped(classic().writer.bytes(), "\n%c\r"))).toBeUndefined();
  });

  it("PRD-001.R65 codex: a plain startxref offset is judged as before (TASK-018 AC-2)", () => {
    expect(check(updated("(https://example.com/new)"))).toBeUndefined();
    expect(check(compressed())).toBeUndefined();
    expect(check(classic().writer.bytes())).toBeUndefined();
  });

  it("PRD-001.R65 review: a signed startxref offset reads as PDF.js's parseInt reads it (TASK-030 AC-1)", () => {
    // PDF.js collects bytes 0x20 to 0x39 after startxref, '+' and '-' among them, and parseInt reads "+N" as N (src/core/document.js, startXRef).
    const signed = (sign: string, delta = 0): Buffer =>
      Buffer.from(updated("(https://example.com/new)").toString("latin1").replace(/(startxref\n)(\d+)(\n%%EOF\n)$/u, (_, head: string, at: string, end: string) => `${head}${sign}${String(Number(at) + delta)}${end}`), "latin1");
    expect(check(signed("+"))).toBeUndefined();
    // The signed offset is the one judged: off by one, or negative, it leads to no table, and this body is not rebuildable.
    expect(check(signed("+", 1))).toBe(NO_XREF);
    expect(check(signed("-"))).toBe(NO_XREF);
  });

  it("PRD-001.R65 codex: the space forms PDF.js reads past startxref still pass, and the offset it parses is the one judged (TASK-018 AC-3)", () => {
    for (const gap of ["\r\n", " ", "\t\n ", "\n\n\n", "   \r"]) {
      expect(check(gapped(updated("(https://example.com/new)"), gap))).toBeUndefined();
      expect(check(gapped(compressed(), gap))).toBeUndefined();
    }
    // parseInt stops at the first byte past 0x39, and at the first non-digit.
    const tail = (suffix: string): Buffer => Buffer.from(updated("(https://example.com/new)").toString("latin1").replace(/(startxref\n\d+)\n%%EOF\n$/u, `$1${suffix}\n%%EOF\n`), "latin1");
    expect(check(tail(" 7"))).toBeUndefined();
    expect(check(tail("x"))).toBeUndefined();
    // A negative offset (a leading minus) is no offset: refused unless rebuildable.
    expect(check(gapped(updated("(https://example.com/new)"), "\n-"))).toBe(NO_XREF);
    expect(check(gapped(classic().writer.bytes(), "\n-"))).toBeUndefined();
  });

  it("PRD-001.R65 codex: refuses a classic entry at the wrong offset or generation, a malformed entry, and a /Prev to nothing", () => {
    expect(check(classic((writer, n) => (n === 4 ? `${String((writer.offsets.get(4) ?? 0) + 1).padStart(10, "0")} 00000 n \n` : writer.entry(n))).writer.bytes())).toBe(NO_XREF);
    expect(check(classic((writer, n) => (n === 4 ? `${String(writer.offsets.get(4) ?? 0).padStart(10, "0")} 00001 n \n` : writer.entry(n))).writer.bytes())).toBe(NO_XREF);
    expect(check(classic((writer, n) => (n === 4 ? `${String(writer.offsets.get(4) ?? 0).padStart(10, "0")} 00000 x \n` : writer.entry(n))).writer.bytes())).toBe(NO_XREF);
    expect(check(updated("(https://example.com/new)", 3))).toBe(NO_XREF);
  });

  it("PRD-001.R65 codex: refuses a cross-reference stream whose rows do not fill its data, name an unknown type, or name a missing member or offset", () => {
    expect(check(compressed((rows) => rows, true, "[1 4 2]"))).toBe(MALFORMED_STREAM);
    expect(check(compressed((rows) => [...rows.slice(0, 5), row(3, 0, 0)]))).toBe(MALFORMED_STREAM);
    expect(check(compressed((rows) => [...rows.slice(0, 4), row(2, 2, 5), ...rows.slice(5)]))).toBe(NO_XREF);
    expect(check(compressed((rows) => [rows[0] ?? row(0, 0, 0), row(1, 3, 0), ...rows.slice(2)]))).toBe(NO_XREF);
  });
});

describe("PRD-001.R65 review: an object a cross-reference entry loads from inside a skipped string refuses (H1)", () => {
  const JAVASCRIPT = "pdf contains JavaScript";
  const HIDDEN = ["5 000000 obj", "00000000005 0 obj"];

  /** Catalog opening object 5; object 4's /Title string holds `header` and an action; returns the writer and the hidden header's offset. */
  const hiding = (header: string): { writer: PdfWriter; hidden: number } => {
    const writer = new PdfWriter();
    writer.object(1, "<< /Type /Catalog /Pages 2 0 R /OpenAction 5 0 R >>");
    writer.object(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    writer.object(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>");
    const value = `<< /Title (pad\n${header}<< /S /JavaScript /JS (app.alert\\(1\\)) >>\n) >>`;
    const at = writer.size;
    writer.object(4, value);
    return { writer, hidden: at + "4 0 obj\n".length + value.indexOf(header) };
  };

  it("PRD-001.R65 review: a classic entry pointing inside another object's string refuses, for either header form", () => {
    for (const header of HIDDEN) {
      const { writer, hidden } = hiding(header);
      writer.table([[0, 6]], "<< /Size 6 /Root 1 0 R >>", (n) => (n === 5 ? `${String(hidden).padStart(10, "0")} 00000 n \n` : writer.entry(n)));
      expect(check(writer.bytes()), header).toBe(JAVASCRIPT);
    }
  });

  it("PRD-001.R65 review: a cross-reference stream row pointing inside another object's string refuses, for either header form", () => {
    for (const header of HIDDEN) {
      const { writer, hidden } = hiding(header);
      const at = writer.size;
      const rows = [Buffer.from([0, 0, 0, 255])];
      for (let n = 1; n <= 6; n += 1) {
        const offset = n === 5 ? hidden : n === 6 ? at : (writer.offsets.get(n) ?? 0);
        rows.push(Buffer.from([1, offset >> 8, offset & 0xff, 0]));
      }
      writer.object(6, "<< /Type /XRef /Size 7 /W [1 2 1] /Root 1 0 R /Filter /FlateDecode >>", deflateSync(Buffer.concat(rows)));
      writer.push(`startxref\n${String(at)}\n%%EOF\n`);
      expect(check(writer.bytes()), header).toBe(JAVASCRIPT);
    }
  });

  it("PRD-001.R65 review: a file a reader rebuilds refuses when a skipped string holds an object header", () => {
    for (const header of HIDDEN) {
      const { writer } = hiding(header);
      writer.table([[0, 5]], "<< /Size 5 /Root 1 0 R >>");
      const broken = Buffer.from(writer.bytes().toString("latin1").replace(/startxref\n(\d+)\n/u, (_, at: string) => `startxref\n${String(Number(at) - 3)}\n`), "latin1");
      expect(check(broken), header).not.toBeUndefined();
    }
  });

  it("PRD-001.R65 sec-review obj header: a string holding an object header is scanned even when every entry resolves elsewhere", () => {
    for (const header of [...HIDDEN, "5 0 obj"]) {
      const { writer } = hiding(header);
      writer.object(5, "(benign)");
      writer.table([[0, 6]], "<< /Size 6 /Root 1 0 R >>");
      expect(check(writer.bytes()), header).not.toBeUndefined();
    }
    // Every string is scanned, so a title naming /JS refuses too.
    const titled = new PdfWriter();
    titled.object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    titled.object(2, "<< /Type /Pages /Kids [] /Count 0 /Title (Paper /JS objects) >>");
    titled.table([[0, 3]], "<< /Size 3 /Root 1 0 R >>");
    expect(check(titled.bytes())).toBe(JAVASCRIPT);
  });

  it("PRD-001.R65 review: the same files with object 5 a plain string refuse, as object 4's string names JavaScript", () => {
    const { writer } = hiding("");
    writer.object(5, "(benign)");
    writer.table([[0, 6]], "<< /Size 6 /Root 1 0 R >>");
    expect(check(writer.bytes())).toBe(JAVASCRIPT);
  });
});

describe("PRD-001.R65 review: every byte is scanned for active names, strings and comments included (N1)", () => {
  const JAVASCRIPT = "pdf contains JavaScript";

  /** The review's probe: object 4 holds a comment `%a5 0 obj` opening a hex string a lenient reader runs into object 4's /T string; the table loads object 5 there. */
  const desync = (between: boolean): Buffer => {
    const writer = new PdfWriter();
    writer.object(1, "<< /Type /Catalog /Pages 2 0 R /OpenAction 5 0 R >>");
    writer.object(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    writer.object(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>");
    const hidden = "%a5 0 obj << /Type /Action /Z <\n";
    const tail = "/T (pad > /S /JavaScript /JS (app.alert\\(1\\)) >> 1 1 1 ) >>";
    if (between) writer.push(hidden);
    const at = writer.size;
    writer.object(4, between ? `<< ${tail}` : `<< /X 1 ${hidden}${tail}`);
    const text = writer.bytes().toString("latin1");
    const header = text.indexOf("5 0 obj", between ? 0 : at);
    writer.table([[0, 6]], "<< /Size 6 /Root 1 0 R >>", (n) => (n === 5 ? `${String(header).padStart(10, "0")} 00000 n \n` : writer.entry(n)));
    return writer.bytes();
  };

  it("PRD-001.R65 review: a header in a comment opening a hex string that runs into another string refuses, inside an object or between objects", () => {
    expect(check(desync(false))).toBe(JAVASCRIPT);
    expect(check(desync(true))).toBe(JAVASCRIPT);
  });

  it("PRD-001.R65 review: a name inside a string or a comment refuses, in the file body and in an object stream", () => {
    expect(check(body("<< /Title (Paper /JS edition) >>"))).toBe(JAVASCRIPT);
    expect(check(body("<< /Title <2F4A53> /Subject (see /Launch) >>"))).toBe("pdf contains a launch action");
    expect(check(body("<< /A 1 % note /AA\n>>"))).toBe("pdf contains additional actions");
    expect(check(pdf({ objectStream: ["<< /Title (Paper /Java#53cript edition) >>"] }))).toBe(JAVASCRIPT);
  });
});

describe("PRD-001.R65 codex final recheck: cross-reference stream rows are charged as read (C1)", () => {
  const MB = 1024 * 1024;
  /** Row data filling the inflate budget but a little. */
  const ROW_BYTES = LIMITS.inflateBytes - 1024;

  /** A file whose only cross-reference stream has `/W widths` and the given rows. */
  const xrefOnly = (widths: string, rowCount: number, rows: Buffer): Buffer => {
    const writer = new PdfWriter("1.5");
    writer.object(1, "<< /Type /Catalog >>");
    const at = writer.size;
    writer.object(2, `<< /Type /XRef /Size ${String(rowCount)} /W ${widths} /Root 1 0 R /Filter /FlateDecode >>`, deflateSync(rows));
    writer.push(`startxref\n${String(at)}\n%%EOF\n`);
    return writer.bytes();
  };

  it("PRD-001.R65 codex final recheck: millions of one-byte rows or of rows naming distinct object streams refuse as too complex, under the ceiling and 256 MB, scaling linearly", async ({ annotate }) => {
    const named = (size: number): Buffer => {
      const rows = Buffer.alloc(size - (size % 4));
      for (let at = 0, n = 1; at < rows.length; at += 4, n += 1) rows.writeUInt32BE(0x02000000 + n, at);
      return rows;
    };
    const shapes: Record<string, (size: number) => Buffer> = {
      "one-byte rows, each an in-use entry at offset 0": (size) => xrefOnly("[0 1 0]", size, Buffer.alloc(size)),
      "four-byte rows, each naming another object stream": (size) => {
        const rows = named(size);
        return xrefOnly("[1 3 0]", rows.length / 4, rows);
      },
    };
    const notes: string[] = [];
    for (const [name, make] of Object.entries(shapes)) {
      const bytes = make(ROW_BYTES);
      const rss = process.memoryUsage().rss;
      const peak = process.resourceUsage().maxRSS * 1024;
      expect(check(bytes), name).toBe("pdf is too complex to check");
      const grown = Math.max(process.memoryUsage().rss - rss, process.resourceUsage().maxRSS * 1024 - peak);
      expect(grown, `${name}: memory growth`).toBeLessThan(256 * MB);
      const inputs = { 1: make(ROW_BYTES / 4), 4: bytes };
      const { large, ratio, note } = scaling(name, (scale) => checkUpload("pdf", inputs[scale], LIMITS));
      notes.push(note);
      expect(ratio, `${name}: ratio of 4n to n`).toBeLessThan(LINEAR_RATIO);
      expect(large, `${name}: CPU ms`).toBeLessThan(CEILING_MS);
    }
    await annotate(notes.join("; "));
  }, 120_000);
});

describe("PRD-001.R65 codex final recheck: the URI sweep stops when the work is spent and walks each comment once (D1)", () => {
  /** `/URI` names inside one long comment line, each value lookup once walking the rest of it; then inside dictionary values and unclosed strings. */
  const SHAPES: Readonly<Record<string, string>> = {
    "uris in a comment": "/URI %",
    "uris before comments in dictionaries": "/URI <<%",
    "uris before hex strings in a comment": "/URI <%",
    "uris before comments in arrays": "/URI [%",
  };

  it("PRD-001.R65 codex final recheck: each shape scales linearly from 64 to 256 KiB", async ({ annotate }) => {
    const notes: string[] = [];
    for (const [name, unit] of Object.entries(SHAPES)) expectLinear(name, (scale) => repeated(unit, 64 * 1024 * scale), notes);
    await annotate(notes.join("; "));
  });

  it("PRD-001.R65 codex final recheck: each shape at the upload limit refuses under the ceiling, scaling linearly", async ({ annotate }) => {
    const notes: string[] = [];
    for (const [name, unit] of Object.entries(SHAPES)) {
      const inputs = { 1: repeated(unit, DEFAULT_BOUNDS.uploadBytes / 4), 4: repeated(unit, DEFAULT_BOUNDS.uploadBytes) };
      expect(check(inputs[4]), name).toBeDefined();
      const { large, ratio, note } = scaling(name, (scale) => checkUpload("pdf", inputs[scale], LIMITS));
      notes.push(note);
      expect(ratio, `${name}: ratio of 4n to n`).toBeLessThan(LINEAR_RATIO);
      expect(large, `${name}: CPU ms`).toBeLessThan(CEILING_MS);
    }
    await annotate(notes.join("; "));
  }, 120_000);

  it("PRD-001.R65 codex final recheck: a /URI value after a comment is still read", () => {
    expect(check(body("<< /S /URI /URI %c\n(javascript:x) >>"))).toBe("pdf contains a javascript: link");
    expect(check(body("<< /S /URI /URI %c\n(https://example.com/) >>"))).toBeUndefined();
    expect(check(body("<< /Type /Action /S /URI %c\n>>"))).toBeUndefined();
  });
});

describe("PRD-001.R65 codex final recheck: a compressed entry is bound to its member, and a length that frames decoded data resolves (D4)", () => {
  const JS_LINK = "pdf contains a javascript: link";
  const NO_XREF = "pdf has no cross-reference section the check can read";
  const MALFORMED_STREAM = "pdf has a malformed stream";
  const row = (type: number, field: number, last: number): Buffer => Buffer.from([type, field >> 8, field & 0xff, last]);

  /**
   * A page whose link's `/URI` is object 5, held in object stream 2 with
   * object 9 (`javascript:`) at index 0 and object 5 (https) at index 1;
   * the cross-reference stream names object 5 at `index`.
   */
  const linked = (index: number): Buffer => {
    const writer = new PdfWriter("1.5");
    writer.object(1, "<< /Type /Catalog /Pages 3 0 R >>");
    const members = "(javascript:app.alert(1))\n(https://example.com/)\n";
    const pairs = `9 0 5 ${String(members.indexOf("\n") + 1)}\n`;
    writer.object(2, `<< /Type /ObjStm /N 2 /First ${String(pairs.length)} /Filter /FlateDecode >>`, deflateSync(Buffer.from(pairs + members, "latin1")));
    writer.object(3, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>");
    writer.object(4, "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 100 100] /Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /A << /S /URI /URI 5 0 R >> >>] >>");
    const at = writer.size;
    const offset = (n: number): number => writer.offsets.get(n) ?? 0;
    const rows = [row(0, 0, 255), row(1, offset(1), 0), row(1, offset(2), 0), row(1, offset(3), 0), row(1, offset(4), 0), row(2, 2, index), row(1, at, 0)];
    writer.object(6, "<< /Type /XRef /Size 7 /W [1 2 1] /Root 1 0 R /Filter /FlateDecode >>", deflateSync(Buffer.concat(rows)));
    writer.push(`startxref\n${String(at)}\n%%EOF\n`);
    return writer.bytes();
  };

  it("PRD-001.R65 codex final recheck: an entry naming the index of another object's member refuses; the right index passes", () => {
    expect(check(linked(1))).toBeUndefined();
    expect(check(linked(0))).toBe(NO_XREF);
  });

  it("PRD-001.R65 codex final recheck: a link naming the javascript: member by its own number refuses", () => {
    const bytes = linked(1).toString("latin1").replace("/URI 5 0 R", "/URI 9 0 R");
    expect(check(Buffer.from(bytes, "latin1"))).toBe(JS_LINK);
  });

  it("PRD-001.R65 codex final recheck: a decoded stream whose /Length is unresolved or given twice refuses; a stream nothing decodes keeps the search", () => {
    const packed = deflateSync(Buffer.from(`10 0\n<< /A 1 >>\n${" ".repeat(64)}`, "latin1"));
    const file = (dict: string, data: Buffer, ...more: string[]): Buffer =>
      withXref(
        Buffer.concat([
          Buffer.from(`%PDF-1.7\n1 0 obj\n<< ${dict} >>\nstream\n`, "latin1"),
          data,
          Buffer.from("\nendstream\nendobj\n", "latin1"),
          ...more.map((value, i) => Buffer.from(`${String(i + 2)} 0 obj\n${value}\nendobj\n`, "latin1")),
        ]),
      );
    const objStm = "/Type /ObjStm /N 1 /First 5 /Filter /FlateDecode";
    expect(check(file(`${objStm} /Length ${String(packed.length)}`, packed))).toBeUndefined();
    expect(check(file(`${objStm} /Length 2 0 R`, packed, String(packed.length)))).toBeUndefined();
    expect(check(file(`${objStm} /Length 9 0 R`, packed))).toBe(MALFORMED_STREAM);
    expect(check(file(`${objStm} /Length 1 /Length ${String(packed.length)}`, packed))).toBe(MALFORMED_STREAM);
    // A zlib-led stream the loose scan inflates is framed the same way.
    expect(check(file("/Length 9 0 R", packed))).toBe(MALFORMED_STREAM);
    const plain = Buffer.from("BT ET", "latin1");
    expect(check(file("/Length 9 0 R", plain))).toBeUndefined();
    expect(check(file("/Length 1 /Length 5", plain))).toBeUndefined();
  });
});

describe("PRD-001.R65 codex final recheck: a compressed entry resolves in constant time however many object streams share its number (E1)", () => {
  const NO_XREF = "pdf has no cross-reference section the check can read";

  /**
   * `copies` unfiltered object streams, numbered `number(k)` (2 by
   * default), each holding object 3 at `index(k)` of two members, and a
   * cross-reference stream of `rows` rows each naming object 3 at index 0
   * of object stream 2.
   */
  const shared = (copies: number, rows: number, { index = () => 0, number = () => 2 }: { index?: (k: number) => number; number?: (k: number) => number } = {}): Buffer => {
    const writer = new PdfWriter("1.5");
    writer.object(1, "<< /Type /Catalog >>");
    for (let k = 0; k < copies; k += 1) {
      const pairs = index(k) === 0 ? "3 0 7 4 " : "7 0 3 4 ";
      writer.object(number(k), `<< /Type /ObjStm /N 2 /First ${String(pairs.length)} >>`, Buffer.from(`${pairs}1 0 2 0 `, "latin1"));
    }
    const at = writer.size;
    const row = Buffer.from([2, 2, 0]);
    writer.object(4, `<< /Type /XRef /Size 8 /W [1 1 1] /Index [${"3 1 ".repeat(rows)}] /Root 1 0 R /Filter /FlateDecode >>`, deflateSync(Buffer.concat(Array.from({ length: rows }, () => row))));
    writer.push(`startxref\n${String(at)}\n%%EOF\n`);
    return writer.bytes();
  };
  const COPIES = 3072;
  const ROWS = 49_152;

  it("PRD-001.R65 codex final recheck: rows times same-number object streams scale linearly, up to the upload limit", async ({ annotate }) => {
    const notes: string[] = [];
    const make = (scale: number): Buffer => shared(COPIES * scale, ROWS * scale);
    expect(make(4).length).toBeLessThan(DEFAULT_BOUNDS.uploadBytes);
    expect(check(make(1))).toBeUndefined();
    expectLinear("rows naming shared object streams", make, notes);
    await annotate(notes.join("; "));
  }, 120_000);

  it("PRD-001.R65 codex final recheck: at the upload limit, object streams sharing the number cost no more than 3 times streams of distinct numbers", async ({ annotate }) => {
    const same = shared(4 * COPIES, 4 * ROWS);
    // Distinct numbers above 10 keep each header's digits, so both files are the same size.
    const distinct = shared(4 * COPIES, 4 * ROWS, { number: (k) => (k === 0 ? 2 : 10 + (k % 90)) });
    expect(check(same)).toBeUndefined();
    expect(check(distinct)).toBeUndefined();
    const sameMs = cpuTime(() => check(same));
    const distinctMs = cpuTime(() => check(distinct));
    await annotate(`shared ${sameMs.toFixed(0)} ms, distinct ${distinctMs.toFixed(0)} ms`);
    expect(Math.max(sameMs, 5) / Math.max(distinctMs, 5)).toBeLessThan(3);
  }, 120_000);

  it("PRD-001.R65 codex final recheck: an entry still refuses when one object stream of its number holds another object at its index", () => {
    expect(check(shared(3, 2))).toBeUndefined();
    expect(check(shared(3, 2, { index: (k) => (k === 1 ? 1 : 0) }))).toBe(NO_XREF);
  });
});

describe("PRD-001.R65 codex recheck: a linearized file's first-page cross-reference chain is checked too (TASK-007 AC-3)", () => {
  const NO_XREF = "pdf has no cross-reference section the check can read";
  const LINK = "<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /A << /S /URI /URI 5 0 R >> >>";

  /**
   * A linearized file: the linearization dictionary (object 10, on the
   * header line when `inline`, padded by `pad` bytes), the first-page
   * table naming object 5 at object `firstPage`'s offset with /Prev to the
   * main table, the objects, and the main table, all of whose entries are
   * right. The last `startxref` names the main table, or the first-page
   * table when `lastToFirst`, as writers place it.
   */
  const linearized = ({ firstPage = 5, inline = false, lastToFirst = false, pad = 0, header = "10 0 obj", key = "Linearized" } = {}): Buffer => {
    const build = (known: ReadonlyMap<string, number>): { bytes: Buffer; found: Map<string, number> } => {
      const at = (name: string): string => String(known.get(name) ?? 0).padStart(10, "0");
      const lin = `<< /${key} 1 /L ${at("L")} /O 3 /E 0 /N 1 /T 0 /H [1 1] /Pad (${"x".repeat(pad)}) >>`;
      const writer = new PdfWriter(inline ? `1.7 ${header} ${lin} endobj` : "1.7");
      if (!inline) writer.push(`${header}\n${lin}\nendobj\n`);
      const first = writer.table([[5, 1]], `<< /Size 11 /Prev ${at("main")} >>`, () => `${at(`o${String(firstPage)}`)} 00000 n \n`);
      writer.object(1, "<< /Type /Catalog /Pages 2 0 R >>");
      writer.object(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
      writer.object(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots [4 0 R] >>");
      writer.object(4, LINK);
      writer.object(5, "(https://example.com/)");
      writer.object(9, "(https://example.com/other)");
      const main = writer.table([[0, 11]], "<< /Size 11 /Root 1 0 R >>");
      if (lastToFirst) writer.push(`startxref\n${String(first)}\n%%EOF\n`);
      return { bytes: writer.bytes(), found: new Map([["L", writer.size], ["main", main], ["o5", writer.offsets.get(5) ?? 0], ["o9", writer.offsets.get(9) ?? 0]]) };
    };
    return build(build(new Map()).found).bytes;
  };

  it("PRD-001.R65 codex recheck: a linearized file passes whichever table its last startxref names", () => {
    expect(check(linearized())).toBeUndefined();
    expect(check(linearized({ lastToFirst: true }))).toBeUndefined();
    expect(check(linearized({ inline: true }))).toBeUndefined();
  });

  it("PRD-001.R65 codex recheck: refuses a first-page entry the last startxref's chain never reaches that names the wrong object", () => {
    expect(check(linearized({ firstPage: 9 }))).toBe(NO_XREF);
    // PDF.js reads the object after the header version, here on the header line itself.
    expect(check(linearized({ firstPage: 9, inline: true }))).toBe(NO_XREF);
    expect(check(linearized({ firstPage: 9, lastToFirst: true }))).toBe(NO_XREF);
  });

  it("PRD-001.R65 security review: a linearization dictionary is found whatever form its header or key takes (TASK-007 AC-3)", () => {
    // PDF.js reads the header's numbers with its general number parser, and decodes name escapes.
    for (const header of ["+10 0 obj", "10 0.0 obj", "10.0 +0 obj"]) {
      expect(check(linearized({ firstPage: 9, header })), header).toBe(NO_XREF);
      expect(check(linearized({ firstPage: 9, header, inline: true })), header).toBe(NO_XREF);
      expect(check(linearized({ header })), header).toBeUndefined();
    }
    expect(check(linearized({ firstPage: 9, key: "Lineariz#65d" }))).toBe(NO_XREF);
    expect(check(linearized({ key: "Lineariz#65d" }))).toBeUndefined();
  });

  it("PRD-001.R65 codex recheck: refuses a linearized file with no endobj in its first 1024 bytes, where PDF.js reads from the start", () => {
    expect(check(linearized({ pad: 1100 }))).toBe(NO_XREF);
  });
});
