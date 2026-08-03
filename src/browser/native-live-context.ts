import { createHash } from "node:crypto";

import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
} from "playwright";

import { installMaximizedPageWindows } from "./maximized-page.js";

export function stableNativeContextPreferences(
  applicantIdentity: string,
): Pick<BrowserContextOptions, "colorScheme"> {
  const normalized = applicantIdentity.trim();
  if (!normalized) throw new Error("LIVE_BROWSER_IDENTITY_KEY_INVALID");
  const firstByte = createHash("sha256").update(normalized, "utf8").digest()[0]!;
  return Object.freeze({
    colorScheme: firstByte % 2 === 0 ? "light" : "dark",
  });
}

/**
 * Creates an isolated context without replacing the browser's native OS,
 * version, screen, GPU, font, or plugin identity.
 */
export async function createNativeLiveBrowserContext(
  browser: Browser,
  options: BrowserContextOptions = {},
): Promise<BrowserContext> {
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
  const context = await browser.newContext(options);
  installMaximizedPageWindows(context);
  return context;
}
