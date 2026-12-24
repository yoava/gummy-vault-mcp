import type { SearchHit } from "../contracts.js";
import { fold } from "./fold.js";

const SNIPPET_CHARS = 200;

/**
 * Characters folded at a time, cut at the next newline: a letter that folds
 * in several steps (ẞ) costs its extra passes only within its chunk, a
 * search stops folding at the chunk where it reaches its limit, and no
 * copy of a whole file is held.
 */
export const FOLD_CHUNK = 16_384;

/**
 * Whether a file's name holds the folded query. A matching name is folded
 * once per request however often it is asked (a file found only by name is
 * asked when collected and when settled); a rejected one is not kept, since
 * only a file whose name matched, or one whose content is searched, is
 * asked again.
 */
export function nameMatcher(needle: string, foldName: (text: string) => string = fold): (rel: string) => boolean {
  const matched = new Set<string>();
  return (rel) => {
    if (matched.has(rel)) return true;
    const hit = foldName(rel.slice(rel.lastIndexOf("/") + 1)).includes(needle);
    if (hit) matched.add(rel);
    return hit;
  };
}

/**
 * Appends a hit per line of `text` whose folded form holds `needle`, up to
 * `limit` hits in all. Text is folded a chunk of lines at a time: folding
 * works per code point and never across a newline (NFC neither composes nor
 * reorders across one, and no step adds or drops one), so a chunk without
 * the query is never walked, and each folded line is that line's slice of
 * the folded chunk. Should the line counts ever differ, each line of the
 * chunk is folded alone.
 */
export function collectHits(rel: string, text: string, needle: string, hits: SearchHit[], limit: number, chunkChars: number = FOLD_CHUNK): void {
  let first = 1;
  let start = 0;
  for (;;) {
    const cut = text.indexOf("\n", start + chunkChars);
    const chunk = text.slice(start, cut === -1 ? text.length : cut);
    const folded = fold(chunk);
    if (folded.includes(needle)) chunkHits(rel, chunk, folded, first, needle, hits, limit);
    if (cut === -1 || hits.length >= limit) return;
    first += newlines(chunk) + 1;
    start = cut + 1;
  }
}

/** The hits of one chunk, whose first line is number `first`; lines are walked by offset, never split into arrays. */
function chunkHits(rel: string, chunk: string, folded: string, first: number, needle: string, hits: SearchHit[], limit: number): void {
  const aligned = newlines(folded) === newlines(chunk);
  let at = 0;
  let foldedAt = 0;
  for (let number = first; hits.length < limit; number++) {
    const end = endOfLine(chunk, at);
    const raw = chunk.slice(at, end);
    const cr = raw.endsWith("\r");
    const line = cr ? raw.slice(0, -1) : raw;
    let foldedLine: string;
    if (aligned) {
      const foldedEnd = endOfLine(folded, foldedAt);
      const foldedRaw = folded.slice(foldedAt, foldedEnd);
      foldedLine = cr ? foldedRaw.slice(0, -1) : foldedRaw;
      foldedAt = foldedEnd + 1;
    } else {
      foldedLine = fold(line);
    }
    if (foldedLine.includes(needle)) hits.push({ path: rel, line: number, snippet: snippet(line) });
    if (end === chunk.length) return;
    at = end + 1;
  }
}

function endOfLine(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end === -1 ? text.length : end;
}

function newlines(text: string): number {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
  return count;
}

/** The trimmed line, cut to SNIPPET_CHARS code points. */
function snippet(line: string): string {
  return Array.from(line.trim().slice(0, SNIPPET_CHARS * 2))
    .slice(0, SNIPPET_CHARS)
    .join("");
}
