import type { BrowserContextOptions, LaunchOptions } from "playwright";

/**
 * Stable launch, locale and timezone defaults. A fresh matching browser
 * fingerprint is generated separately for every new live BrowserContext.
 */
export const STABLE_LIVE_BROWSER_PROFILE = Object.freeze({
  id: "real-chrome-es-es-v1",
  locale: "es-ES",
  timezoneId: "Europe/Madrid",
  viewport: null,
  launchArgs: ["--start-maximized"] as const,
});

export type StableLiveBrowserContextExtras = Omit<
  BrowserContextOptions,
  | "locale"
  | "timezoneId"
  | "viewport"
  | "userAgent"
  | "screen"
  | "deviceScaleFactor"
  | "isMobile"
  | "hasTouch"
>;

export function createStableLiveBrowserLaunchOptions(): LaunchOptions {
  return {
    channel: "chrome",
    headless: false,
    args: [...STABLE_LIVE_BROWSER_PROFILE.launchArgs],
  };
}

export function createStableLiveBrowserContextOptions(
  extras: StableLiveBrowserContextExtras = {},
): BrowserContextOptions {
  return {
    ...extras,
    locale: STABLE_LIVE_BROWSER_PROFILE.locale,
    timezoneId: STABLE_LIVE_BROWSER_PROFILE.timezoneId,
    viewport: STABLE_LIVE_BROWSER_PROFILE.viewport,
  };
}
