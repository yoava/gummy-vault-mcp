/** The shape of a tag, shared by the facts that read tags and the selectors that name them (ADR-003). */
import { fold, looseFold } from "../view/fold.js";

// The zero-width joiner and variation selector 16 only join emoji.
const TAG_CHAR = String.raw`(?:[\p{L}\p{N}\p{M}\p{Extended_Pictographic}_\-/]|‍|️)`;

/**
 * An inline tag: "#" not preceded by a letter, digit, "_", "/", "#" or "&",
 * then tag characters. So "**#a**" and "(#a)" are tags; "x#y", "&#123;",
 * "##a" and a "# heading" are not.
 */
export const INLINE_TAG = new RegExp(String.raw`(?<![\p{L}\p{N}_/#&])#(${TAG_CHAR}+)`, "gu");

/** Characters outside TAG_CHAR that NFKC turns into tag characters: circled and squared letters, full-width "_", "-" and "/" (guard-tested). */
const COMPATIBLE = String.raw`\u20A8\u2100-\u213B\u24B6-\u24E9\u2E9F-\u2FD5\u3196-\u33FF\uFDFC\uFE33\uFE34\uFE4D-\uFE4F\uFE63\uFF0D\uFF0F\uFF3F\u{1CCD6}-\u{1CCEF}\u{1F12B}-\u{1F190}\u{1F200}-\u{1F23B}`;

/**
 * An inline tag as a reader sees it: a hidden character, a compatibility form
 * or a hyphen or dash of another kind does not end it, nor does an invisible
 * letter before the "#" stop it.
 */
const SEEN_CHAR = String.raw`(?:${TAG_CHAR}|[\p{Default_Ignorable_Code_Point}\p{Pd}\u2212\uFFF9-\uFFFB${COMPATIBLE}]|(?!\s|\u0085)\p{Cc})`;
export const SEEN_TAG = new RegExp(String.raw`(?<!(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}_/#&])#(${SEEN_CHAR}+)`, "gu");

/** Text after a tag that starts with a dash, not a hyphen: there the tag may as well be complete, as in "#tag\u2014more text". */
const DASHED = /^(?![-\u2010\u2011\uFE63\uFF0D])\p{Pd}/u;

/** A character that may show as a blank, so that a reader sees a tag end there: the Hangul fillers, the Braille blank and controls. */
const BLANK = /[\u115F\u1160\u2800\u3164\uFFA0]|\p{Cc}/u;

const PLAIN = /^[\x20-\x7e]*$/u;

/**
 * The forms, beside `normalizeTag`'s, in which a reader may see a tag, so
 * that a restriction naming one matches as unknown; none for plain ASCII.
 */
export function seenForms(raw: string): string[] {
  if (PLAIN.test(raw)) return [];
  const forms = [raw, ...(BLANK.test(raw) ? raw.split(BLANK) : [])].map(seenForm).filter((form) => form !== "");
  if (forms.length === 0) return [];
  const [known] = normalizeTag(raw);
  return forms.filter((form) => form !== known);
}

/** What may end an inline tag for one reader and belong to it for another: a run of hidden or blank characters, one dash, one compatibility form. */
const BREAKS = new RegExp(String.raw`(?:[\u115F\u1160\u3164\uFFA0]|(?!${TAG_CHAR})[\p{Default_Ignorable_Code_Point}\p{Cc}])+|(?!${TAG_CHAR})[^]`, "gu");
/** More of them in one tag, or a longer tag, make its forms unknown: each break gives one more form, which can be 18 times as long as the tag up to it. */
const MAX_BREAKS = 16;
export const MAX_SEEN_TAG = 4096;

/** `seenForms` of an inline tag, and the form it has when it ends at any of its breaks: "a-b" of "#a\u2011b\u2014more". */
export function inlineForms(raw: string): string[] | undefined {
  if (PLAIN.test(raw)) return [];
  if (raw.length > MAX_SEEN_TAG) return undefined;
  const ends = Array.from(raw.matchAll(BREAKS), ({ index }) => index);
  if (ends.length > MAX_BREAKS) return undefined;
  return [...seenForms(raw), ...ends.map((end) => seenForm(raw.slice(0, end))).filter((form) => form !== "")];
}

/**
 * What the facts read of a tag that goes on as `rest` for a reader. With
 * nothing to see in `rest`, or a dash first, it is the tag; else it is a part of one, and only
 * its parent, "a" of "a/b", is a tag the note holds.
 */
export function cutTag(tag: string, rest: string): { readonly tags: string[]; readonly seen: string[] } {
  if (looseFold(rest) === "" || DASHED.test(rest)) return { tags: normalizeTag(tag), seen: [] };
  return { tags: normalizeTag(tag.slice(0, Math.max(0, tag.lastIndexOf("/")))), seen: normalizeTag(tag) };
}

/** `looseFold` of a tag without its "#"s, which may show only once what hides before them is gone. */
export function seenForm(raw: string): string {
  return looseFold(raw).replace(/^[#\s]+/u, "");
}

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
