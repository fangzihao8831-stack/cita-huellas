import { describe, expect, it } from "vitest";

import {
  createStableLiveBrowserContextOptions,
  createStableLiveBrowserLaunchOptions,
  STABLE_LIVE_BROWSER_PROFILE,
} from "../../src/browser/index.js";
import { CENTRAL_BROWSER_PROFILE } from "../../src/browser/profile/browser-profile.js";

describe("stable live browser profile", () => {
  it("exposes one central profile without changing the existing browser settings", () => {
    expect(CENTRAL_BROWSER_PROFILE).toEqual({
      id: "playwright-chromium-es-es-v1",
      context: {
        locale: "es-ES",
        timezoneId: "Europe/Madrid",
        viewport: null,
      },
      launch: {
        headless: false,
        args: [
          "--start-maximized",
          "--lang=es-ES",
          "--disable-blink-features=AutomationControlled",
        ],
        ignoreDefaultArgs: ["--enable-automation"],
      },
    });
  });

  it("uses visible Playwright Chromium instead of the user's installed Chrome", () => {
    expect(STABLE_LIVE_BROWSER_PROFILE.id).toBe("playwright-chromium-es-es-v1");
    expect(createStableLiveBrowserLaunchOptions()).toEqual({
      headless: false,
      args: [
        "--start-maximized",
        "--lang=es-ES",
        "--disable-blink-features=AutomationControlled",
      ],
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
