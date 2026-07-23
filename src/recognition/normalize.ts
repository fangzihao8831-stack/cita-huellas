export function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLocaleLowerCase("es")
    .replace(/[\u2010-\u2015\u2212-]+/g, " ")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/[\s\u00a0]+/g, " ")
    .trim();
}
