/** Case folding for matching (R46): NFC, then upper then lower case, without U+FE0F. */
export function fold(text: string): string {
  return text.normalize("NFC").replaceAll("️", "").toUpperCase().toLowerCase();
}
