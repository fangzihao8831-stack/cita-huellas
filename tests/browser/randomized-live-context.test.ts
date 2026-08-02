import { FingerprintGenerator } from "fingerprint-generator";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createLiveFingerprintOptions,
  createRandomizedLiveBrowserContext,
  generateRandomizedLiveFingerprint,
  type BrowserFingerprintSource,
} from "../../src/browser/randomized-live-context.js";
import { createMaximizedPage } from "../../src/browser/maximized-page.js";
import { createFingerprintedRunContext } from "../../src/runtime/index.js";

describe("randomized live browser context", () => {
  it("keeps the generated browser identity compatible with the host OS", () => {
    expect(createLiveFingerprintOptions("win32")).toEqual({
      browsers: ["chrome"],
      devices: ["desktop"],
      operatingSystems: ["windows"],
      locales: ["es-ES", "es"],
      strict: true,
    });
    expect(createLiveFingerprintOptions("darwin").operatingSystems).toEqual([
      "macos",
    ]);
    expect(createLiveFingerprintOptions("linux").operatingSystems).toEqual([
      "linux",
    ]);
  });

  it("calls getFingerprint for every generated run identity", () => {
    const first = { id: "first" };
    const second = { id: "second" };
    const source = {
      getFingerprint: vi.fn()
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second),
    } as unknown as BrowserFingerprintSource;

    expect(generateRandomizedLiveFingerprint(source, "win32")).toBe(first);
    expect(generateRandomizedLiveFingerprint(source, "win32")).toBe(second);
    expect(source.getFingerprint).toHaveBeenCalledTimes(2);
    expect(source.getFingerprint).toHaveBeenNthCalledWith(1, {
      browsers: ["chrome"],
      devices: ["desktop"],
      operatingSystems: ["windows"],
      locales: ["es-ES", "es"],
      strict: true,
    });
  });
});

describe("randomized live browser context integration", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser.close();
  });

  it("generates once per context and shares that identity across its pages", async () => {
    const generator = new FingerprintGenerator();
    const source: BrowserFingerprintSource = {
      getFingerprint: vi.fn((options) => generator.getFingerprint(options)),
    };

    const firstContext = await createRandomizedLiveBrowserContext(
      browser,
      {
        locale: "es-ES",
        timezoneId: "Europe/Madrid",
      },
      source,
      "win32",
    );

    try {
      const firstPage = await createMaximizedPage(firstContext);
      const secondPage = await createMaximizedPage(firstContext);
      const readIdentity = () => ({
        userAgent: navigator.userAgent,
        language: navigator.language,
        languages: [...navigator.languages],
        platform: navigator.platform,
        hardwareConcurrency: navigator.hardwareConcurrency,
        screen: {
          width: screen.width,
          height: screen.height,
          colorDepth: screen.colorDepth,
        },
      });

      const firstIdentity = await firstPage.evaluate(readIdentity);
      const secondIdentity = await secondPage.evaluate(readIdentity);
      expect(secondIdentity).toEqual(firstIdentity);
      expect(firstIdentity.userAgent).toContain("Chrome/");
      expect(firstIdentity.language).toBe("es-ES");
      expect(firstIdentity.languages[0]).toBe("es-ES");
      expect(firstIdentity.platform).toBe("Win32");
      expect(await firstContext.storageState()).toEqual({
        cookies: [],
        origins: [],
      });
      const cdp = await firstContext.newCDPSession(firstPage);
      try {
        const { bounds } = await cdp.send("Browser.getWindowForTarget");
        expect(bounds.windowState).toBe("maximized");
      } finally {
        await cdp.detach();
      }
    } finally {
      await firstContext.close();
    }

    const secondContext = await createRandomizedLiveBrowserContext(
      browser,
      {
        locale: "es-ES",
        timezoneId: "Europe/Madrid",
      },
      source,
      "win32",
    );
    await secondContext.close();

    expect(source.getFingerprint).toHaveBeenCalledTimes(2);
  });

  it("opens every run through an explicitly fingerprinted context", async () => {
    const expectedPlatform = process.platform === "win32"
      ? "Win32"
      : process.platform === "darwin"
        ? "MacIntel"
        : "Linux x86_64";
    for (const runId of ["run-first", "run-second"]) {
      const session = await createFingerprintedRunContext(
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
        expect(identity.platform).toBe(expectedPlatform);
      } finally {
        await session.close();
      }
    }
  });
});
