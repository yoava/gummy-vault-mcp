import type { Refusal } from "./refusal.js";
import type { UploadType } from "./types.js";
import { listZip, readEntry, type ZipEntry } from "./zip.js";

/** Largest `[Content_Types].xml` read. */
const MAX_CONTENT_TYPES_BYTES = 1024 * 1024;
/** Largest ODF `mimetype` entry read. */
const MAX_MIMETYPE_BYTES = 256;
/** Extensions of embedded objects that can run, OLE objects (`.bin`) included. */
const RUNNABLE = new Set([
  "bin",
  "exe",
  "dll",
  "com",
  "scr",
  "pif",
  "cpl",
  "msi",
  "bat",
  "cmd",
  "ps1",
  "vbs",
  "vbe",
  "js",
  "jse",
  "wsf",
  "wsh",
  "hta",
  "jar",
  "sh",
  "lnk",
]);
/** OOXML part folders whose `vba*.bin` parts hold macros. */
const OOXML_PARTS = new Set(["word", "xl", "ppt"]);
/** ODF folders holding Basic or other script macros. */
const ODF_SCRIPTS = new Set(["basic", "scripts"]);

/**
 * Checks an OOXML (docx, xlsx, pptx) or OpenDocument (odt, ods, odp)
 * package: a well-formed ZIP (see `listZip`), no macro, ActiveX or
 * runnable embedded part, and the main part its extension promises
 * (`[Content_Types].xml` declaring it, without macro-enabled types, or a
 * `mimetype` entry naming it).
 */
export function checkOffice(bytes: Uint8Array, extension: string, type: UploadType): Refusal | undefined {
  const listing = listZip(bytes);
  if (!listing.ok) return { code: "malformed-package", message: `${extension} is not a well-formed package: ${listing.problem}` };
  const { entries } = listing;
  for (const { name } of entries) {
    const active = activePart(name.toLowerCase().split("/"), type.deep === "odf");
    if (active !== undefined) return { code: active.code, message: `${extension} ${active.message}` };
  }
  return type.deep === "odf" ? checkMimetype(bytes, extension, type, entries) : checkContentTypes(bytes, extension, type, entries);
}

/** The macro, ActiveX or runnable part a lowercased entry path is, if any; the message omits the extension. */
function activePart(segments: readonly string[], odf: boolean): Refusal | undefined {
  const base = segments.at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot === -1 ? "" : base.slice(dot + 1);
  const top = segments[0] ?? "";
  if (base === "vbaproject.bin" || (OOXML_PARTS.has(top) && base.startsWith("vba") && ext === "bin")) {
    return { code: "macro", message: "contains a VBA macro project" };
  }
  if (odf && segments.length > 1 && ODF_SCRIPTS.has(top)) return { code: "macro", message: "contains macros" };
  if (segments.includes("activex")) return { code: "activex", message: "contains ActiveX controls" };
  if (segments.slice(0, -1).includes("embeddings") && RUNNABLE.has(ext)) {
    return { code: "embedded-executable", message: "embeds an executable or OLE object" };
  }
  return undefined;
}

function checkContentTypes(bytes: Uint8Array, extension: string, type: UploadType, entries: readonly ZipEntry[]): Refusal | undefined {
  const text = entryText(bytes, entries, "[Content_Types].xml", MAX_CONTENT_TYPES_BYTES);
  if (typeof text !== "string") return { code: "malformed-package", message: `${extension} ${text.missing ? "has no [Content_Types].xml" : "has an unreadable [Content_Types].xml"}` };
  const folded = text.toLowerCase();
  if (folded.includes("macroenabled") || folded.includes("vbaproject")) {
    return { code: "macro", message: `${extension} declares macro-enabled content` };
  }
  if (folded.includes("activex")) return { code: "activex", message: `${extension} contains ActiveX controls` };
  if (type.main === undefined || !folded.includes(type.main.toLowerCase())) {
    return { code: "wrong-kind", message: `${extension} does not declare a ${extension} main part` };
  }
  return undefined;
}

function checkMimetype(bytes: Uint8Array, extension: string, type: UploadType, entries: readonly ZipEntry[]): Refusal | undefined {
  const text = entryText(bytes, entries, "mimetype", MAX_MIMETYPE_BYTES);
  if (typeof text !== "string") return { code: "malformed-package", message: `${extension} ${text.missing ? "has no mimetype entry" : "has an unreadable mimetype entry"}` };
  if (text !== type.main) return { code: "wrong-kind", message: `${extension} mimetype entry does not name a ${extension} document` };
  return undefined;
}

/** An entry's UTF-8 text by exact name, or why there is none. */
function entryText(
  bytes: Uint8Array,
  entries: readonly ZipEntry[],
  name: string,
  maxBytes: number,
): string | { readonly missing: boolean } {
  const entry = entries.find((e) => e.name === name);
  if (entry === undefined) return { missing: true };
  const content = readEntry(bytes, entry, maxBytes);
  if (!content.ok) return { missing: false };
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content.bytes);
  } catch {
    return { missing: false };
  }
}
