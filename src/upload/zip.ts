import { crc32, inflateRawSync } from "node:zlib";
import { tooLarge } from "./refusal.js";

/** Most entries a checked package may hold. */
export const MAX_ENTRIES = 10_000;
/** Longest entry name, in bytes. */
export const MAX_NAME_BYTES = 1024;

const EOCD = 0x06054b50;
const EOCD_BYTES = 22;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const CENTRAL_BYTES = 46;
const LOCAL = 0x04034b50;
const LOCAL_BYTES = 30;
const MAX_COMMENT = 0xffff;
/** Encrypted (bit 0), strong encryption (bit 6), masked local header (bit 13). */
const ENCRYPTED = 0x0001 | 0x0040 | 0x2000;
/** Sizes and CRC follow the data in a data descriptor (bit 3). */
const DESCRIPTOR = 0x0008;
const DESCRIPTOR_SIGNATURE = 0x08074b50;
/** Info-ZIP Unicode Path: a second name some readers prefer to the one checked. */
const UNICODE_PATH = 0x7075;
/**
 * Extra fields that only pad or date an entry, which writers set
 * differently in the two headers: Microsoft's growth-hint padding (local
 * only, in Office and Apple files), NTFS times, Info-ZIP extended
 * timestamp and Unix owner.
 */
const METADATA_FIELDS = new Set([0xa220, 0x000a, 0x5455, 0x7875]);
const STORED = 0;
const DEFLATED = 8;

/** One entry as the central directory and its local header agree on it. */
export interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  /** Offset of the entry's data, past its local header. */
  readonly dataOffset: number;
}

export type ZipListing = { readonly ok: true; readonly entries: readonly ZipEntry[] } | { readonly ok: false; readonly problem: string };

export type ZipContent =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly problem: "too-large" | "damaged" };

const bad = (problem: string): ZipListing => ({ ok: false, problem });

/**
 * The entries of a ZIP file, read from its central directory and checked
 * against each local header. Strict: one disk, no ZIP64, no encryption,
 * stored or deflated entries only, UTF-8 names without "..", "\", NUL or a
 * leading "/", no two names equal after NFC and case folding, exactly one
 * end record, the directory ending exactly at it, and local entries
 * running from offset 0 to the directory one to one with the directory, in
 * its order, with no gap or overlap, each local header (and data
 * descriptor) agreeing on name, flags, method, CRC, sizes and extra
 * fields byte for byte (padding and time fields apart), with no Unicode
 * Path extra field; any other
 * layout is refused rather than guessed, since readers that walk local
 * headers or pick another end record would see other entries. Bounded: at most
 * MAX_ENTRIES entries of MAX_NAME_BYTES-byte names, one pass, no inflation.
 */
export function listZip(bytes: Uint8Array): ZipListing {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = endRecord(bytes, view);
  if (end === undefined) return bad("no end of central directory record");
  if (end >= 20 && view.getUint32(end - 20, true) === ZIP64_LOCATOR) return bad("ZIP64 is not supported");
  const disk = view.getUint16(end + 4, true);
  const directoryDisk = view.getUint16(end + 6, true);
  const onDisk = view.getUint16(end + 8, true);
  const count = view.getUint16(end + 10, true);
  const directoryBytes = view.getUint32(end + 12, true);
  const directoryOffset = view.getUint32(end + 16, true);
  if (count === 0xffff || directoryBytes === 0xffffffff || directoryOffset === 0xffffffff) return bad("ZIP64 is not supported");
  if (disk !== 0 || directoryDisk !== 0 || onDisk !== count) return bad("multi-disk archives are not supported");
  if (count === 0) return bad("no entries");
  if (count > MAX_ENTRIES) return bad(`more than ${String(MAX_ENTRIES)} entries`);
  if (directoryOffset + directoryBytes !== end) return bad("central directory does not end at its end record");
  if (anotherEndRecord(bytes, view, directoryOffset, end)) return bad("more than one end of central directory record");

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let at = directoryOffset;
  let expected = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + CENTRAL_BYTES > end || view.getUint32(at, true) !== CENTRAL) return bad("damaged central directory");
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const compressedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameBytes = view.getUint16(at + 28, true);
    const extraBytes = view.getUint16(at + 30, true);
    const commentBytes = view.getUint16(at + 32, true);
    const startDisk = view.getUint16(at + 34, true);
    const localOffset = view.getUint32(at + 42, true);
    if ((flags & ENCRYPTED) !== 0) return bad("encrypted entries are not supported");
    if (method !== STORED && method !== DEFLATED) return bad("unsupported compression method");
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) return bad("ZIP64 is not supported");
    if (startDisk !== 0) return bad("multi-disk archives are not supported");
    if (nameBytes === 0 || nameBytes > MAX_NAME_BYTES) return bad("entry name length out of bounds");
    const next = at + CENTRAL_BYTES + nameBytes + extraBytes + commentBytes;
    if (next > end) return bad("damaged central directory");
    const rawName = bytes.subarray(at + CENTRAL_BYTES, at + CENTRAL_BYTES + nameBytes);
    const extra = bytes.subarray(at + CENTRAL_BYTES + nameBytes, at + CENTRAL_BYTES + nameBytes + extraBytes);
    const extraProblem = extraFieldProblem(extra);
    if (extraProblem !== undefined) return bad(extraProblem);
    let name: string;
    try {
      name = utf8.decode(rawName);
    } catch {
      return bad("entry name is not UTF-8");
    }
    if (name.includes("\0") || name.includes("\\") || name.startsWith("/") || name.split("/").includes("..")) {
      return bad("unsafe entry name");
    }
    const folded = name.normalize("NFC").toLowerCase().toUpperCase().toLowerCase();
    if (seen.has(folded)) return bad("duplicate entry name");
    seen.add(folded);
    if (localOffset !== expected) return bad(localOffset < expected ? "entries overlap" : "unlisted bytes between entries");
    const entry: ZipEntry = { name, method, crc, compressedSize, size, dataOffset: 0 };
    const local = localData(bytes, view, localOffset, { rawName, extra }, directoryOffset, flags, entry);
    if (typeof local === "string") return bad(local);
    if (local + compressedSize > directoryOffset) return bad("entry data overruns the central directory");
    if (method === STORED && compressedSize !== size) return bad("stored entry sizes differ");
    const descriptor = (flags & DESCRIPTOR) === 0 ? 0 : descriptorBytes(view, local + compressedSize, directoryOffset, entry);
    if (descriptor === undefined) return bad("data descriptor differs from the central directory");
    entries.push({ ...entry, dataOffset: local });
    expected = local + compressedSize + descriptor;
    at = next;
  }
  if (at !== end) return bad("central directory size does not match its entries");
  if (expected !== directoryOffset) return bad("unlisted bytes between entries");
  return { ok: true, entries };
}

/** An entry's content, refused past `maxBytes` (declared or inflated) or when its size or CRC does not match. */
export function readEntry(bytes: Uint8Array, entry: ZipEntry, maxBytes: number): ZipContent {
  if (entry.size > maxBytes) return { ok: false, problem: "too-large" };
  const data = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  let content: Uint8Array;
  if (entry.method === STORED) {
    content = data;
  } else {
    try {
      content = inflateRawSync(data, { maxOutputLength: Math.max(1, maxBytes) });
    } catch (error) {
      return { ok: false, problem: tooLarge(error) ? "too-large" : "damaged" };
    }
  }
  if (content.length !== entry.size || crc32(content) !== entry.crc) return { ok: false, problem: "damaged" };
  return { ok: true, bytes: content };
}

/** Offset of the end record whose comment runs exactly to the end of the file, searching back from the end. */
function endRecord(bytes: Uint8Array, view: DataView): number | undefined {
  const last = bytes.length - EOCD_BYTES;
  for (let at = last; at >= 0 && at >= last - MAX_COMMENT; at -= 1) {
    if (view.getUint32(at, true) === EOCD && at + EOCD_BYTES + view.getUint16(at + 20, true) === bytes.length) return at;
  }
  return undefined;
}

/** Whether an end-record signature other than the one at `end` lies past the directory start. */
function anotherEndRecord(bytes: Uint8Array, view: DataView, from: number, end: number): boolean {
  for (let at = from; at + 4 <= bytes.length; at += 1) {
    if (at !== end && bytes[at] === 0x50 && view.getUint32(at, true) === EOCD) return true;
  }
  return false;
}

/** Length of the data descriptor at `at` (12 or 16 bytes with its signature) when it repeats the directory's values. */
function descriptorBytes(view: DataView, at: number, limit: number, entry: ZipEntry): number | undefined {
  const matches = (from: number): boolean =>
    from + 12 <= limit &&
    view.getUint32(from, true) === entry.crc &&
    view.getUint32(from + 4, true) === entry.compressedSize &&
    view.getUint32(from + 8, true) === entry.size;
  if (at + 4 <= limit && view.getUint32(at, true) === DESCRIPTOR_SIGNATURE && matches(at + 4)) return 16;
  return matches(at) ? 12 : undefined;
}

/** Offset of an entry's data after its local header, or the problem when the header disagrees with the directory. */
function localData(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  central: { readonly rawName: Uint8Array; readonly extra: Uint8Array },
  limit: number,
  flags: number,
  entry: ZipEntry,
): number | string {
  if (offset + LOCAL_BYTES > limit || view.getUint32(offset, true) !== LOCAL) return "damaged local header";
  if ((view.getUint16(offset + 6, true) & ENCRYPTED) !== 0) return "encrypted entries are not supported";
  if (view.getUint16(offset + 6, true) !== flags || view.getUint16(offset + 8, true) !== entry.method) {
    return "local header flags or method differ from the central directory";
  }
  const crc = view.getUint32(offset + 14, true);
  const compressedSize = view.getUint32(offset + 18, true);
  const size = view.getUint32(offset + 22, true);
  const deferred = (flags & DESCRIPTOR) !== 0 && crc === 0 && compressedSize === 0 && size === 0;
  if (!deferred && (crc !== entry.crc || compressedSize !== entry.compressedSize || size !== entry.size)) {
    return "local header sizes or CRC differ from the central directory";
  }
  const nameBytes = view.getUint16(offset + 26, true);
  const extraBytes = view.getUint16(offset + 28, true);
  const start = offset + LOCAL_BYTES;
  if (start + nameBytes + extraBytes > limit) return "damaged local header";
  const name = bytes.subarray(start, start + nameBytes);
  if (!sameBytes(name, central.rawName)) return "local header names another entry";
  const localExtra = bytes.subarray(start + nameBytes, start + nameBytes + extraBytes);
  const problem = extraFieldProblem(localExtra);
  if (problem !== undefined) return problem;
  if (!sameBytes(significant(localExtra), significant(central.extra))) return "local header extra fields differ from the central directory";
  return start + nameBytes + extraBytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** The fields of an extra-field block, in order; undefined when one overruns it. */
function extraFields(extra: Uint8Array): { readonly id: number; readonly bytes: Uint8Array }[] | undefined {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  const fields: { id: number; bytes: Uint8Array }[] = [];
  let at = 0;
  while (at < extra.length) {
    if (at + 4 > extra.length) return undefined;
    const size = view.getUint16(at + 2, true);
    if (at + 4 + size > extra.length) return undefined;
    fields.push({ id: view.getUint16(at, true), bytes: extra.subarray(at, at + 4 + size) });
    at += 4 + size;
  }
  return fields;
}

/** Why an extra-field block is refused: a field that overruns it, or a Unicode Path field. */
function extraFieldProblem(extra: Uint8Array): string | undefined {
  const fields = extraFields(extra);
  if (fields === undefined) return "damaged extra field";
  return fields.some((field) => field.id === UNICODE_PATH) ? "Unicode Path extra fields are not supported" : undefined;
}

/** An extra-field block (already checked by `extraFieldProblem`) without its METADATA_FIELDS. */
function significant(extra: Uint8Array): Uint8Array {
  return Buffer.concat((extraFields(extra) ?? []).filter((field) => !METADATA_FIELDS.has(field.id)).map((field) => field.bytes));
}
