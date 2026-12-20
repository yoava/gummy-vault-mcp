/**
 * The file types `create` may write from bytes (PRD-001.R65): a built-in
 * allowlist that configuration can only narrow, each with its media types,
 * its signature (PRD-001.R50 at upload) and any deeper content check.
 */

/** A deeper check of the whole file, past its signature. */
export type DeepCheck = "pdf" | "ooxml" | "odf" | "svg";

export interface UploadType {
  /** Media types `types` may map the extension to; any other mapping makes it not uploadable. */
  readonly mediaTypes: readonly string[];
  /** True when the bytes start as this type must; absent for text, which must be valid UTF-8 instead. */
  readonly signature?: (bytes: Uint8Array) => boolean;
  /** The content must be valid UTF-8. */
  readonly text?: true;
  readonly deep?: DeepCheck;
  /** For OOXML: the main part's content type, which the package must declare. For ODF: the `mimetype` entry. */
  readonly main?: string;
}

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

function at(bytes: Uint8Array, offset: number, expected: Uint8Array): boolean {
  if (bytes.length < offset + expected.length) return false;
  return expected.every((byte, i) => bytes[offset + i] === byte);
}

const starts =
  (...prefixes: (string | readonly number[])[]) =>
  (bytes: Uint8Array): boolean =>
    prefixes.some((prefix) => at(bytes, 0, typeof prefix === "string" ? ascii(prefix) : Uint8Array.from(prefix)));

/** RIFF container of the given form type. */
const riff =
  (form: string) =>
  (bytes: Uint8Array): boolean =>
    at(bytes, 0, ascii("RIFF")) && at(bytes, 8, ascii(form));

/** ISO base media file: an `ftyp` box first, its major or a compatible brand in `brands` when given. */
function isoMedia(brands?: readonly string[]) {
  return (bytes: Uint8Array): boolean => {
    if (!at(bytes, 4, ascii("ftyp"))) return false;
    if (brands === undefined) return true;
    const size = ((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);
    if (size < 16 || size > bytes.length) return false;
    const decode = (offset: number): string => String.fromCharCode(...bytes.subarray(offset, offset + 4));
    const found = [decode(8)];
    for (let offset = 16; offset + 4 <= size; offset += 4) found.push(decode(offset));
    return found.some((brand) => brands.includes(brand));
  };
}

const PNG = starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = starts([0xff, 0xd8, 0xff]);
const ZIP = starts("PK\x03\x04");
const MP3 = (bytes: Uint8Array): boolean =>
  starts("ID3")(bytes) || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0);
/** QuickTime: an `ftyp` box, or a classic first atom. */
const MOV = (bytes: Uint8Array): boolean => ["ftyp", "moov", "mdat", "wide", "free", "skip"].some((atom) => at(bytes, 4, ascii(atom)));

const OOXML = "application/vnd.openxmlformats-officedocument.";
const ODF = "application/vnd.oasis.opendocument.";

/** Every extension `create` may write from bytes, before configuration narrows it. */
export const UPLOAD_TYPES: Readonly<Record<string, UploadType>> = {
  png: { mediaTypes: ["image/png"], signature: PNG },
  jpg: { mediaTypes: ["image/jpeg"], signature: JPEG },
  jpeg: { mediaTypes: ["image/jpeg"], signature: JPEG },
  gif: { mediaTypes: ["image/gif"], signature: starts("GIF87a", "GIF89a") },
  webp: { mediaTypes: ["image/webp"], signature: riff("WEBP") },
  avif: { mediaTypes: ["image/avif"], signature: isoMedia(["avif", "avis"]) },
  heic: { mediaTypes: ["image/heic", "image/heif"], signature: isoMedia(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"]) },
  bmp: { mediaTypes: ["image/bmp"], signature: starts("BM") },
  tiff: { mediaTypes: ["image/tiff"], signature: starts("II*\x00", "MM\x00*") },
  pdf: { mediaTypes: ["application/pdf"], signature: starts("%PDF-"), deep: "pdf" },
  docx: {
    mediaTypes: [`${OOXML}wordprocessingml.document`],
    signature: ZIP,
    deep: "ooxml",
    main: `${OOXML}wordprocessingml.document.main+xml`,
  },
  xlsx: {
    mediaTypes: [`${OOXML}spreadsheetml.sheet`],
    signature: ZIP,
    deep: "ooxml",
    main: `${OOXML}spreadsheetml.sheet.main+xml`,
  },
  pptx: {
    mediaTypes: [`${OOXML}presentationml.presentation`],
    signature: ZIP,
    deep: "ooxml",
    main: `${OOXML}presentationml.presentation.main+xml`,
  },
  odt: { mediaTypes: [`${ODF}text`], signature: ZIP, deep: "odf", main: `${ODF}text` },
  ods: { mediaTypes: [`${ODF}spreadsheet`], signature: ZIP, deep: "odf", main: `${ODF}spreadsheet` },
  odp: { mediaTypes: [`${ODF}presentation`], signature: ZIP, deep: "odf", main: `${ODF}presentation` },
  mp3: { mediaTypes: ["audio/mpeg"], signature: MP3 },
  m4a: { mediaTypes: ["audio/mp4", "audio/x-m4a"], signature: isoMedia() },
  wav: { mediaTypes: ["audio/wav", "audio/x-wav", "audio/vnd.wave"], signature: riff("WAVE") },
  ogg: { mediaTypes: ["audio/ogg"], signature: starts("OggS") },
  flac: { mediaTypes: ["audio/flac", "audio/x-flac"], signature: starts("fLaC") },
  mp4: { mediaTypes: ["video/mp4"], signature: isoMedia() },
  mov: { mediaTypes: ["video/quicktime"], signature: MOV },
  webm: { mediaTypes: ["video/webm"], signature: starts([0x1a, 0x45, 0xdf, 0xa3]) },
  // Stored and returned as data only: the server never serves a page, so it never renders them.
  svg: { mediaTypes: ["image/svg+xml"], text: true, deep: "svg" },
  html: { mediaTypes: ["text/html"], text: true },
  htm: { mediaTypes: ["text/html"], text: true },
  css: { mediaTypes: ["text/css"], text: true },
};

/**
 * Extensions no write produces, whatever `types` or `uploadTypes` say: a
 * create from content or bytes, an edit, or a move target. Scripts,
 * shortcuts, macro-enabled, add-in and legacy binary Office files,
 * executables, installers, and archives or disk images, which can carry
 * any of them. Configuration naming one in `uploadTypes` is refused with
 * this reason.
 */
export const NEVER_WRITE: readonly string[] = [
  "svgz",
  "xhtml",
  "mht",
  "mhtml",
  "js",
  "mjs",
  "cjs",
  "docm",
  "xlsm",
  "pptm",
  "dotm",
  "xltm",
  "potm",
  "zip",
  "7z",
  "rar",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "exe",
  "dll",
  "msi",
  "app",
  "dmg",
  "pkg",
  "sh",
  "bat",
  "cmd",
  "ps1",
  "jar",
  "py",
  "rb",
  "scpt",
  "command",
  "vbs",
  "vbe",
  "jse",
  "wsf",
  "wsh",
  "hta",
  "scr",
  "com",
  "pif",
  "cpl",
  "msc",
  "lnk",
  "url",
  "reg",
  "inf",
  "psm1",
  "applescript",
  "workflow",
  "terminal",
  "bash",
  "zsh",
  "fish",
  "pl",
  "php",
  "xlsb",
  "xlam",
  "ppam",
  "ppsm",
  "sldm",
  "xla",
  "doc",
  "xls",
  "ppt",
  "dot",
  "xlt",
  "pot",
  "cab",
  "iso",
  "img",
  "zst",
  "lz",
  "xar",
  "apk",
  "deb",
  "rpm",
  "whl",
  "msix",
  "appx",
];

/**
 * macOS bundle extensions that make a folder run as code: no write makes a
 * folder (a segment before the last, or a moved folder) ending in one.
 * Other folder names pass, as a folder never runs as a file of its type.
 */
export const CODE_BUNDLES: readonly string[] = ["app", "workflow", "action", "bundle", "plugin", "kext", "prefpane", "saver", "qlgenerator", "framework", "scptd", "mpkg", "pkg", "xpc", "appex"];

/**
 * The extensions `create` may write from bytes: the allowlisted ones that
 * `types` maps to one of their media types, narrowed to `uploadTypes` when
 * the configuration sets it.
 */
export function uploadExtensions(
  types: Readonly<Record<string, string>>,
  uploadTypes: readonly string[] | undefined,
): ReadonlySet<string> {
  const allowed = Object.keys(UPLOAD_TYPES).filter((extension) => uploadProblem(types, extension) === undefined);
  return new Set(uploadTypes === undefined ? allowed : allowed.filter((extension) => uploadTypes.includes(extension)));
}

/** Why `uploadTypes` may not name an extension, or undefined when it may. */
export function uploadProblem(types: Readonly<Record<string, string>>, extension: string): string | undefined {
  if (NEVER_WRITE.includes(extension)) return "is never uploadable: it can run or carry other files";
  const type = Object.hasOwn(UPLOAD_TYPES, extension) ? UPLOAD_TYPES[extension] : undefined;
  if (type === undefined) return "is not an uploadable type";
  const mediaType = Object.hasOwn(types, extension) ? types[extension] : undefined;
  if (mediaType === undefined) return "must also be listed in types";
  return type.mediaTypes.includes(mediaType) ? undefined : `must be mapped in types to ${type.mediaTypes.join(" or ")}`;
}
