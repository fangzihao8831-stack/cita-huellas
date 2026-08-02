/**
 * Canonical form used by the live identity form. Its client-side validation
 * normalizes names to uppercase with a single space between terms.
 */
export function identityNameInput(value: string): string {
  return value
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleUpperCase("es-ES");
}

/** Canonical value committed by the live NIE/DNI/passport input. */
export function identityDocumentInput(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .toLocaleUpperCase("es-ES");
}
