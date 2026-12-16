/** The shape of a tag, shared by the facts that read tags and the selectors that name them (ADR-003). */
import { fold } from "../view/fold.js";

// The zero-width joiner and variation selector 16 only join emoji.
const TAG_CHAR = String.raw`(?:[\p{L}\p{N}\p{M}\p{Extended_Pictographic}_\-/]|‍|️)`;

/**
 * An inline tag: "#" not preceded by a letter, digit, "_", "/", "#" or "&",
 * then tag characters. So "**#a**" and "(#a)" are tags; "x#y", "&#123;",
 * "##a" and a "# heading" are not.
 */
export const INLINE_TAG = new RegExp(String.raw`(?<![\p{L}\p{N}_/#&])#(${TAG_CHAR}+)`, "gu");

const TAG_BODY = new RegExp(String.raw`^${TAG_CHAR}+$`, "u");

/** Folds a tag and strips its leading "#"s; empty when nothing remains. */
export function normalizeTag(raw: string): string[] {
  const tag = fold(raw.replace(/^#+/u, ""));
  return tag === "" ? [] : [tag];
}

/** True when `body` (without "#") is one tag the facts can hold: no comma, space or other character they strip or split on. */
export function isTagBody(body: string): boolean {
  return TAG_BODY.test(body);
}
