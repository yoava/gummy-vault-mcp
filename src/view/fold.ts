/** Steps after which `fold` stops; every code point is stable after two (guard-tested). */
const MAX_FOLD_STEPS = 4;

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/** Characters that show nothing: IGNORABLE, and controls other than the tab and line ends, which show as space. */
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFB]|(?![\t-\r\u0085])\p{Cc}/gu;

/** Every kind of white space, the Braille blank included. */
const SPACES = /[\s\u0085\u2800]+/gu;

/** Text that every step but lowercasing leaves as it is. */
const WORD = /^[!-~]*$/u;

/** Every kind of hyphen, dash and minus. */
const HYPHENS = /[\p{Pd}\u2212]/gu;

/** The first 128 marks of a run that long, tried only at a run's first mark, so finding none takes linear time. */
const LONG_RUN = /\p{M}(?<!\p{M}\p{M})\p{M}{127}/gu;

/**
 * NFC, except that a run of 128 combining marks or more is composed and
 * reordered at most 128 marks at a time: NFC reorders a run in quadratic
 * time, so one 256 KiB note of marks stalled the server for over 10 s. No
 * name holds such a run (128 marks take 256 bytes), so only file text and a
 * tag or property value of dozens of marks fold otherwise than NFC does.
 */
function nfc(text: string): string {
  let out = "";
  let at = 0;
  for (const { 0: first, index } of text.matchAll(LONG_RUN)) {
    const piece = /\p{M}{1,128}/uy;
    let end = index + first.length;
    do {
      out += text.slice(at, end).normalize("NFC");
      at = end;
      piece.lastIndex = at;
      end += piece.exec(text)?.[0].length ?? 0;
    } while (end > at);
  }
  return at === 0 ? text.normalize("NFC") : out + text.slice(at).normalize("NFC");
}

/** NFKC, one character at a time first: some, such as U+FF9E, turn into a mark, so only then are the long runs `nfc` cuts all there. */
function nfkc(text: string): string {
  return nfc(text.replace(/\P{ASCII}/gu, (character) => character.normalize("NFKC")));
}

/** One folding step: NFC without U+FE0F, upper then lower case, every final sigma to sigma. */
function foldStep(text: string): string {
  return nfc(text).replaceAll("\uFE0F", "").toUpperCase().toLowerCase().replaceAll("ς", "σ");
}

/**
 * Case folding for matching (R46): `foldStep` repeated until stable, since
 * one step can leave a letter that folds again ("ẞ" to "ß" to "ss"). The
 * result never depends on a letter's neighbors, so a folded glob folds its
 * letters as a folded path does.
 */
export function fold(text: string): string {
  let current = text;
  for (let step = 0; step < MAX_FOLD_STEPS; step += 1) {
    const next = foldStep(current);
    if (next === current) return next;
    current = next;
  }
  return current;
}

/**
 * One form for every way to write a word that looks the same or nearly so:
 * hidden characters dropped, compatibility forms (full-width, ligatures)
 * replaced, white space and hyphens made plain, then `fold`, with the
 * Turkish dotted capital I as "i". Letters of another script that look alike
 * stay apart. A restriction takes two texts equal only in this form as an
 * unknown match, never a true one: under `not`, a true match would lift the
 * restriction. It takes the text as written: folding first composes a letter
 * with one accent or another, depending on what stood between them.
 */
export function looseFold(text: string): string {
  const seen = text.replace(HIDDEN, "");
  if (WORD.test(seen)) return seen.toLowerCase();
  const plain = nfkc(seen).replace(SPACES, " ").trim().replace(HYPHENS, "-");
  return fold(plain).replaceAll("i\u0307", "i");
}

/**
 * The name as a Linux casefold folder (ext4 or f2fs `+F`) compares it:
 * folded, every Unicode Default_Ignorable_Code_Point removed, folded again,
 * repeated until stable. Folding first matters: the kernel folds U+0345 to
 * iota before an ignorable drops, so a following accent lands on the iota;
 * dropping first would let NFC move U+0345 behind the accent instead. Two
 * spellings with one skeleton open the same file there, so restrictions,
 * the dot rule and the segment rules judge this form too.
 */
export function skeleton(text: string): string {
  let current = text;
  for (let step = 0; step < MAX_FOLD_STEPS; step += 1) {
    const next = fold(fold(current).replace(IGNORABLE, ""));
    if (next === current) return next;
    current = next;
  }
  return current;
}
