import { describe, expect, it } from "vitest";

import {
  createStableLiveBrowserContextOptions,
  createStableLiveBrowserLaunchOptions,
  STABLE_LIVE_BROWSER_PROFILE,
} from "../../src/browser/index.js";

describe("stable live browser profile", () => {
  it("uses visible installed Chrome as the browser engine", () => {
    expect(STABLE_LIVE_BROWSER_PROFILE.id).toBe("real-chrome-es-es-v1");
    expect(createStableLiveBrowserLaunchOptions()).toEqual({
      channel: "chrome",
      headless: false,
      args: ["--start-maximized"],
    });
  });

  it("keeps one locale and timezone while leaving identity fields to the per-run fingerprint", () => {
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
    expect(firstContext).not.toBe(secondContext);
  });
});
