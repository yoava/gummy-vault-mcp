import { inflateSync } from "node:zlib";
import { decodeName, headerAt, isRegular, objectHeaders, parseObject, skipSpace, spaceSkipper, type ObjectStart, type PdfDict, type PdfValue, type Work } from "./pdf-object.js";
import { unpredict } from "./predictor.js";
import { tooLarge, type Refusal } from "./refusal.js";

/** Most object and cross-reference streams one PDF may hold to be checked. */
export const MAX_STREAMS = 50_000;
/** Most Flate filters one object or cross-reference stream may chain. */
const MAX_LAYERS = 4;
/** Longest decoded name compared; every refused name is shorter. */
const MAX_NAME = 32;
/** Deepest object stream nesting decoded: an object stream in the file body is 1, one inside it 2. */
const MAX_NESTING = 4;

const javascript: Refusal = { code: "pdf-javascript", message: "pdf contains JavaScript" };
const embedded: Refusal = { code: "pdf-embedded-file", message: "pdf contains embedded files" };
const remote: Refusal = { code: "pdf-remote-goto", message: "pdf contains a go-to action to another file" };
const JAVASCRIPT_URI: Refusal = { code: "pdf-javascript-uri", message: "pdf contains a javascript: link" };
const UNREADABLE_URI: Refusal = { code: "pdf-uri-unreadable", message: "pdf has a link the check cannot read" };

/** Names whose presence refuses a PDF, with the reason the caller sees. */
const ACTIVE: ReadonlyMap<string, Refusal> = new Map([
  ["JavaScript", javascript],
  ["JS", javascript],
  ["Launch", { code: "pdf-launch", message: "pdf contains a launch action" }],
  ["GoToR", remote],
  ["GoToE", remote],
  ["SubmitForm", { code: "pdf-submit-form", message: "pdf contains a form submit action" }],
  ["ImportData", { code: "pdf-import-data", message: "pdf contains an import data action" }],
  ["AA", { code: "pdf-additional-actions", message: "pdf contains additional actions" }],
  ["EmbeddedFile", embedded],
  ["EmbeddedFiles", embedded],
  ["EF", embedded],
  ["FileAttachment", embedded],
  ["RichMedia", { code: "pdf-rich-media", message: "pdf contains rich media" }],
  ["XFA", { code: "pdf-xfa", message: "pdf contains an XFA form" }],
]);

const ENCRYPTED: Refusal = { code: "pdf-encrypted", message: "pdf is encrypted, so it cannot be checked" };
const OVER_LIMIT: Refusal = { code: "pdf-inflate-limit", message: "pdf expands past the check limit" };
const DAMAGED: Refusal = { code: "pdf-damaged", message: "pdf has a damaged compressed stream" };
const DEEP: Refusal = { code: "pdf-layers", message: "pdf nests compression deeper than the check unwraps" };
const UNDECODABLE: Refusal = { code: "pdf-undecodable", message: "pdf has an object stream the check cannot decode" };
const MALFORMED: Refusal = { code: "pdf-malformed", message: "pdf has a malformed stream" };
const COMPLEX: Refusal = { code: "pdf-complex", message: "pdf is too complex to check" };
const NESTED: Refusal = { code: "pdf-nested", message: "pdf nests object streams deeper than the check decodes" };
const TOO_MANY: Refusal = { code: "pdf-streams", message: "pdf has too many object streams to check" };
const NO_XREF: Refusal = { code: "pdf-xref", message: "pdf has no cross-reference section the check can read" };
/** Characters the parser may examine per character of the file and of inflated output. */
const WORK_FACTOR = 4;
/** Work charged per inflate call on top of its bytes: each call has a fixed cost and holds native memory until collected. */
const INFLATE_CALL_WORK = 4096;
/** Work every file starts with on top of WORK_FACTOR per byte, so a small file may still inflate its streams. */
const BASE_WORK = 256 * INFLATE_CALL_WORK;

const FLATE = new Set(["FlateDecode", "Fl"]);
/** Stream types whose decoded bytes a reader parses into objects or offsets. */
const CONTAINERS = new Set(["ObjStm", "XRef"]);
/** Keys only an object stream (`/First`) or a cross-reference stream (`/W`) carries; `/N` is not one, as ICC profiles carry it. */
const CONTAINER_KEYS = ["First", "W"];
/** Font program subtypes whose bytes are no PDF syntax. */
const FONT_SUBTYPES = new Set(["Type1C", "CIDFontType0C", "OpenType"]);
/** Font descriptor keys whose value references a font program stream. */
const FONT_FILES = new Set(["FontFile", "FontFile2", "FontFile3"]);
/** White space and control characters a URL parser drops from a scheme. */
const URL_NOISE = /[\0-\x20]/gu;

interface Budget {
  remaining: number;
}

/**
 * Heuristic, not antivirus. Dictionaries live in the file body or in
 * object streams, so this refuses a PDF whose raw bytes, or any decoded
 * object or cross-reference stream, name an active feature (ACTIVE, names
 * with `#xx` escapes decoded) or a `/URI` to `javascript:` or one it
 * cannot read, and one whose raw bytes name `/Encrypt`; a name inside a
 * string of an object a tokenizer frames is text. This physical sweep
 * covers every revision, a superset of what any reader loads. A
 * cross-reference chain from `startxref` must also read and resolve (see
 * `checkXref`). An object or cross-reference stream must decode
 * completely: Flate only (at most MAX_LAYERS), each with no
 * `/DecodeParms`, predictor 1, or a PNG predictor, which is undone. Other streams
 * (content, images) need not decode, but each leading Flate layer that
 * does is scanned too; a dictionary followed by `stream`
 * that no object header claims, or two claim, refuses. A stream inside a
 * decoded object stream is placed the same way, by the object offsets, and
 * checked the same way, to MAX_NESTING object streams deep. No regular
 * expression runs over the file: headers and names are found by
 * hand-written lexers, linear in the text. Bounded: inflated output totals
 * at most `inflateBytes` over at most MAX_STREAMS such streams, and
 * parsing examines at most BASE_WORK plus WORK_FACTOR characters per byte
 * of file and of inflated output, each inflate call costing
 * INFLATE_CALL_WORK.
 */
export function checkPdf(bytes: Uint8Array, inflateBytes: number): Refusal | undefined {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const work: Work = { remaining: BASE_WORK + WORK_FACTOR * text.length };
  const refusal = checkText(text, inflateBytes, work);
  return work.remaining < 0 ? COMPLEX : refusal;
}

/** A stream an object's dictionary directly precedes, in the file body or in a decoded object stream. */
interface Stream {
  readonly text: string;
  /** Offset of its `stream` keyword in `text`. */
  readonly at: number;
  readonly owner: Owner;
  /** 1 in the file body, one more per object stream around it. */
  readonly level: number;
  /** Offsets of every `endstream` in `text`, ascending. */
  readonly ends: readonly number[];
}

function checkText(text: string, inflateBytes: number, work: Work): Refusal | undefined {
  const uris = new Set<string>();
  const headers = objectHeaders(text, work);
  /** The body strings the sweep skipped as text, as flat pairs sorted by start. */
  let skipped: readonly number[] = [];
  const found = scanOutsideStrings(text, true, () => (skipped = bodySpans(text, work)), uris, work);
  if (found !== undefined) return found;
  const fontFiles = new Set<string>();
  const noteFonts = (dict: PdfDict): void => {
    fontFilesOf(dict, fontFiles);
  };
  const body = ownedStreams(text, headers, 1, work, noteFonts);
  if (!Array.isArray(body)) return body;
  const budget: Budget = { remaining: inflateBytes };
  const compressed = new Map<string, Located[]>();
  const objectStreams = new Set<number>();
  /** Decoded cross-reference stream data in the file body, by the offset of its `stream` keyword. */
  const xrefData = new Map<number, Buffer>();
  /** How many objects each decoded object stream holds, by object number. */
  const memberCounts = new Map<number, number>();
  const streams: Stream[] = [];
  const byNumber = new Map<number, Stream[]>();
  const decoded = new Set<Stream>();
  const pending: Stream[] = [];
  /** Records a stream, queued to decode as a container when it is one. */
  const add = (stream: Stream): void => {
    streams.push(stream);
    const same = byNumber.get(stream.owner.number);
    if (same === undefined) byNumber.set(stream.owner.number, [stream]);
    else same.push(stream);
    if (isContainer(stream.owner.dict) || objectStreams.has(stream.owner.number)) pending.push(stream);
  };
  /** Decodes a container completely and scans it, then records the streams inside it and queues those its cross-reference entries name. */
  const container = (stream: Stream): Refusal | undefined => {
    if (decoded.has(stream)) return undefined;
    decoded.add(stream);
    if (decoded.size > MAX_STREAMS) return TOO_MANY;
    if (stream.level > MAX_NESTING) return NESTED;
    const { dict } = stream.owner;
    const start = dataStart(stream.text, stream.at + "stream".length);
    if (start === undefined) return MALFORMED;
    const end = dataEnd(stream, start);
    if (end === undefined) return DAMAGED;
    work.remaining -= end - start;
    if (work.remaining < 0) return COMPLEX;
    const data = decodeContainer(Buffer.from(stream.text.slice(start, end), "latin1"), dict, budget, work);
    if (!Buffer.isBuffer(data)) return data;
    const content = data.toString("latin1");
    let read: ObjectStart[] | Refusal | undefined;
    const membersOf = (): ObjectStart[] | Refusal => (read ??= objectStreamMembers(content, dict, work));
    const inside = scanOutsideStrings(
      content,
      false,
      () => {
        const members = membersOf();
        return Array.isArray(members) ? memberSpans(content, members, work) : members;
      },
      uris,
      work,
    );
    if (inside !== undefined) return inside;
    const members = membersOf();
    if (!Array.isArray(members)) return members;
    if (dict.entries.has("W")) {
      if (stream.level === 1) xrefData.set(stream.at, data);
      const named = objectStreamsOf(data, dict);
      if (!(named instanceof Set)) return named;
      for (const number of named) {
        if (objectStreams.has(number)) continue;
        objectStreams.add(number);
        for (const listed of byNumber.get(number) ?? []) pending.push(listed);
      }
    }
    memberCounts.set(stream.owner.number, Math.max(members.length, memberCounts.get(stream.owner.number) ?? 0));
    for (const { number, at } of members) append(compressed, `${String(number)} 0`, { text: content, at });
    const inner = ownedStreams(content, members, stream.level + 1, work, noteFonts);
    if (!Array.isArray(inner)) return inner;
    for (const nested of inner) add(nested);
    return undefined;
  };
  for (const stream of body) add(stream);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const refusal = container(next);
    if (refusal !== undefined) return refusal;
  }
  for (const stream of streams) {
    if (work.remaining < 0) return COMPLEX;
    if (decoded.has(stream) || isFontOrImage(stream.owner.dict) || fontFiles.has(stream.owner.key)) continue;
    const refusal = scanLoose(stream, budget, uris, work);
    if (refusal !== undefined) return refusal;
  }
  // Only an indirect `/URI` or `/Length` needs the body objects by number, so most files never index them.
  let index: Map<string, Located[]> | undefined;
  const objects = (): Map<string, Located[]> => {
    if (index !== undefined) return index;
    index = new Map();
    for (const { number, generation, at } of headers) append(index, `${String(number)} ${String(generation)}`, { text, at });
    return index;
  };
  for (const stream of streams) {
    const length = stream.owner.dict.entries.get("Length");
    if (length?.kind !== "ref") continue;
    const refusal = checkIndirectLength(stream, [...(objects().get(length.key) ?? []), ...(compressed.get(length.key) ?? [])], work);
    if (refusal !== undefined) return refusal;
  }
  const unresolved = uris.size === 0 ? undefined : resolveUris(uris, objects(), compressed, work);
  const rebuildable = (): boolean =>
    decoded.size === 0 && headers.length > 0 && new Set(headers.map(({ number, generation }) => `${String(number)} ${String(generation)}`)).size === headers.length && !holdsWord(text, skipped, ["obj"], work);
  return unresolved ?? checkXref(text, xrefData, memberCounts, skipped, work, rebuildable);
}

/**
 * Refuses a file whose last `startxref` does not lead to cross-reference
 * sections the check can read: a classic `xref` table and its trailer, or
 * a cross-reference stream it decoded, and each `/Prev` or `/XRefStm`
 * from there. Every in-use entry must resolve: an offset to a header of
 * that object number and generation, or an object stream and an index
 * within it. The names are checked elsewhere, by the physical sweep; this
 * only proves a reader has one well-formed revision chain to follow, so
 * no section or in-use entry may start inside a string the sweep skipped
 * (`skipped`): a reader seeking there parses the string's bytes as an
 * object whose names the sweep took as text.
 * One exception: when no `xref` keyword or object header starts at the
 * `startxref` offset, a reader rebuilds the table by scanning for
 * headers, so a file passes if its body has objects, defines each once,
 * has no object or cross-reference stream and no skipped string holding
 * `obj` (`rebuildable`): the rebuilt table can then only load the
 * definitions the sweep saw.
 */
function checkXref(text: string, xrefData: ReadonlyMap<number, Buffer>, memberCounts: ReadonlyMap<number, number>, skipped: readonly number[], work: Work, rebuildable: () => boolean): Refusal | undefined {
  const last = text.lastIndexOf("startxref");
  if (last === -1) return NO_XREF;
  const first = parseObject(text, last + "startxref".length, work)?.value;
  if (first?.kind !== "number") return NO_XREF;
  const at = Number.isInteger(first.value) && first.value >= 0 && first.value < text.length ? skipSpace(text, first.value, work) : undefined;
  if (at === undefined || (!(text.startsWith("xref", at) && !isRegular(text.charCodeAt(at + "xref".length))) && headerAt(text, at, work) === undefined)) {
    return rebuildable() ? undefined : NO_XREF;
  }
  const headers = new Map<number, string | undefined>();
  /** Whether a header `N G obj` for `key` starts at `offset`, past white space, outside the skipped strings. */
  const resolves = (offset: number, key: string): boolean => {
    if (!headers.has(offset)) {
      const start = offset < text.length ? skipSpace(text, offset, work) : undefined;
      const header = start === undefined || insideSpan(skipped, start) ? undefined : headerAt(text, start, work);
      headers.set(offset, header === undefined ? undefined : `${String(header.number)} ${String(header.generation)}`);
    }
    return headers.get(offset) === key;
  };
  const seen = new Set<number>();
  const pending = [first.value];
  for (let offset = pending.pop(); offset !== undefined; offset = pending.pop()) {
    if (seen.has(offset)) continue;
    seen.add(offset);
    if (!Number.isInteger(offset) || offset < 0 || offset >= text.length || insideSpan(skipped, skipSpace(text, offset, work)) || work.remaining < 0) return NO_XREF;
    const section = readSection(text, offset, xrefData, work);
    if (section === undefined) return NO_XREF;
    for (const entry of section.entries) {
      // Quartz marks unused objects in use at offset 0, where only the file header is; readers treat them as free.
      if (entry.kind === "offset" && entry.offset === 0) continue;
      if (entry.kind === "offset" ? !resolves(entry.offset, entry.key) : entry.index >= (memberCounts.get(entry.stream) ?? 0)) return NO_XREF;
    }
    for (const key of ["Prev", "XRefStm"]) {
      const next = section.trailer.entries.get(key);
      if (next === undefined) continue;
      if (next.kind !== "number") return NO_XREF;
      pending.push(next.value);
    }
  }
  return undefined;
}

/** An in-use cross-reference entry: an object at a file offset, or one in an object stream. */
type XrefEntry = { readonly kind: "offset"; readonly offset: number; readonly key: string } | { readonly kind: "compressed"; readonly stream: number; readonly index: number };

/** A cross-reference section at `offset`: its in-use entries and its trailer (a stream's own dictionary); undefined when it does not read. */
function readSection(text: string, offset: number, xrefData: ReadonlyMap<number, Buffer>, work: Work): { entries: XrefEntry[]; trailer: PdfDict } | undefined {
  const at = skipSpace(text, offset, work);
  if (text.startsWith("xref", at) && !isRegular(text.charCodeAt(at + "xref".length))) return readTable(text, at + "xref".length, work);
  const header = headerAt(text, at, work);
  if (header === undefined) return undefined;
  const parsed = parseObject(text, header.at, work);
  if (parsed?.value.kind !== "dict") return undefined;
  const data = xrefData.get(skipSpace(text, parsed.end, work));
  if (data === undefined) return undefined;
  const entries = streamEntries(data, parsed.value);
  return entries === undefined ? undefined : { entries, trailer: parsed.value };
}

/** A classic table after its `xref` keyword: subsections of `start count`, each entry `offset generation n|f`, then `trailer` and a dictionary. */
function readTable(text: string, from: number, work: Work): { entries: XrefEntry[]; trailer: PdfDict } | undefined {
  const entries: XrefEntry[] = [];
  let i = from;
  const integer = (): number | undefined => {
    i = skipSpace(text, i, work);
    const start = i;
    while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i += 1;
    work.remaining -= i - start;
    return i > start && !isRegular(text.charCodeAt(i)) ? Number(text.slice(start, i)) : undefined;
  };
  for (;;) {
    i = skipSpace(text, i, work);
    if (text.startsWith("trailer", i) && !isRegular(text.charCodeAt(i + "trailer".length))) break;
    const start = integer();
    const count = integer();
    if (start === undefined || count === undefined || work.remaining < 0) return undefined;
    for (let k = 0; k < count; k += 1) {
      const place = integer();
      const generation = integer();
      i = skipSpace(text, i, work);
      const kind = text[i];
      if (place === undefined || generation === undefined || (kind !== "n" && kind !== "f") || isRegular(text.charCodeAt(i + 1)) || work.remaining < 0) return undefined;
      i += 1;
      if (kind === "n") entries.push({ kind: "offset", offset: place, key: `${String(start + k)} ${String(generation)}` });
    }
  }
  const trailer = parseObject(text, i + "trailer".length, work);
  return trailer?.value.kind === "dict" ? { entries, trailer: trailer.value } : undefined;
}

/** The in-use entries of a decoded cross-reference stream, by its `/W` and `/Index`; undefined when its rows do not fit them or name an unknown type. */
function streamEntries(data: Buffer, dict: PdfDict): XrefEntry[] | undefined {
  const widths = xrefWidths(dict);
  if (widths === undefined) return undefined;
  const [w1, w2, w3] = widths;
  const size = w1 + w2 + w3;
  const index = dict.entries.get("Index");
  const sizeValue = dict.entries.get("Size");
  const ranges: number[] = [];
  if (index === undefined) {
    if (sizeValue?.kind !== "number") return undefined;
    ranges.push(0, sizeValue.value);
  } else if (index.kind === "array" && index.items.length % 2 === 0) {
    for (const item of index.items) {
      if (item.kind !== "number" || !Number.isInteger(item.value) || item.value < 0) return undefined;
      ranges.push(item.value);
    }
  } else {
    return undefined;
  }
  let rows = 0;
  for (let k = 1; k < ranges.length; k += 2) rows += ranges[k] ?? 0;
  if (rows * size > data.length) return undefined;
  const entries: XrefEntry[] = [];
  let row = 0;
  for (let k = 0; k + 1 < ranges.length; k += 2) {
    const [start = 0, count = 0] = [ranges[k], ranges[k + 1]];
    for (let n = 0; n < count; n += 1, row += 1) {
      const at = row * size;
      const type = w1 === 0 ? 1 : rowField(data, at, w1);
      const second = rowField(data, at + w1, w2);
      const third = rowField(data, at + w1 + w2, w3);
      if (type === 1) entries.push({ kind: "offset", offset: second, key: `${String(start + n)} ${String(third)}` });
      else if (type === 2) entries.push({ kind: "compressed", stream: second, index: third });
      else if (type !== 0) return undefined;
    }
  }
  return entries;
}

/**
 * Refuses a stream whose indirect `/Length`, defined at `definitions`, is
 * not one non-negative integer, or places its `endstream` other than where
 * the check framed it, as a reader resolving it frames the data there. A
 * length defined nowhere passes: a reader then searches for `endstream`,
 * as the check did.
 */
function checkIndirectLength(stream: Stream, definitions: readonly Located[], work: Work): Refusal | undefined {
  if (definitions.length === 0) return undefined;
  const values = new Set(definitions.map(({ text, at }) => {
    const value = parseObject(text, at, work)?.value;
    return value?.kind === "number" && Number.isInteger(value.value) && value.value >= 0 ? value.value : -1;
  }));
  const [length = -1] = values;
  if (values.size !== 1 || length < 0) return MALFORMED;
  const start = dataStart(stream.text, stream.at + "stream".length);
  const framed = start === undefined ? undefined : dataEnd(stream, start);
  if (start === undefined || framed === undefined) return MALFORMED;
  const resolved = endstreamAt(stream.text, start + length);
  return resolved === undefined || resolved !== endstreamAt(stream.text, framed) ? MALFORMED : undefined;
}

/** An object's dictionary directly before a `stream` keyword, its object number, and its reference key `N G`. */
interface Owner {
  readonly dict: PdfDict;
  readonly number: number;
  readonly key: string;
}

/** The big-endian field of `width` bytes at `at` in a cross-reference stream's rows; 0 bytes read as 0. */
function rowField(data: Buffer, at: number, width: number): number {
  let value = 0;
  for (let i = 0; i < width; i += 1) value = value * 256 + (data[at + i] ?? 0);
  return value;
}

/** A cross-reference stream's `/W` field widths, each 0 to 8 bytes and not all 0; undefined when it cannot be read so. */
function xrefWidths(dict: PdfDict): [number, number, number] | undefined {
  const widths = dict.entries.get("W");
  if (widths?.kind !== "array" || widths.items.length !== 3) return undefined;
  const [w1 = -1, w2 = -1, w3 = -1] = widths.items.map((item) => (item.kind === "number" && Number.isInteger(item.value) && item.value >= 0 && item.value <= 8 ? item.value : -1));
  return w1 < 0 || w2 < 0 || w3 < 0 || w1 + w2 + w3 === 0 ? undefined : [w1, w2, w3];
}

/**
 * The object stream numbers a cross-reference stream's type 2 entries
 * name; refuses a stream whose `/W` it cannot read, whose data is not a
 * whole number of rows, or whose rows name a type other than 0, 1 or 2.
 */
function objectStreamsOf(data: Buffer, dict: PdfDict): Set<number> | Refusal {
  const widths = xrefWidths(dict);
  if (widths === undefined) return MALFORMED;
  const [w1, w2] = widths;
  const size = widths[0] + widths[1] + widths[2];
  if (data.length % size !== 0) return MALFORMED;
  const named = new Set<number>();
  for (let at = 0; at + size <= data.length; at += size) {
    const type = w1 === 0 ? 1 : rowField(data, at, w1);
    if (type > 2) return MALFORMED;
    if (type === 2) named.add(rowField(data, at + w1, w2));
  }
  return named;
}

/**
 * Adds to `into` the reference keys (`N G`) of the font programs a font
 * descriptor in `value` names: a dictionary of `/Type /FontDescriptor`,
 * at any depth, whose `/FontFile`, `/FontFile2` or `/FontFile3` is a
 * reference. Read from parsed objects, so names in strings and comments
 * never count, and escaped names do.
 */
function fontFilesOf(value: PdfValue, into: Set<string>, depth = 0): void {
  if (depth > MAX_NESTING * 8) return;
  if (value.kind === "array") {
    for (const item of value.items) fontFilesOf(item, into, depth + 1);
    return;
  }
  if (value.kind !== "dict") return;
  const type = value.entries.get("Type");
  const descriptor = type?.kind === "name" && type.name === "FontDescriptor" && !value.conflicts.has("Type");
  for (const [key, entry] of value.entries) {
    if (descriptor && FONT_FILES.has(key) && entry.kind === "ref") into.add(entry.key);
    else fontFilesOf(entry, into, depth + 1);
  }
}

/** Lets the parser examine WORK_FACTOR more characters per inflated byte, unless it already ran out. */
function grant(work: Work, bytes: number): void {
  if (work.remaining >= 0) work.remaining += WORK_FACTOR * bytes;
}

/** Whether a stream's dictionary marks it as image or font program data, which the loose scan skips. */
function isFontOrImage(dict: PdfDict): boolean {
  if (["Length1", "Length2", "Length3"].some((key) => dict.entries.has(key))) return true;
  const subtype = dict.entries.get("Subtype");
  if (subtype?.kind !== "name" || dict.conflicts.has("Subtype")) return false;
  return subtype.name === "Image" || FONT_SUBTYPES.has(subtype.name);
}

/**
 * Inflates a stream that is no container while its data starts with a
 * zlib header, whatever filter it declares, and scans each layer; refuses
 * past the budget, past MAX_LAYERS declared filters, or once the work
 * budget is spent. Every byte sliced or inflated, and INFLATE_CALL_WORK
 * per inflate call, is charged to `work`; no inflated layer outlives its
 * scan.
 */
function scanLoose(stream: Stream, budget: Budget, uris: Set<string>, work: Work): Refusal | undefined {
  const { text, at, owner } = stream;
  if ((filterNames(owner.dict.entries.get("Filter") ?? owner.dict.entries.get("F"))?.length ?? 0) > MAX_LAYERS) return DEEP;
  const start = dataStart(text, at + "stream".length);
  if (start === undefined) return undefined;
  work.remaining -= 2;
  if (!isZlib(Buffer.from(text.slice(start, start + 2), "latin1"))) return undefined;
  const end = dataEnd(stream, start);
  if (end === undefined) return DAMAGED;
  work.remaining -= end - start;
  if (work.remaining < 0) return COMPLEX;
  let layer: Buffer = Buffer.from(text.slice(start, end), "latin1");
  for (let depth = 0; depth < MAX_LAYERS && isZlib(layer); depth += 1) {
    if (budget.remaining <= 0) return OVER_LIMIT;
    work.remaining -= INFLATE_CALL_WORK + layer.length;
    if (work.remaining < 0) return COMPLEX;
    let inflated: Buffer;
    try {
      inflated = inflate(layer, budget.remaining);
    } catch (error) {
      if (tooLarge(error)) return OVER_LIMIT;
      // The failed call still produced output; charge it, so late failures cannot repeat without bound.
      budget.remaining -= emittedBeforeFailure(layer, budget.remaining, work);
      return budget.remaining < 0 ? OVER_LIMIT : work.remaining < 0 ? COMPLEX : undefined;
    }
    budget.remaining -= inflated.length;
    grant(work, inflated.length);
    const found = scanNames(inflated.toString("latin1"), false, uris, work);
    if (found !== undefined) return found;
    layer = inflated;
  }
  return undefined;
}

/**
 * At least a quarter of the bytes `layer` emitted before it failed to
 * inflate within `limit`, and at most what it emitted: it is inflated
 * again under limits growing fourfold from MIN_CHUNK until one is not
 * reached. Each call costs INFLATE_CALL_WORK; together they inflate at
 * most about five times what is charged, plus MIN_CHUNK.
 */
function emittedBeforeFailure(layer: Buffer, limit: number, work: Work): number {
  let reached = 0;
  for (let next = MIN_CHUNK; next < limit && work.remaining >= 0; next *= 4) {
    work.remaining -= INFLATE_CALL_WORK;
    try {
      inflate(layer, next);
      return reached;
    } catch (error) {
      if (!tooLarge(error)) return reached;
      reached = next;
    }
  }
  return reached;
}

/** Where an object's value starts: in the file body, or in an object stream's decoded content. */
interface Located {
  readonly text: string;
  readonly at: number;
}

/**
 * The streams of `text`, each with the object whose dictionary directly
 * precedes its `stream` keyword, the objects starting at `starts`. Fails
 * closed where readers may disagree: a dictionary then `stream` that is
 * not claimed by exactly the object enclosing it (the last to start before
 * it, whose dictionary the strict parser read) refuses, as does a stream
 * with no `endstream` after it or one starting before the previous
 * stream's first `endstream`, and, in the file body, an object header
 * after an object that did not close (see `closer`) before it.
 */
function ownedStreams(text: string, starts: readonly ObjectStart[], level: number, work: Work, onDict: (dict: PdfDict) => void): Stream[] | Refusal {
  // Every claimed keyword also follows a `>>`, so before any dictionary is parsed a stream with no endstream after it refuses, and so does one inside another's data, up to its first endstream.
  const dictionaryBefore = new Set<number>();
  const afterDictionary = spaceSkipper(text, work);
  for (let at = text.indexOf(">>"); at !== -1 && work.remaining >= 0; at = text.indexOf(">>", at + 1)) {
    const keyword = afterDictionary(at + 2);
    if (isStreamKeyword(text, keyword)) dictionaryBefore.add(keyword);
  }
  const ends = positions(text, "endstream");
  let end = 0;
  let open = -1;
  for (const keyword of dictionaryBefore) {
    if (keyword < open) return MALFORMED;
    while ((ends[end] ?? Infinity) < keyword) end += 1;
    if (end === ends.length) return DAMAGED;
    open = ends[end] ?? Infinity;
  }
  const sorted = [...starts].sort((a, b) => a.at - b.at);
  const claims = new Map<number, { readonly owner: Owner; readonly index: number } | null>();
  /** Where each object's value ends, by index in `sorted`; undefined when the strict parser could not read it. */
  const valueEnds: (number | undefined)[] = [];
  const afterObject = spaceSkipper(text, work);
  sorted.forEach(({ number, generation = 0, at }, index) => {
    if (work.remaining < 0) return;
    const parsed = parseObject(text, at, work);
    valueEnds[index] = parsed?.end;
    if (parsed?.value.kind !== "dict") return;
    onDict(parsed.value);
    const keyword = afterObject(parsed.end);
    const owner = { dict: parsed.value, number, key: `${String(number)} ${String(generation)}` };
    if (isStreamKeyword(text, keyword)) claims.set(keyword, claims.has(keyword) ? null : { owner, index });
  });
  const streams: Stream[] = [];
  let next = 0;
  for (let at = text.indexOf("stream"); at !== -1; at = text.indexOf("stream", at + 1)) {
    if (!isStreamKeyword(text, at)) continue;
    const claim = claims.get(at);
    if (claim === undefined && !dictionaryBefore.has(at)) continue;
    while (next < sorted.length && (sorted[next]?.at ?? Infinity) < at) next += 1;
    if (claim === undefined || claim === null || claim.index !== next - 1) return MALFORMED;
    streams.push({ text, at, owner: claim.owner, level, ends });
  }
  if (level === 1) {
    const byKeyword = new Map(streams.map((stream) => [stream.at, stream]));
    const close = closer(text, valueEnds, byKeyword, work);
    // Every object closes before the next header, and the last one closes too.
    for (let i = 1; i <= sorted.length; i += 1) {
      const closed = close(i - 1);
      if (closed === undefined || closed > (sorted[i]?.at ?? Infinity) - "obj".length) return MALFORMED;
    }
  }
  return streams;
}

/**
 * Where object `index` closes: just past the `endobj` keyword that is the
 * next token after its value; for a dictionary claiming a stream, past the
 * `endobj` after its framed `endstream`, or past that `endstream` when no
 * `endobj` follows; at an `xref`, `trailer` or `startxref` keyword next
 * after its value; undefined when it does not close so.
 * Tokens are found past white space and comments, never inside a string,
 * comment or name, as the value's own parse consumed those.
 */
function closer(text: string, valueEnds: readonly (number | undefined)[], byKeyword: ReadonlyMap<number, Stream>, work: Work): (index: number) => number | undefined {
  const skip = spaceSkipper(text, work);
  const keyword = (at: number, word: string): boolean => text.startsWith(word, at) && !isRegular(text.charCodeAt(at + word.length));
  return (index) => {
    const end = valueEnds[index];
    if (end === undefined) return undefined;
    let at = skip(end);
    const stream = byKeyword.get(at);
    if (stream !== undefined) {
      const start = dataStart(text, at + "stream".length);
      const dataEndAt = start === undefined ? undefined : dataEnd(stream, start);
      if (dataEndAt === undefined) return undefined;
      at = skip(dataEndAt);
      if (!keyword(at, "endstream")) return undefined;
      const closed = at + "endstream".length;
      at = skip(closed);
      // Some writers omit endobj after a stream; its end is framed by /Length or the first endstream, never found in a string.
      return keyword(at, "endobj") ? at + "endobj".length : closed;
    }
    if (keyword(at, "endobj")) return at + "endobj".length;
    // Some writers omit endobj before the cross-reference section; the value's own parse framed it.
    return SECTION_KEYWORDS.some((word) => keyword(at, word)) ? at : undefined;
  };
}

/** Keywords that start a cross-reference section, which may follow an object's value in place of `endobj`. */
const SECTION_KEYWORDS = ["xref", "trailer", "startxref"];

/** Offsets of every `word` in `text`, ascending. */
function positions(text: string, word: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) found.push(at);
  return found;
}

function isStreamKeyword(text: string, at: number): boolean {
  return text.startsWith("stream", at) && !isRegular(text.charCodeAt(at - 1)) && !isRegular(text.charCodeAt(at + "stream".length));
}

/** Where stream data starts after its keyword: optional spaces, then CR, LF or CRLF; undefined without an end of line. */
function dataStart(text: string, after: number): number | undefined {
  let start = after;
  while (text[start] === " " || text[start] === "\t" || text[start] === "\f" || text[start] === "\0") start += 1;
  if (text[start] === "\r") return text[start + 1] === "\n" ? start + 2 : start + 1;
  return text[start] === "\n" ? start + 1 : undefined;
}

/** Most white space between stream data framed by `/Length` and its `endstream`. */
const MAX_GAP = 7;

/** Where a whole `endstream` token starts, at `at` or after at most MAX_GAP white-space characters; undefined when none does. */
function endstreamAt(text: string, at: number): number | undefined {
  let i = at;
  while (i - at < MAX_GAP && "\0\t\n\f\r ".includes(text.charAt(i) || "x")) i += 1;
  return text.startsWith("endstream", i) && !isRegular(text.charCodeAt(i + "endstream".length)) ? i : undefined;
}

/**
 * Where stream data ends: at a direct `/Length` when a whole `endstream`
 * follows it, else at the first `endstream` after it, as a reader
 * searching for the word finds it; undefined when none follows or that
 * one is not a whole token (`endstreaming`).
 */
function dataEnd(stream: Stream, start: number): number | undefined {
  const { text, ends } = stream;
  const length = stream.owner.dict.entries.get("Length");
  if (length?.kind === "number" && Number.isInteger(length.value) && length.value >= 0 && endstreamAt(text, start + length.value) !== undefined) {
    return start + length.value;
  }
  let low = 0;
  let high = ends.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((ends[middle] ?? Infinity) < start) low = middle + 1;
    else high = middle;
  }
  const found = ends[low];
  return found !== undefined && !isRegular(text.charCodeAt(found + "endstream".length)) ? found : undefined;
}

/** A non-negative integer `/N` or `/First`, or undefined. */
function count(value: PdfValue | undefined): number | undefined {
  return value?.kind === "number" && Number.isInteger(value.value) && value.value >= 0 ? value.value : undefined;
}

/**
 * Where each object of a decoded object stream starts: exactly `/N` pairs
 * of object number and offset, read by the PDF lexer (comments allowed)
 * before `/First`, offsets ascending and inside the content. A stream is
 * read so when it has `/N`, `/First` or `/Type /ObjStm`; one that also has
 * `/W` refuses, as a reader may take it for either kind; so does one whose
 * pairs do not read so, as readers then disagree on its objects. Any other
 * stream has none: no reader loads objects from it.
 */
function objectStreamMembers(content: string, dict: PdfDict, work: Work): ObjectStart[] | Refusal {
  const type = dict.entries.get("Type");
  const objectStream = dict.entries.has("N") || dict.entries.has("First") || (type?.kind === "name" && type.name === "ObjStm");
  if (!objectStream) return [];
  if (dict.entries.has("W")) return UNDECODABLE;
  const n = count(dict.entries.get("N"));
  const first = count(dict.entries.get("First"));
  // A pair takes at least four characters ("1 0 "), so a count past that fails before anything is allocated.
  if (n === undefined || first === undefined || first > content.length || 4 * n > first + 1) return UNDECODABLE;
  const members: ObjectStart[] = [];
  let at = 0;
  let previous = -1;
  for (let k = 0; k < n; k += 1) {
    const number = parseObject(content, at, work);
    const offset = number === undefined ? undefined : parseObject(content, number.end, work);
    if (number?.value.kind !== "number" || offset?.value.kind !== "number" || offset.end > first) return UNDECODABLE;
    const [object, place] = [number.value.value, offset.value.value];
    if (!Number.isInteger(object) || object < 0 || !Number.isInteger(place) || place <= previous || first + place >= content.length) return UNDECODABLE;
    members.push({ number: object, at: first + place });
    previous = place;
    at = offset.end;
  }
  return members;
}

function append(map: Map<string, Located[]>, key: string, located: Located): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [located]);
  else list.push(located);
}

/** Refuses an indirect `/URI` any definition of which is a `javascript:` string or another reference, or which has no definition this check can find. */
function resolveUris(
  uris: ReadonlySet<string>,
  body: ReadonlyMap<string, readonly Located[]>,
  compressed: ReadonlyMap<string, readonly Located[]>,
  work: Work,
): Refusal | undefined {
  for (const key of uris) {
    const definitions = [...(body.get(key) ?? []), ...(compressed.get(key) ?? [])];
    if (definitions.length === 0) return JAVASCRIPT_URI;
    for (const { text, at } of definitions) {
      const value = parseObject(text, at, work)?.value;
      if (value === undefined || value.kind === "ref" || (value.kind === "string" && isJavascript(value.value))) return JAVASCRIPT_URI;
    }
  }
  return undefined;
}

/**
 * Whether a reader may parse the stream as objects or offsets: `/Type`
 * names ObjStm or XRef or is not one plain name, or it carries a key only
 * those streams carry (a reader following the cross-reference table loads
 * an object stream whatever its `/Type`).
 */
function isContainer(dict: PdfDict): boolean {
  if (CONTAINER_KEYS.some((key) => dict.entries.has(key))) return true;
  const type = dict.entries.get("Type");
  if (type === undefined) return false;
  return dict.conflicts.has("Type") || type.kind !== "name" || CONTAINERS.has(type.name);
}

/** An object or cross-reference stream's data decoded completely, or the refusal. */
function decodeContainer(data: Buffer, dict: PdfDict, budget: Budget, work: Work): Buffer | Refusal {
  // `/F` and `/DP` are abbreviations some readers accept for the filter and its parameters.
  if (dict.conflicts.has("Filter") || dict.conflicts.has("DecodeParms") || dict.entries.has("F") || dict.entries.has("DP")) return UNDECODABLE;
  const filters = filterNames(dict.entries.get("Filter"));
  const filter = dict.entries.get("Filter");
  // No filter (absent, null or an empty array) means no parameters; a single name takes a dictionary; an array, an array.
  const parms = filters === undefined ? undefined : decodeParms(dict.entries.get("DecodeParms"), filter?.kind === "name" ? undefined : filters.length);
  if (filters === undefined || parms === undefined || !filters.every((filter) => FLATE.has(filter))) return UNDECODABLE;
  if (filters.length > MAX_LAYERS) return DEEP;
  let layer = data;
  for (const parm of parms) {
    if (!isZlib(layer)) return UNDECODABLE;
    if (budget.remaining <= 0) return OVER_LIMIT;
    work.remaining -= INFLATE_CALL_WORK + layer.length;
    if (work.remaining < 0) return COMPLEX;
    let inflated: Buffer;
    try {
      inflated = inflate(layer, budget.remaining);
    } catch (error) {
      return tooLarge(error) ? OVER_LIMIT : DAMAGED;
    }
    budget.remaining -= inflated.length;
    grant(work, inflated.length);
    const plain = unpredict(inflated, parm);
    if (plain === undefined) return UNDECODABLE;
    layer = plain;
  }
  return layer;
}

/** A `/Filter` value as filter names in order; undefined when it is not a name, an array of names or null. */
function filterNames(value: PdfValue | undefined): readonly string[] | undefined {
  if (value === undefined || value.kind === "null") return [];
  if (value.kind === "name") return [value.name];
  if (value.kind !== "array") return undefined;
  const names: string[] = [];
  for (const item of value.items) {
    if (item.kind !== "name") return undefined;
    names.push(item.name);
  }
  return names;
}

/**
 * A `/DecodeParms` value as one entry per filter; undefined unless its
 * shape matches the filter's, as readers differ otherwise: a dictionary
 * for a single filter name, an array as long as a filter array.
 */
function decodeParms(value: PdfValue | undefined, arrayLength: number | undefined): readonly (PdfValue | undefined)[] | undefined {
  if (value === undefined || value.kind === "null") return new Array<undefined>(arrayLength ?? 1).fill(undefined);
  if (arrayLength === 0) return undefined;
  if (arrayLength === undefined) return value.kind === "dict" ? [value] : undefined;
  return value.kind === "array" && value.items.length === arrayLength ? value.items : undefined;
}

/** Smallest and largest output chunk of one inflate call. */
const MIN_CHUNK = 64;
const MAX_CHUNK = 16 * 1024;

/** `layer` inflated to at most `limit` bytes; the output chunk scales with the input, so a failing call on a tiny stream holds little memory until collected. */
function inflate(layer: Buffer, limit: number): Buffer {
  return inflateSync(layer, { maxOutputLength: limit, chunkSize: Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, 4 * layer.length)) });
}

/** A zlib header: deflate method, window at most 32 KiB, check bits valid. */
function isZlib(data: Uint8Array): boolean {
  const cmf = data[0];
  const flg = data[1];
  if (cmf === undefined || flg === undefined) return false;
  return (cmf & 0x0f) === 8 && cmf >> 4 <= 7 && ((cmf << 8) | flg) % 31 === 0;
}

/**
 * The first refused name in latin1 `text`, `#xx` escapes decoded, or a
 * `/URI` string starting `javascript:`; `/Encrypt` only when `raw`. An
 * indirect `/URI` goes to `uris` to resolve.
 */
function scanNames(text: string, raw: boolean, uris: Set<string>, work: Work, skip: readonly number[] = []): Refusal | undefined {
  let span = 0;
  let i = text.indexOf("/");
  while (i !== -1) {
    while (span < skip.length && (skip[span + 1] ?? 0) <= i) span += 2;
    // Inside a skipped string only `/Encrypt` still counts: the raw bytes must never name it.
    const inString = span < skip.length && (skip[span] ?? Infinity) <= i;
    let j = i + 1;
    while (j < text.length && isRegular(text.charCodeAt(j))) j += 1;
    // An escaped character takes three bytes, so a longer name cannot decode to a refused one.
    if (j - i - 1 <= MAX_NAME * 3) {
      const name = decodeName(text.slice(i + 1, j));
      if (raw && name === "Encrypt") return ENCRYPTED;
      const refusal = inString ? undefined : (ACTIVE.get(name) ?? (name === "URI" ? uriValue(text, j, uris, work) : undefined));
      if (refusal !== undefined) return refusal;
    }
    i = text.indexOf("/", j);
  }
  return undefined;
}

/**
 * `scanNames` over `text`, except inside the strings `spans` finds, which
 * a reader takes as text, not names: a title may say `(Paper /JS
 * edition)`. The spans are found only when the whole text names
 * something, as most files name nothing; everything outside them (stream
 * data, text between objects) is still scanned byte by byte, and
 * `/Encrypt` everywhere. Refuses with the whole-text finding when the
 * spans cannot be found.
 */
function scanOutsideStrings(text: string, raw: boolean, spans: () => number[] | Refusal, uris: Set<string>, work: Work): Refusal | undefined {
  const named = new Set<string>();
  const found = scanNames(text, raw, named, work);
  if (found === undefined && named.size === 0) return undefined;
  const skip = found === ENCRYPTED ? [] : spans();
  if (!Array.isArray(skip)) return found ?? skip;
  if (skip.length > 0) {
    named.clear();
    const outside = scanNames(text, raw, named, work, skip);
    for (const key of named) uris.add(key);
    return outside;
  }
  for (const key of named) uris.add(key);
  return found;
}

/** Words that end an object or start a cross-reference section: a string holding one may be text a reader takes as structure. */
const STRUCTURE_WORDS = ["endobj", "xref", "trailer"];

/** Whether `at` lies inside one of `spans` (flat pairs sorted by start), past its opening delimiter. */
function insideSpan(spans: readonly number[], at: number): boolean {
  let low = 0;
  let high = spans.length / 2;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((spans[2 * middle + 1] ?? 0) <= at) low = middle + 1;
    else high = middle;
  }
  return (spans[2 * low] ?? Infinity) < at;
}

/** Whether one of `spans` holds one of `words`. */
function holdsWord(text: string, spans: readonly number[], words: readonly string[], work: Work): boolean {
  for (let k = 0; k + 1 < spans.length; k += 2) {
    const [from = 0, to = 0] = [spans[k], spans[k + 1]];
    work.remaining -= to - from;
    const inside = text.slice(from, to);
    if (words.some((word) => inside.includes(word))) return true;
  }
  return false;
}

/** `spans`, or none when one of them holds a STRUCTURE_WORDS word. */
function plainSpans(text: string, spans: number[], work: Work): number[] {
  return holdsWord(text, spans, STRUCTURE_WORDS, work) ? [] : spans;
}

/**
 * The start and end of every string in the file body's objects, as a
 * reader's tokenizer meets them from the top: each object `N G obj`
 * whose value parses and is closed by `endobj` or a framed stream, past
 * comments, white space and whole cross-reference sections between them.
 * The walk stops at anything else, so a header inside a comment, a string
 * or stream data is never used, and no span reaches past its object's
 * end.
 */
function bodySpans(text: string, work: Work): number[] {
  const spans: number[] = [];
  const ends = positions(text, "endstream");
  const keyword = (at: number, word: string): boolean => text.startsWith(word, at) && !isRegular(text.charCodeAt(at + word.length));
  let cursor = 0;
  while (work.remaining >= 0) {
    const at = skipSpace(text, cursor, work);
    if (keyword(at, "xref") || keyword(at, "trailer") || keyword(at, "startxref")) {
      const next = pastSection(text, at, work);
      if (next === undefined) break;
      cursor = next;
      continue;
    }
    const header = headerAt(text, at, work);
    if (header === undefined) break;
    const strings: number[] = [];
    const parsed = parseObject(text, header.at, work, 0, strings);
    if (parsed === undefined) break;
    const after = skipSpace(text, parsed.end, work);
    if (parsed.value.kind === "dict" && isStreamKeyword(text, after)) {
      const owner = { dict: parsed.value, number: header.number, key: `${String(header.number)} ${String(header.generation)}` };
      const start = dataStart(text, after + "stream".length);
      const end = start === undefined ? undefined : dataEnd({ text, at: after, owner, level: 1, ends }, start);
      const token = end === undefined ? undefined : endstreamAt(text, end);
      if (token === undefined) break;
      const closed = skipSpace(text, token + "endstream".length, work);
      cursor = keyword(closed, "endobj") ? closed + "endobj".length : token + "endstream".length;
    } else if (keyword(after, "endobj")) {
      cursor = after + "endobj".length;
    } else {
      break;
    }
    spans.push(...strings);
  }
  return plainSpans(text, spans, work);
}

/**
 * Past a cross-reference section at `at`: an `xref` table of numbers and
 * `n`/`f` entries, then `trailer` and its dictionary, then `startxref` and
 * its offset, each part optional after the first present; undefined when
 * it does not read so.
 */
function pastSection(text: string, at: number, work: Work): number | undefined {
  let i = at;
  if (text.startsWith("xref", i)) {
    i += "xref".length;
    while (i < text.length && "0123456789nf \t\r\n\f\0".includes(text.charAt(i))) i += 1;
    work.remaining -= i - at;
    i = skipSpace(text, i, work);
  }
  if (text.startsWith("trailer", i) && !isRegular(text.charCodeAt(i + "trailer".length))) {
    const trailer = parseObject(text, i + "trailer".length, work);
    if (trailer?.value.kind !== "dict") return undefined;
    i = skipSpace(text, trailer.end, work);
  }
  if (text.startsWith("startxref", i) && !isRegular(text.charCodeAt(i + "startxref".length))) {
    const offset = parseObject(text, i + "startxref".length, work);
    if (offset?.value.kind !== "number") return undefined;
    i = offset.end;
  }
  return i > at ? i : undefined;
}

/**
 * The start and end of every string in the objects of an object stream
 * starting at `starts`, as flat pairs sorted by start. Only an object that
 * parses whole and ends before the next one starts counts: a string
 * running into another object would hide names a reader parsing that
 * object sees.
 */
function memberSpans(text: string, starts: readonly ObjectStart[], work: Work): number[] {
  const sorted = [...starts].sort((a, b) => a.at - b.at);
  const spans: number[] = [];
  sorted.forEach(({ at }, index) => {
    if (work.remaining < 0) return;
    const strings: number[] = [];
    const parsed = parseObject(text, at, work, 0, strings);
    if (parsed !== undefined && parsed.end <= (sorted[index + 1]?.at ?? Infinity)) spans.push(...strings);
  });
  return plainSpans(text, spans, work);
}

/** Characters after which no value follows a `/URI` name: it ends a dictionary or array, or the text. */
const NO_VALUE = new Set([">", "]", ")", "}", "{", ""]);

/**
 * Refuses a `/URI` string starting `javascript:`, and a value this check
 * cannot read (an unclosed string, a hex string with a non-hex digit, a
 * malformed number), which a lenient reader may still read as a link;
 * records an indirect one in `uris`. A `/URI` followed by no value (the
 * end of a dictionary or array) passes.
 */
function uriValue(text: string, at: number, uris: Set<string>, work: Work): Refusal | undefined {
  const parsed = parseObject(text, at, work);
  if (parsed === undefined) return NO_VALUE.has(text.charAt(skipSpace(text, at, work))) ? undefined : UNREADABLE_URI;
  const { value } = parsed;
  if (value.kind === "ref") uris.add(value.key);
  return value.kind === "string" && isJavascript(value.value) ? JAVASCRIPT_URI : undefined;
}

/** Whether a PDF string (UTF-16BE with its mark, else bytes) is a `javascript:` URL once escapes, controls and spaces go. */
function isJavascript(value: string): boolean {
  const chars = value.startsWith("\xfe\xff") ? utf16be(value.slice(2)) : value;
  return chars.replace(URL_NOISE, "").toLowerCase().startsWith("javascript:");
}

function utf16be(chars: string): string {
  let out = "";
  for (let i = 0; i + 1 < chars.length; i += 2) out += String.fromCharCode((chars.charCodeAt(i) << 8) | chars.charCodeAt(i + 1));
  return out;
}
