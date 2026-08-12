import { describe, expect, it } from "vitest";

import {
  createStableLiveBrowserContextOptions,
  createStableLiveBrowserLaunchOptions,
  STABLE_LIVE_BROWSER_PROFILE,
} from "../../src/browser/index.js";

describe("stable live browser profile", () => {
  it("uses visible Playwright Chromium instead of the user's installed Chrome", () => {
    expect(STABLE_LIVE_BROWSER_PROFILE.id).toBe("playwright-chromium-es-es-v1");
    expect(createStableLiveBrowserLaunchOptions()).toEqual({
      headless: false,
      args: ["--start-maximized", "--lang=es-ES"],
      ignoreDefaultArgs: ["--enable-automation"],
    });
    expect(createStableLiveBrowserLaunchOptions()).not.toHaveProperty("channel");
  });

  it("keeps one locale and timezone while leaving identity fields native", () => {
    const options = createStableLiveBrowserContextOptions({
      serviceWorkers: "block",
      acceptDownloads: false,
    });

    expect(options).toEqual({
      serviceWorkers: "block",
      acceptDownloads: false,
      locale: "es-ES",
      timezoneId: "Europe/Madrid",
      viewport: null,
    });
    expect(options).not.toHaveProperty("userAgent");
    expect(options).not.toHaveProperty("screen");
    expect(options).not.toHaveProperty("deviceScaleFactor");
  });

  it("returns fresh option objects so one run cannot mutate another", () => {
    const firstLaunch = createStableLiveBrowserLaunchOptions();
    const secondLaunch = createStableLiveBrowserLaunchOptions();
    const firstContext = createStableLiveBrowserContextOptions();
    const secondContext = createStableLiveBrowserContextOptions();

    expect(firstLaunch).not.toBe(secondLaunch);
    expect(firstLaunch.args).not.toBe(secondLaunch.args);
    expect(firstLaunch.ignoreDefaultArgs).not.toBe(secondLaunch.ignoreDefaultArgs);
    expect(firstContext).not.toBe(secondContext);
  });
});
