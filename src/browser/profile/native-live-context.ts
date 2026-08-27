import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
} from "playwright";

import { installMaximizedPageWindows } from "./maximized-page.js";

export function stableNativeContextPreferences(
  applicantIdentity: string,
): Readonly<Record<string, never>> {
  const normalized = applicantIdentity.trim();
  if (!normalized) throw new Error("LIVE_BROWSER_IDENTITY_KEY_INVALID");
  return Object.freeze({});
}

/**
 * Creates an isolated context without replacing the browser's native OS,
 * version, screen, GPU, font, or plugin identity.
 */
export async function createNativeLiveBrowserContext(
  browser: Browser,
  options: BrowserContextOptions = {},
): Promise<BrowserContext> {
  assertNativeLiveBrowserContextOptions(options);
  const context = await browser.newContext(options);
  installMaximizedPageWindows(context);
  return context;
}

export function assertNativeLiveBrowserContextOptions(
  options: BrowserContextOptions,
): void {
  const identityHeaders = Object.keys(options.extraHTTPHeaders ?? {})
    .map((name) => name.toLocaleLowerCase("en"));
  if (
    options.userAgent !== undefined ||
    options.screen !== undefined ||
    options.deviceScaleFactor !== undefined ||
    options.isMobile !== undefined ||
    options.hasTouch !== undefined ||
    (options.viewport !== undefined && options.viewport !== null) ||
    identityHeaders.some((name) =>
      name === "user-agent" ||
      name === "accept-language" ||
      name === "sec-ch-ua" ||
      name.startsWith("sec-ch-ua-")
    )
  ) throw new Error("LIVE_BROWSER_IDENTITY_OVERRIDE_FORBIDDEN");
}
