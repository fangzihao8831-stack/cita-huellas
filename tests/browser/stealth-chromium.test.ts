import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";

import {
  STEALTH_BROWSER_LOCALE,
  stealthChromium,
} from "../../src/browser/stealth-chromium.js";

describe("shared stealth Chromium launcher", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await stealthChromium.launch({
      channel: "chrome",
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
});
