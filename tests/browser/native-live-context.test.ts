import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createNativeLiveBrowserContext,
  stableNativeContextPreferences,
} from "../../src/browser/profile/native-live-context.js";
import { createMaximizedPage } from "../../src/browser/profile/maximized-page.js";
import { createIsolatedLiveRunContext } from "../../src/runtime/index.js";

describe("native live browser context integration", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser.close();
  });

  it("rejects context options that would replace the native machine identity", async () => {
    await expect(createNativeLiveBrowserContext(browser, {
      userAgent: "Mozilla/5.0 fake",
    })).rejects.toThrow("LIVE_BROWSER_IDENTITY_OVERRIDE_FORBIDDEN");
    await expect(createNativeLiveBrowserContext(browser, {
      viewport: { width: 1920, height: 1080 },
    })).rejects.toThrow("LIVE_BROWSER_IDENTITY_OVERRIDE_FORBIDDEN");
    await expect(createNativeLiveBrowserContext(browser, {
      extraHTTPHeaders: { "uSeR-aGeNt": "fake-network-ua" },
    })).rejects.toThrow("LIVE_BROWSER_IDENTITY_OVERRIDE_FORBIDDEN");
    await expect(createNativeLiveBrowserContext(browser, {
      extraHTTPHeaders: { "Sec-CH-UA-Platform": '"Linux"' },
    })).rejects.toThrow("LIVE_BROWSER_IDENTITY_OVERRIDE_FORBIDDEN");
  });

  it("uses the real browser and host identity without cross-OS injection", async () => {
    const context = await createNativeLiveBrowserContext(
      browser,
      {
        locale: "es-ES",
        timezoneId: "Europe/Madrid",
      },
    );

    try {
      const page = await createMaximizedPage(context);
      const identity = await page.evaluate(() => ({
        userAgent: navigator.userAgent,
        language: navigator.language,
        platform: navigator.platform,
        screen: {
          width: screen.width,
          height: screen.height,
        },
        window: {
          width: innerWidth,
          height: innerHeight,
        },
      }));
      const browserMajor = browser.version().split(".")[0];
      expect(identity.userAgent).toContain(`Chrome/${browserMajor}.`);
      expect(identity.language).toBe("es-ES");
      if (process.platform === "win32") {
        expect(identity.platform).toBe("Win32");
      } else if (process.platform === "darwin") {
        expect(identity.platform).toBe("MacIntel");
      } else {
        expect(identity.platform).toMatch(/^Linux\b/);
      }
      expect(identity.screen.width).toBeGreaterThan(0);
      expect(identity.screen.height).toBeGreaterThan(0);
      expect(identity.window.width).toBeGreaterThan(0);
      expect(identity.window.height).toBeGreaterThan(0);
      expect(await context.storageState()).toEqual({
        cookies: [],
        origins: [],
      });
      const cdp = await context.newCDPSession(page);
      try {
        const { bounds } = await cdp.send("Browser.getWindowForTarget");
        expect(bounds.windowState).toBe("maximized");
      } finally {
        await cdp.detach();
      }
    } finally {
      await context.close();
    }
  });

  it("opens every run in a fresh isolated context with the same native identity", async () => {
    const identities: Array<Record<string, string>> = [];
    for (const runId of ["run-first", "run-second"]) {
      const session = await createIsolatedLiveRunContext(
        browser,
        { caseId: "case-fingerprint", runId },
        {
          locale: "es-ES",
          timezoneId: "Europe/Madrid",
        },
      );
      try {
        const identity = await (await session.page()).evaluate(() => ({
          userAgent: navigator.userAgent,
          language: navigator.language,
          platform: navigator.platform,
        }));
        expect(identity.userAgent).toContain("Chrome/");
        expect(identity.language).toBe("es-ES");
        if (process.platform === "win32") {
          expect(identity.platform).toBe("Win32");
        } else if (process.platform === "darwin") {
          expect(identity.platform).toBe("MacIntel");
        } else {
          expect(identity.platform).toMatch(/^Linux\b/);
        }
        expect(await session.browserContext.storageState()).toEqual({
          cookies: [],
          origins: [],
        });
        identities.push(identity);
      } finally {
        await session.close();
      }
    }
    expect(identities[1]).toEqual(identities[0]);
  });

  it("keeps safe preferences stable when one applicant changes target", async () => {
    const nativeContext = await browser.newContext();
    const nativePage = await nativeContext.newPage();
    const nativeScheme = await nativePage.evaluate(() =>
      matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
    );
    await nativeContext.close();
    const schemes: string[] = [];
    for (const caseId of ["case-0", "case-3"]) {
      const session = await createIsolatedLiveRunContext(
        browser,
        { caseId, runId: `run-${caseId}` },
        { locale: "es-ES", timezoneId: "Europe/Madrid" },
        { identityKey: "applicant-a" },
      );
      try {
        schemes.push(await (await session.page()).evaluate(() =>
          matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
        ));
      } finally {
        await session.close();
      }
    }
    expect(schemes).toEqual([nativeScheme, nativeScheme]);
  });
});

describe("stable applicant browser preferences", () => {
  it("does not replace the host color scheme per applicant", () => {
    expect(stableNativeContextPreferences("applicant-a")).toEqual({});
    expect(stableNativeContextPreferences("applicant-c")).toEqual({});
  });
});
