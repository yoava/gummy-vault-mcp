import { inflateSync } from "node:zlib";
import { decodeName, isRegular, parseObject, skipSpace, type PdfDict, type PdfValue, type Work } from "./pdf-object.js";
import { unpredict } from "./predictor.js";
import { tooLarge, type Refusal } from "./refusal.js";

/** Most object and cross-reference streams one PDF may hold to be checked. */
export const MAX_STREAMS = 50_000;
/** Most Flate filters one object or cross-reference stream may chain. */
const MAX_LAYERS = 4;
/** Longest decoded name compared; every refused name is shorter. */
const MAX_NAME = 32;

const javascript: Refusal = { code: "pdf-javascript", message: "pdf contains JavaScript" };
const embedded: Refusal = { code: "pdf-embedded-file", message: "pdf contains embedded files" };
const remote: Refusal = { code: "pdf-remote-goto", message: "pdf contains a go-to action to another file" };
const JAVASCRIPT_URI: Refusal = { code: "pdf-javascript-uri", message: "pdf contains a javascript: link" };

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
/** Characters the parser may examine per character of the file and of the inflate budget. */
const WORK_FACTOR = 4;

const FLATE = new Set(["FlateDecode", "Fl"]);
/** Stream types whose decoded bytes a reader parses into objects or offsets. */
const CONTAINERS = new Set(["ObjStm", "XRef"]);
/** An object header `N G obj`, white space or comments between its tokens. */
const OBJECT_HEADER = /(\d{1,10})(?:[\0\t\n\f\r ]|%[^\r\n%]*)+(\d{1,5})(?:[\0\t\n\f\r ]|%[^\r\n%]*)+obj(?![^\0\t\n\f\r ()<>[\]{}/%])/gu;
/** White space and control characters a URL parser drops from a scheme. */
const URL_NOISE = /[\0-\x20]/gu;

interface Budget {
  remaining: number;
}

/**
 * Heuristic, not antivirus. Dictionaries live in the file body or in
 * object streams, so this refuses a PDF whose raw bytes, or any decoded
 * object or cross-reference stream, name an active feature (ACTIVE, names
 * with `#xx` escapes decoded) or a `/URI` to `javascript:`, and one whose
 * raw bytes name `/Encrypt`. An object or cross-reference stream must
 * decode completely: Flate only (at most MAX_LAYERS), each with no
 * `/DecodeParms` or a PNG predictor, which is undone. Other streams
 * (content, images) are not decoded; a dictionary followed by `stream`
 * that no object header claims, or two claim, refuses. Bounded: inflated
 * output totals at most `inflateBytes` over at most MAX_STREAMS such
 * streams, and parsing examines at most WORK_FACTOR characters per byte
 * of file and inflate budget.
 */
export function checkPdf(bytes: Uint8Array, inflateBytes: number): Refusal | undefined {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const work: Work = { remaining: WORK_FACTOR * (text.length + inflateBytes) };
  const refusal = checkText(text, inflateBytes, work);
  return work.remaining < 0 ? COMPLEX : refusal;
}

function checkText(text: string, inflateBytes: number, work: Work): Refusal | undefined {
  const uris = new Set<string>();
  const found = scanNames(text, true, uris, work);
  if (found !== undefined) return found;
  const index = indexObjects(text, work);
  const budget: Budget = { remaining: inflateBytes };
  const compressed = new Map<string, Located[]>();
  let streams = 0;
  for (let at = text.indexOf("stream"); at !== -1; at = text.indexOf("stream", at + 1)) {
    if (!isStreamKeyword(text, at)) continue;
    const owner = index.owners.get(at);
    // A dictionary then `stream` no object header claims, or two claim, is a stream this check cannot place.
    if (owner === null || (owner === undefined && index.dictionaryBefore.has(at))) return MALFORMED;
    if (owner === undefined || !isContainer(owner)) continue;
    streams += 1;
    if (streams > MAX_STREAMS) return { code: "pdf-streams", message: "pdf has too many object streams to check" };
    const start = dataStart(text, at + "stream".length);
    if (start === undefined) return MALFORMED;
    const data = Buffer.from(text.slice(start, dataEnd(text, start, owner)), "latin1");
    const decoded = decodeContainer(data, owner, budget);
    if (!Buffer.isBuffer(decoded)) return decoded;
    const content = decoded.toString("latin1");
    const inside = scanNames(content, false, uris, work);
    if (inside !== undefined) return inside;
    indexObjectStream(content, owner, compressed);
  }
  return resolveUris(uris, index.objects, compressed, work);
}

/** Where an object's value starts: in the file body, or in an object stream's decoded content. */
interface Located {
  readonly text: string;
  readonly at: number;
}

interface ObjectIndex {
  /** Every definition of each object, `"N G"`, in the file body. */
  readonly objects: ReadonlyMap<string, readonly Located[]>;
  /** Each `stream` keyword an object's dictionary directly precedes: the dictionary, or null when two objects claim it. */
  readonly owners: ReadonlyMap<number, PdfDict | null>;
  /** Each `stream` keyword a `>>` directly precedes, past white space and comments. */
  readonly dictionaryBefore: ReadonlySet<number>;
}

/**
 * Parses the object after every `N G obj` header in the text, wherever it
 * sits (a stream hidden in another stream's data for a reader trusting
 * `/Length` is found too), and notes which `stream` keyword each
 * dictionary directly precedes.
 */
function indexObjects(text: string, work: Work): ObjectIndex {
  const objects = new Map<string, Located[]>();
  const owners = new Map<number, PdfDict | null>();
  for (const match of text.matchAll(OBJECT_HEADER)) {
    if (work.remaining < 0) break;
    if (isRegular(text.charCodeAt(match.index - 1))) continue;
    const at = match.index + match[0].length;
    const key = `${String(Number(match[1]))} ${String(Number(match[2]))}`;
    append(objects, key, { text, at });
    const parsed = parseObject(text, at, work);
    if (parsed?.value.kind !== "dict") continue;
    const keyword = skipSpace(text, parsed.end, work);
    if (isStreamKeyword(text, keyword)) owners.set(keyword, owners.has(keyword) ? null : parsed.value);
  }
  const dictionaryBefore = new Set<number>();
  for (let at = text.indexOf(">>"); at !== -1 && work.remaining >= 0; at = text.indexOf(">>", at + 1)) {
    const keyword = skipSpace(text, at + 2, work);
    if (isStreamKeyword(text, keyword)) dictionaryBefore.add(keyword);
  }
  return { objects, owners, dictionaryBefore };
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

/** Where stream data ends: at a direct `/Length` when `endstream` follows it, else at the next `endstream`. */
function dataEnd(text: string, start: number, dict: PdfDict): number {
  const length = dict.entries.get("Length");
  if (length?.kind === "number" && Number.isInteger(length.value) && length.value >= 0 && /^[\0\t\n\f\r ]*endstream/u.test(text.slice(start + length.value, start + length.value + 16))) {
    return start + length.value;
  }
  const close = text.indexOf("endstream", start);
  return close === -1 ? text.length : close;
}

/** Records where each object of a decoded object stream starts, from its `/N` pairs of number and offset past `/First`. */
function indexObjectStream(content: string, dict: PdfDict, into: Map<string, Located[]>): void {
  const count = dict.entries.get("N");
  const first = dict.entries.get("First");
  if (count?.kind !== "number" || first?.kind !== "number") return;
  const numbers = content.slice(0, first.value).trim().split(/[\0\t\n\f\r ]+/u).map(Number);
  for (let k = 0; k < count.value && 2 * k + 1 < numbers.length; k += 1) {
    const number = numbers[2 * k] ?? Number.NaN;
    const offset = numbers[2 * k + 1] ?? Number.NaN;
    if (!Number.isInteger(number) || !Number.isInteger(offset)) continue;
    const key = `${String(number)} 0`;
    append(into, key, { text: content, at: first.value + offset });
  }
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
 * names ObjStm or XRef or is not one plain name, or a `/First` key makes it
 * an object stream for a reader that follows the cross-reference table.
 */
function isContainer(dict: PdfDict): boolean {
  if (dict.entries.has("First")) return true;
  const type = dict.entries.get("Type");
  if (type === undefined) return false;
  return dict.conflicts.has("Type") || type.kind !== "name" || CONTAINERS.has(type.name);
}

/** An object or cross-reference stream's data decoded completely, or the refusal. */
function decodeContainer(data: Buffer, dict: PdfDict, budget: Budget): Buffer | Refusal {
  // `/F` and `/DP` are abbreviations some readers accept for the filter and its parameters.
  if (dict.conflicts.has("Filter") || dict.conflicts.has("DecodeParms") || dict.entries.has("F") || dict.entries.has("DP")) return UNDECODABLE;
  const filters = filterNames(dict.entries.get("Filter"));
  const parms = filters === undefined ? undefined : decodeParms(dict.entries.get("DecodeParms"), dict.entries.get("Filter")?.kind === "array" ? filters.length : undefined);
  if (filters === undefined || parms === undefined || !filters.every((filter) => FLATE.has(filter))) return UNDECODABLE;
  if (filters.length > MAX_LAYERS) return DEEP;
  let layer = data;
  for (const parm of parms) {
    if (!isZlib(layer)) return UNDECODABLE;
    if (budget.remaining <= 0) return OVER_LIMIT;
    let inflated: Buffer;
    try {
      inflated = inflateSync(layer, { maxOutputLength: budget.remaining });
    } catch (error) {
      return tooLarge(error) ? OVER_LIMIT : DAMAGED;
    }
    budget.remaining -= inflated.length;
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
  if (arrayLength === undefined) return value.kind === "dict" ? [value] : undefined;
  return value.kind === "array" && value.items.length === arrayLength ? value.items : undefined;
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
function scanNames(text: string, raw: boolean, uris: Set<string>, work: Work): Refusal | undefined {
  let i = text.indexOf("/");
  while (i !== -1) {
    let j = i + 1;
    while (j < text.length && isRegular(text.charCodeAt(j))) j += 1;
    // An escaped character takes three bytes, so a longer name cannot decode to a refused one.
    if (j - i - 1 <= MAX_NAME * 3) {
      const name = decodeName(text.slice(i + 1, j));
      const refusal = ACTIVE.get(name) ?? (raw && name === "Encrypt" ? ENCRYPTED : undefined) ?? (name === "URI" ? uriValue(text, j, uris, work) : undefined);
      if (refusal !== undefined) return refusal;
    }
    i = text.indexOf("/", j);
  }
  return undefined;
}

/** Refuses a `/URI` string starting `javascript:`; records an indirect one in `uris`. */
function uriValue(text: string, at: number, uris: Set<string>, work: Work): Refusal | undefined {
  const value = parseObject(text, at, work)?.value;
  if (value?.kind === "ref") uris.add(value.key);
  return value?.kind === "string" && isJavascript(value.value) ? JAVASCRIPT_URI : undefined;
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
