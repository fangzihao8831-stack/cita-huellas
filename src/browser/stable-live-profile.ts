import type { BrowserContextOptions, LaunchOptions } from "playwright";

/**
 * Stable launch, locale and timezone defaults. Playwright supplies the
 * Chromium version while OS, screen, GPU, fonts, and plugins stay native.
 */
export const STABLE_LIVE_BROWSER_PROFILE = Object.freeze({
  id: "playwright-chromium-es-es-v1",
  locale: "es-ES",
  timezoneId: "Europe/Madrid",
  viewport: null,
  launchArgs: ["--start-maximized", "--lang=es-ES"] as const,
  ignoredAutomationArgs: ["--enable-automation"] as const,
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
    headless: false,
    args: [...STABLE_LIVE_BROWSER_PROFILE.launchArgs],
    ignoreDefaultArgs: [...STABLE_LIVE_BROWSER_PROFILE.ignoredAutomationArgs],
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
