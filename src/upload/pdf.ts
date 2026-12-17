import { inflateSync } from "node:zlib";
import { tooLarge, type Refusal } from "./refusal.js";

/** Most streams one PDF may hold to be checked. */
export const MAX_STREAMS = 50_000;
/** Most zlib layers unwrapped from one stream. */
const MAX_LAYERS = 4;
/** Longest decoded name compared; every refused name is shorter. */
const MAX_NAME = 32;

const javascript: Refusal = { code: "pdf-javascript", message: "pdf contains JavaScript" };
const embedded: Refusal = { code: "pdf-embedded-file", message: "pdf contains embedded files" };

/** Names whose presence refuses a PDF, with the reason the caller sees. */
const ACTIVE: ReadonlyMap<string, Refusal> = new Map([
  ["JavaScript", javascript],
  ["JS", javascript],
  ["Launch", { code: "pdf-launch", message: "pdf contains a launch action" }],
  ["EmbeddedFile", embedded],
  ["EmbeddedFiles", embedded],
  ["RichMedia", { code: "pdf-rich-media", message: "pdf contains rich media" }],
  ["XFA", { code: "pdf-xfa", message: "pdf contains an XFA form" }],
]);

/** Names that hide content from this check: encryption, and filters other than Flate and image codecs. */
const OPAQUE: ReadonlyMap<string, Refusal> = new Map([
  ["Encrypt", { code: "pdf-encrypted", message: "pdf is encrypted, so it cannot be checked" }],
  ...["ASCIIHexDecode", "ASCII85Decode", "LZWDecode", "RunLengthDecode", "Crypt"].map(
    (name): [string, Refusal] => [name, { code: "pdf-filter", message: `pdf uses the ${name} filter, which cannot be checked` }],
  ),
]);

const OVER_LIMIT: Refusal = { code: "pdf-inflate-limit", message: "pdf expands past the check limit" };
const DAMAGED: Refusal = { code: "pdf-damaged", message: "pdf has a damaged compressed stream" };
const STREAM = Buffer.from("stream", "latin1");
const END_STREAM = Buffer.from("endstream", "latin1");

/**
 * Heuristic, not antivirus: refuses a PDF whose raw bytes, or any
 * zlib-compressed stream inflated with node:zlib, name an active feature
 * (ACTIVE), and one whose raw bytes name encryption or a filter this check
 * cannot decode (OPAQUE). A stream that starts as zlib must inflate.
 * Bounded: inflated output totals at most `inflateBytes`, past which it
 * refuses, over at most MAX_STREAMS streams; one pass over the raw bytes
 * and one over the inflated ones.
 */
export function checkPdf(bytes: Uint8Array, inflateBytes: number): Refusal | undefined {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = scanNames(raw, true);
  if (found !== undefined) return found;
  let budget = inflateBytes;
  let streams = 0;
  let at = 0;
  for (;;) {
    const start = nextStream(raw, at);
    if (start === undefined) return undefined;
    streams += 1;
    if (streams > MAX_STREAMS) return { code: "pdf-streams", message: "pdf has too many streams to check" };
    const close = raw.indexOf(END_STREAM, start);
    let layer: Buffer = raw.subarray(start, close === -1 ? raw.length : close);
    for (let depth = 0; depth < MAX_LAYERS && isZlib(layer); depth += 1) {
      if (budget <= 0) return OVER_LIMIT;
      try {
        layer = inflateSync(layer, { maxOutputLength: budget });
      } catch (error) {
        return tooLarge(error) ? OVER_LIMIT : DAMAGED;
      }
      budget -= layer.length;
      const inside = scanNames(layer, false);
      if (inside !== undefined) return inside;
    }
    if (close === -1) return undefined;
    at = close + END_STREAM.length;
  }
}

/** Where the data after the next `stream` keyword and its end of line starts, skipping `endstream`. */
function nextStream(raw: Buffer, from: number): number | undefined {
  let at = raw.indexOf(STREAM, from);
  while (at !== -1) {
    const after = at + STREAM.length;
    const ended = at >= 3 && raw.toString("latin1", at - 3, at) === "end";
    if (!ended) {
      if (raw[after] === 0x0d && raw[after + 1] === 0x0a) return after + 2;
      if (raw[after] === 0x0a || raw[after] === 0x0d) return after + 1;
    }
    at = raw.indexOf(STREAM, after);
  }
  return undefined;
}

/** A zlib header: deflate method, window at most 32 KiB, check bits valid. */
function isZlib(data: Uint8Array): boolean {
  const cmf = data[0];
  const flg = data[1];
  if (cmf === undefined || flg === undefined) return false;
  return (cmf & 0x0f) === 8 && cmf >> 4 <= 7 && ((cmf << 8) | flg) % 31 === 0;
}

/** PDF white space (NUL, HT, LF, FF, CR, SP) and delimiters ( ) < > [ ] { } / % end a name. */
const DELIMITERS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

/** The first refused name in `data`, `#xx` escapes decoded; OPAQUE names only when `raw`. */
function scanNames(data: Uint8Array, raw: boolean): Refusal | undefined {
  let i = 0;
  while (i < data.length) {
    if (data[i] !== 0x2f) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < data.length && !DELIMITERS.has(data[j] ?? 0)) j += 1;
    // An escaped character takes three bytes, so a longer name cannot decode to a refused one.
    if (j - i - 1 <= MAX_NAME * 3) {
      const name = decodeName(data.subarray(i + 1, j));
      const refusal = ACTIVE.get(name) ?? (raw ? OPAQUE.get(name) : undefined);
      if (refusal !== undefined) return refusal;
    }
    i = j;
  }
  return undefined;
}

const HEX = /^[0-9a-fA-F]{2}$/u;

/** A name's characters with `#xx` hex escapes decoded. */
function decodeName(bytes: Uint8Array): string {
  let name = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    const hex = byte === 0x23 ? String.fromCharCode(bytes[i + 1] ?? 0, bytes[i + 2] ?? 0) : "";
    if (HEX.test(hex)) {
      name += String.fromCharCode(Number.parseInt(hex, 16));
      i += 2;
    } else {
      name += String.fromCharCode(byte);
    }
  }
  return name;
}
