import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";

import {
  resolveStealthChromiumLaunchOptions,
  STEALTH_BROWSER_LOCALE,
  stealthChromium,
} from "../../src/browser/stealth-chromium.js";
import { launchInteractiveChromium } from "../../src/app/interactive-chromium.js";
import {
  DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS,
  resolveLiveBrowserLaunchOptions,
} from "../../src/app/live-browser.js";

describe("shared stealth Chromium launcher", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchInteractiveChromium({
      ...resolveLiveBrowserLaunchOptions({ CITA_FORCE_DIRECT: "1" }),
      headless: true,
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("registers one shared stealth plugin for every runtime launch path", () => {
    expect(stealthChromium.plugins.names).toContain("stealth");
    expect(STEALTH_BROWSER_LOCALE).toBe("es-ES,es");
  });

  it("applies the stable stealth profile to every launch by default", () => {
    expect(resolveStealthChromiumLaunchOptions({
      headless: true,
      args: ["--fixture-argument"],
    })).toEqual({
      headless: true,
      args: ["--start-maximized", "--lang=es-ES", "--fixture-argument"],
      ignoreDefaultArgs: ["--enable-automation"],
    });
  });

  it("does not let stealth hooks mutate the exported launch defaults", () => {
    expect(DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS.ignoreDefaultArgs).toEqual([
      "--enable-automation",
    ]);
  });

  it("applies the core browser-realm evasions before page scripts run", async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const identity = await page.evaluate(() => ({
        webdriver: navigator.webdriver,
        languages: [...navigator.languages],
        plugins: navigator.plugins.length,
        chromeRuntime: typeof (
          globalThis as typeof globalThis & {
            readonly chrome?: { readonly runtime?: unknown };
          }
        ).chrome?.runtime === "object",
      }));

      expect(identity.webdriver).toBe(false);
      expect(identity.languages).toEqual(["es-ES", "es"]);
      expect(identity.plugins).toBeGreaterThan(0);
      expect(identity.chromeRuntime).toBe(true);
    } finally {
      await context.close();
    }
  });

  it("validates startup delay before launching Chromium", async () => {
    await expect(launchInteractiveChromium({
      headless: true,
    }, { preConnectDelayMs: -1 })).rejects.toThrow(
      "LIVE_CHROMIUM_PRECONNECT_DELAY_INVALID",
    );
  });

  it("rejects every system-browser override", async () => {
    await expect(launchInteractiveChromium({
      channel: "chrome",
      headless: true,
    })).rejects.toThrow("LIVE_CHROMIUM_EXTERNAL_EXECUTABLE_FORBIDDEN");
    await expect(launchInteractiveChromium({
      executablePath: "C:\\fixture\\chrome.exe",
      headless: true,
    })).rejects.toThrow("LIVE_CHROMIUM_EXTERNAL_EXECUTABLE_FORBIDDEN");
  });
});
