import type { Page } from "playwright";

/** Default per-page control readiness budget for unattended live runs. */
export const CONTROL_READINESS_TIMEOUT_MS = 15_000;
const CONTROL_READINESS_POLL_MS = 50;

/**
 * Recognition may settle before a server-rendered interactive form becomes
 * usable. Poll the real control check inside one short, bounded window.
 */
export async function waitForControlReadiness(
  page: Pick<Page, "waitForTimeout">,
  check: () => Promise<boolean>,
  options: {
    readonly timeoutMs?: number;
    readonly isTransientError?: (error: unknown) => boolean;
  } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? CONTROL_READINESS_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  do {
    try {
      if (await check()) return true;
    } catch (error) {
      if (!options.isTransientError?.(error)) throw error;
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return false;
    await page.waitForTimeout(Math.min(CONTROL_READINESS_POLL_MS, remainingMs));
  } while (true);
}
