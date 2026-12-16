/**
 * Case folding for matching (R46): NFC without U+FE0F, then upper then lower
 * case, then every final sigma to sigma, so the result never depends on a
 * letter's neighbors and a folded glob folds its letters as a folded path does.
 */
export function fold(text: string): string {
  return text.normalize("NFC").replaceAll("️", "").toUpperCase().toLowerCase().replaceAll("ς", "σ");
}
