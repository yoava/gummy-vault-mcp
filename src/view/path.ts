import { skeleton } from "./fold.js";

/** Longest vault path, in UTF-8 bytes of its NFC form. */
export const MAX_PATH_BYTES = 4096;
/** Most segments a vault path holds: bounds the descriptors a walk holds and the folders one write makes (TASK-026). */
export const MAX_DEPTH = 32;
// Control characters and backslash never name a vault path.
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001f\u007f\\]/u;

/**
 * Parses a caller path into a root-relative rel: well-formed Unicode, NFC,
 * "/"-separated, no segment that is, or whose skeleton is, empty, "." or
 * "..", at most 4096 bytes in NFC and MAX_DEPTH segments. Undefined when
 * invalid. A lone surrogate is refused: the filesystem would store it as
 * U+FFFD, a different name from the one authorized.
 */
export function parseRel(input: unknown): string | undefined {
  const rel = parsePath(input);
  return rel !== undefined && rel.split("/").length <= MAX_DEPTH ? rel : undefined;
}

/** `parseRel` without the depth bound: for a path the server makes but never serves, such as a delete's `.trash/` path. */
export function parsePath(input: unknown): string | undefined {
  if (typeof input !== "string" || input === "" || !input.isWellFormed()) return undefined;
  // A cheap guard before normalizing; the bound itself holds for the NFC form, which may be longer.
  if (Buffer.byteLength(input, "utf8") > MAX_PATH_BYTES) return undefined;
  const rel = input.normalize("NFC");
  if (Buffer.byteLength(rel, "utf8") > MAX_PATH_BYTES) return undefined;
  if (FORBIDDEN.test(rel)) return undefined;
  for (const segment of rel.split("/")) {
    if (isNoName(segment) || isNoName(skeleton(segment))) return undefined;
  }
  return rel;
}

/** True for "", "." or "..": a segment that names no entry of its folder. */
export function isNoName(segment: string): boolean {
  return segment === "" || segment === "." || segment === "..";
}

/**
 * True for a dot name (R55): one starting with "." as written or as a
 * casefold folder compares it, so `\u200B.obsidian` is a dot name too.
 */
export function isDotName(segment: string): boolean {
  return segment.startsWith(".") || skeleton(segment).startsWith(".");
}

/**
 * Parses an optional folder argument: absent or "" is the root (""), one
 * trailing "/" is allowed. Undefined when invalid.
 */
export function parseFolder(input: unknown): string | undefined {
  if (input === undefined || input === "") return "";
  if (typeof input !== "string") return undefined;
  return parseRel(input.endsWith("/") ? input.slice(0, -1) : input);
}

/** Bidirectional controls, which make a name read other than it is (an `.exe` shown as `.txt`). */
const BIDI = /\p{Bidi_Control}/u;

/** True when a path holds a bidirectional control character; no write may create such a name. */
export function hasBidiControl(rel: string): boolean {
  return BIDI.test(rel);
}

/** True when `rel` is `folder` itself or lies beneath it; the root ("") holds every path. */
export function within(folder: string, rel: string): boolean {
  return folder === "" || rel === folder || rel.startsWith(`${folder}/`);
}

/** Code-unit order: deterministic and locale-free. */
export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
