import type { Browser, LaunchOptions } from "playwright";

import { launchStealthChromium } from "../browser/stealth-chromium.js";

export interface InteractiveChromiumOptions {
  readonly preConnectDelayMs?: number;
}

/**
 * Launches Playwright's downloaded Chromium. It never discovers or starts the
 * user's system-installed Google Chrome.
 */
export async function launchInteractiveChromium(
  options: LaunchOptions,
  interactive: InteractiveChromiumOptions = {},
): Promise<Browser> {
  const preConnectDelayMs = validPreConnectDelay(interactive.preConnectDelayMs);
  const browser = await launchStealthChromium(options);
  if (preConnectDelayMs === 0) return browser;

  try {
    await new Promise<void>((resolvePromise) =>
      setTimeout(resolvePromise, preConnectDelayMs)
    );
    if (!browser.isConnected()) throw new Error("LIVE_CHROMIUM_START_FAILED");
    return browser;
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

function validPreConnectDelay(value: number | undefined): number {
  const delay = value ?? 0;
  if (!Number.isSafeInteger(delay) || delay < 0 || delay > 30_000) {
    throw new Error("LIVE_CHROMIUM_PRECONNECT_DELAY_INVALID");
  }
  return delay;
}
