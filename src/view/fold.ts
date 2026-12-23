/** Steps after which `fold` stops; every code point is stable after two (guard-tested). */
const MAX_FOLD_STEPS = 4;

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/** One folding step: NFC without U+FE0F, upper then lower case, every final sigma to sigma. */
function foldStep(text: string): string {
  return text.normalize("NFC").replaceAll("\uFE0F", "").toUpperCase().toLowerCase().replaceAll("ς", "σ");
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
