import { crc32, deflateRawSync, deflateSync } from "node:zlib";

/** One entry of a test ZIP. */
export interface TestEntry {
  readonly name: string;
  readonly data: string | Uint8Array;
  /** 0 stored, 8 deflated (default). */
  readonly method?: 0 | 8;
  readonly flags?: number;
}

/** A ZIP file of the given entries, laid out as a standard writer would. */
export function zip(entries: readonly TestEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : Buffer.from(entry.data);
    const method = entry.method ?? 8;
    const stored = method === 8 ? deflateRawSync(data) : data;
    const name = Buffer.from(entry.name, "utf8");
    const flags = entry.flags ?? 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, stored);
    centrals.push(central, name);
    offset += local.length + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const OOXML = "application/vnd.openxmlformats-officedocument.";

/** The part each OOXML main content type conventionally sits at. */
const MAIN_PARTS: ReadonlyMap<string, string> = new Map([
  ["wordprocessingml.document.main+xml", "word/document.xml"],
  ["spreadsheetml.sheet.main+xml", "xl/workbook.xml"],
  ["presentationml.presentation.main+xml", "ppt/presentation.xml"],
]);

/** Where a main content type's part sits: its conventional place, else `word/document.xml`. */
export function mainPartOf(main: string): string {
  return MAIN_PARTS.get(main.slice(OOXML.length)) ?? "word/document.xml";
}

/** `_rels/.rels` naming `target` as the package's main part. */
export function packageRels(target: string): TestEntry {
  return {
    name: "_rels/.rels",
    data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/></Relationships>`,
  };
}

/** `[Content_Types].xml` declaring xml, rels, png and bin defaults, the first type on its main part (see `mainPartOf`), the rest on `/partN.xml`. */
export function contentTypes(...types: readonly string[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="png" ContentType="image/png"/>',
    '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>',
    ...types.map((type, i) => `<Override PartName="/${i === 0 ? mainPartOf(type) : `part${String(i)}.xml`}" ContentType="${type}"/>`),
    "</Types>",
  ].join("");
}

/** A minimal docx: content types, the main document part, and any extra entries. */
export function docx(extra: readonly TestEntry[] = [], main = `${OOXML}wordprocessingml.document.main+xml`): Buffer {
  return zip([
    { name: "[Content_Types].xml", data: contentTypes(main) },
    packageRels(mainPartOf(main)),
    { name: mainPartOf(main), data: "<w:document/>" },
    ...extra,
  ]);
}

export const XLSX_MAIN = `${OOXML}spreadsheetml.sheet.main+xml`;
export const PPTX_MAIN = `${OOXML}presentationml.presentation.main+xml`;

/** A minimal OpenDocument package with its stored `mimetype` entry first. */
export function odf(mimetype: string, extra: readonly TestEntry[] = []): Buffer {
  return zip([{ name: "mimetype", data: mimetype, method: 0 }, { name: "content.xml", data: "<office:document-content/>" }, ...extra]);
}

/** An object stream's decoded content: objects (numbered from 100) or raw bytes. */
export interface ObjectStream {
  readonly objectStream: readonly string[] | Buffer;
}

/** A PDF of the given objects; a Buffer becomes a Flate stream of its bytes, an ObjectStream a Flate object stream. */
export function pdf(...objects: readonly (string | Buffer | ObjectStream)[]): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n", "latin1")];
  objects.forEach((object, i) => {
    const head = `${String(i + 1)} 0 obj\n`;
    if (typeof object === "string") {
      parts.push(Buffer.from(`${head}${object}\nendobj\n`, "latin1"));
      return;
    }
    let type = "";
    let content: Buffer;
    if (Buffer.isBuffer(object)) {
      content = object;
    } else if (Buffer.isBuffer(object.objectStream)) {
      type = "/Type /ObjStm /N 0 /First 0 ";
      content = object.objectStream;
    } else {
      const offsets: string[] = [];
      let body = "";
      object.objectStream.forEach((inner, n) => {
        offsets.push(`${String(100 + n)} ${String(body.length)}`);
        body += `${inner}\n`;
      });
      const index = `${offsets.join(" ")}\n`;
      type = `/Type /ObjStm /N ${String(offsets.length)} /First ${String(index.length)} `;
      content = Buffer.from(index + body, "latin1");
    }
    const data = deflateSync(content);
    parts.push(
      Buffer.from(`${head}<< ${type}/Length ${String(data.length)} /Filter /FlateDecode >>\nstream\n`, "latin1"),
      data,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    );
  });
  return withXref(Buffer.concat(parts));
}

/**
 * `bytes` with a classic cross-reference table appended, as a writer ends
 * a file: one entry per object header at a line start (the last of each
 * number), then a trailer whose `/Root` is object 1, `startxref` and
 * `%%EOF`.
 */
export function withXref(bytes: Buffer): Buffer {
  const text = bytes.toString("latin1");
  const offsets = new Map<number, { offset: number; generation: number }>();
  for (const match of text.matchAll(/(?<=^|[\r\n])(\d+) (\d+) obj\b/gu)) offsets.set(Number(match[1]), { offset: match.index, generation: Number(match[2]) });
  const size = Math.max(0, ...offsets.keys()) + 1;
  const rows = ["0000000000 65535 f \n"];
  for (let n = 1; n < size; n += 1) {
    const entry = offsets.get(n);
    rows.push(entry === undefined ? "0000000000 65535 f \n" : `${String(entry.offset).padStart(10, "0")} ${String(entry.generation).padStart(5, "0")} n \n`);
  }
  const head = text.endsWith("\n") ? "" : "\n";
  const start = bytes.length + head.length;
  return Buffer.concat([bytes, Buffer.from(`${head}xref\n0 ${String(size)}\n${rows.join("")}trailer\n<< /Size ${String(size)} /Root 1 0 R >>\nstartxref\n${String(start)}\n%%EOF\n`, "latin1")]);
}

/** A clean one-page PDF with a compressed content stream. */
export function cleanPdf(): Buffer {
  return pdf(
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>",
    Buffer.from("BT /F1 12 Tf (Hello) Tj ET", "latin1"),
  );
}

/** Bytes that start with each type's signature, padded to look like a file. */
export const SAMPLES: Readonly<Record<string, Buffer>> = {
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR-sample")]),
  jpg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]),
  gif: Buffer.from("GIF89a-sample", "latin1"),
  webp: Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 sample", "latin1"),
  avif: Buffer.from("\x00\x00\x00\x18ftypavif\x00\x00\x00\x00mif1avif", "latin1"),
  heic: Buffer.from("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic", "latin1"),
  bmp: Buffer.from("BM-sample", "latin1"),
  tiff: Buffer.from("II*\x00-sample", "latin1"),
  mp3: Buffer.from("ID3\x04\x00-sample", "latin1"),
  m4a: Buffer.from("\x00\x00\x00\x14ftypM4A \x00\x00\x00\x00M4A ", "latin1"),
  wav: Buffer.from("RIFF\x10\x00\x00\x00WAVEfmt sample", "latin1"),
  ogg: Buffer.from("OggS-sample", "latin1"),
  flac: Buffer.from("fLaC-sample", "latin1"),
  mp4: Buffer.from("\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isom", "latin1"),
  mov: Buffer.from("\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  ", "latin1"),
  webm: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86]),
};

/** Fewest CPU milliseconds `run` spends over three runs: CPU time, so other test files sharing the cores do not count. */
export function cpuTime(run: () => void): number {
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const started = process.cpuUsage();
    run();
    const spent = process.cpuUsage(started);
    best = Math.min(best, (spent.user + spent.system) / 1000);
  }
  return best;
}

/** Largest ratio of the 4n time to the n time a linear check may show; quadratic work shows 16. */
export const LINEAR_RATIO = 8;
/** Ceiling for the 4n input, far above any linear check on a loaded host. */
export const CEILING_MS = 5000;
/** Times under this count as this, so a check that takes almost nothing has no ratio to speak of. */
const FLOOR_MS = 5;

/**
 * CPU times (see `cpuTime`) of `run` at scale 1 and 4, the ratio of the
 * second to the first (floored at FLOOR_MS), and a note of the attempts for
 * the test report. A scale-1 sample runs it four times and takes the mean,
 * so both samples span the same work and a pause on a loaded host weighs
 * the same in each. Process CPU time includes the garbage collector's
 * threads, so one sample can inflate; up to three attempts are taken, the
 * first below LINEAR_RATIO returns, else the lowest ratio does. Quadratic
 * work shows about 16 in every attempt and still fails.
 */
export function scaling(name: string, run: (scale: 1 | 4) => void): { readonly large: number; readonly ratio: number; readonly note: string } {
  run(1);
  const notes: string[] = [];
  let best = { large: 0, ratio: Infinity };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const small =
      cpuTime(() => {
        for (let i = 0; i < 4; i += 1) run(1);
      }) / 4;
    const large = cpuTime(() => {
      run(4);
    });
    const ratio = Math.max(large, FLOOR_MS) / Math.max(small, FLOOR_MS);
    notes.push(`${small.toFixed(0)}/${large.toFixed(0)} ms, x${ratio.toFixed(2)}`);
    if (ratio < best.ratio) best = { large, ratio };
    if (ratio < LINEAR_RATIO) break;
  }
  return { large: best.large, ratio: best.ratio, note: `${name}: ${notes.join("; ")}` };
}
