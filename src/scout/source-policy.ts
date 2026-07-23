export const MINIMUM_PUBLIC_DELAY_MS = 5_000;
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function isFixtureSource(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  return hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".test") ||
    hostname.endsWith(".invalid");
}

export function validScoutSource(sourceUrl: string): URL | undefined {
  try {
    const source = new URL(sourceUrl);
    if (
      !["http:", "https:"].includes(source.protocol) ||
      source.username !== "" ||
      source.password !== "" ||
      source.search !== "" ||
      source.hash !== ""
    ) return undefined;
    return source;
  } catch {
    return undefined;
  }
}

/** Keeps production/public scans conservative even when called outside the CLI. */
export function conservativeScoutDelay(sourceUrl: string, requestedDelayMs: number): number {
  const requested = Number.isFinite(requestedDelayMs) && requestedDelayMs >= 0
    ? Math.min(MAX_TIMER_DELAY_MS, Math.trunc(requestedDelayMs))
    : MINIMUM_PUBLIC_DELAY_MS;
  const source = validScoutSource(sourceUrl);
  if (source === undefined) return MINIMUM_PUBLIC_DELAY_MS;
  return isFixtureSource(source)
    ? requested
    : Math.max(MINIMUM_PUBLIC_DELAY_MS, requested);
}
