import type { BrowserContextOptions, LaunchOptions } from "playwright";

import { CENTRAL_BROWSER_PROFILE } from "./browser-profile.js";

/**
 * Stable launch, locale and timezone defaults. Playwright supplies the
 * Chromium version while OS, screen, GPU, fonts, and plugins stay native.
 */
export const STABLE_LIVE_BROWSER_PROFILE = Object.freeze({
  id: CENTRAL_BROWSER_PROFILE.id,
  locale: CENTRAL_BROWSER_PROFILE.context.locale,
  timezoneId: CENTRAL_BROWSER_PROFILE.context.timezoneId,
  viewport: CENTRAL_BROWSER_PROFILE.context.viewport,
  launchArgs: CENTRAL_BROWSER_PROFILE.launch.args,
  ignoredAutomationArgs: CENTRAL_BROWSER_PROFILE.launch.ignoreDefaultArgs,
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
    headless: CENTRAL_BROWSER_PROFILE.launch.headless,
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
