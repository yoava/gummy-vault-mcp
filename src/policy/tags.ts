/** The shape of a tag, shared by the facts that read tags and the selectors that name them (ADR-003). */
import { fold } from "../view/fold.js";

// One character class, so no tag character matches two ways (U+FE0F is a mark); the zero-width joiner only joins emoji.
const TAG_CHAR = String.raw`[\p{L}\p{N}\p{M}\p{Extended_Pictographic}_\-/\u200D]`;

/** A "#" and the tag characters after it; whether it starts a tag is the body scanner's call (`markdown-tags.ts`). */
export const HASH_TAG = new RegExp(String.raw`#(${TAG_CHAR}+)`, "gu");

const TAG_BODY = new RegExp(String.raw`^${TAG_CHAR}+$`, "u");

/**
 * Combining marks in a row beyond which a tag is not folded: NFC reorders
 * a run of marks in time quadratic in its length. 30 is the stream-safe
 * bound of UAX #15; every character with a nonzero combining class is a
 * mark (checked over all code points, Node 26.15.0).
 */
export const MAX_MARK_RUN = 30;
const LONG_MARK_RUN = new RegExp(String.raw`\p{M}{${String(MAX_MARK_RUN + 1)}}`, "u");

/** True when `text` holds more than MAX_MARK_RUN combining marks in a row, too costly to fold (TASK-009 AC-6). */
export function costlyToFold(text: string): boolean {
  return LONG_MARK_RUN.test(text);
}

/** Folds a tag and strips its leading "#"s; empty when nothing remains. */
export function normalizeTag(raw: string): string[] {
  const tag = fold(raw.replace(/^#+/u, ""));
  return tag === "" ? [] : [tag];
}

/** True when `body` (without "#") is one tag the facts can hold: no comma, space or other character they strip or split on. */
export function isTagBody(body: string): boolean {
  return TAG_BODY.test(body);
}

const UNSURE_CHAR = /[\u2000-\u206F\u2E00-\u2E7F]/u;

/** ASCII digits only: never a tag (Obsidian Help, Tags: "#1984 isn't a valid tag"). */
export function isDigits(body: string): boolean {
  return /^[0-9]+$/u.test(body);
}

/**
 * True when every viewer reads `body` as one whole tag: tag characters
 * only, not numerals only, and no character some readers end a tag at
 * (TASK-009).
 */
export function isSureTagBody(body: string): boolean {
  return isTagBody(body) && !/^\p{N}+$/u.test(body) && !UNSURE_CHAR.test(body);
}

/**
 * The part of `body` before its first general or supplemental punctuation
 * character (U+2000-206F, U+2E00-2E7F, holding the zero-width joiner, "‼"
 * and "ⸯ"), where some readers end a tag; undefined when there is none.
 */
export function unsurePrefix(body: string): string | undefined {
  const at = body.search(UNSURE_CHAR);
  return at < 0 ? undefined : body.slice(0, at);
}
