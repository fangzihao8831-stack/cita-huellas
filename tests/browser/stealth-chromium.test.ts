import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium as playwrightChromium, type Browser } from "playwright";

import {
  resolveStealthChromiumLaunchOptions,
  stealthChromium,
} from "../../src/browser/profile/stealth-chromium.js";
import { launchInteractiveChromium } from "../../src/browser/profile/interactive-chromium.js";
import {
  DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS,
  resolveLiveBrowserLaunchOptions,
} from "../../src/app/live-browser.js";

describe("shared stealth Chromium launcher", () => {
  let browser: Browser;
  let rawBrowser: Browser;

  beforeAll(async () => {
    browser = await launchInteractiveChromium({
      ...resolveLiveBrowserLaunchOptions({ CITA_FORCE_DIRECT: "1" }),
      headless: true,
    });
    rawBrowser = await playwrightChromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await rawBrowser?.close();
  });

  it("uses plain Playwright Chromium without JavaScript stealth plugins", () => {
    expect(stealthChromium).toBe(playwrightChromium);
  });

  it("applies the stable stealth profile to every launch by default", () => {
    expect(resolveStealthChromiumLaunchOptions({
      headless: true,
      args: ["--fixture-argument"],
    })).toEqual({
      headless: true,
      args: [
        "--start-maximized",
        "--lang=es-ES",
        "--disable-blink-features=AutomationControlled",
        "--fixture-argument",
      ],
      ignoreDefaultArgs: ["--enable-automation"],
    });
  });

  it("does not let stealth hooks mutate the exported launch defaults", () => {
    expect(DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS.ignoreDefaultArgs).toEqual([
      "--enable-automation",
    ]);
  });

  it("keeps native browser values and changes only the explicit webdriver marker", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<!doctype html><html><body>fingerprint</body></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const sample = async (target: Browser) => {
      const context = await target.newContext({
        locale: "es-ES",
        timezoneId: "Europe/Madrid",
        viewport: null,
      });
      try {
        const page = await context.newPage();
        await page.goto(`http://127.0.0.1:${port}/fingerprint`);
        return await page.evaluate(async () => {
          const gl = document.createElement("canvas").getContext("webgl");
          const debug = gl?.getExtension("WEBGL_debug_renderer_info") ?? null;
          const data = (navigator as Navigator & {
            readonly deviceMemory?: number;
            readonly userAgentData?: {
              readonly brands: unknown;
              readonly mobile: boolean;
              readonly platform: string;
              getHighEntropyValues(hints: string[]): Promise<unknown>;
            };
          });
          return {
            userAgent: navigator.userAgent,
            platform: navigator.platform,
            vendor: navigator.vendor,
            languages: [...navigator.languages],
            hardwareConcurrency: navigator.hardwareConcurrency,
            deviceMemory: data.deviceMemory ?? null,
            plugins: [...navigator.plugins].map((plugin) => ({
              name: plugin.name,
              filename: plugin.filename,
              description: plugin.description,
            })),
            permission: await navigator.permissions.query({
              name: "notifications",
            }).then((value) => value.state),
            userAgentData: data.userAgentData === undefined ? null : {
              brands: data.userAgentData.brands,
              mobile: data.userAgentData.mobile,
              platform: data.userAgentData.platform,
              highEntropy: await data.userAgentData.getHighEntropyValues([
                "architecture",
                "bitness",
                "fullVersionList",
                "platformVersion",
                "uaFullVersion",
              ]),
            },
            webgl: gl === null || debug === null ? null : {
              vendor: gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),
              renderer: gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
            },
            webdriver: navigator.webdriver,
          };
        });
      } finally {
        await context.close();
      }
    };
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      expect(await page.evaluate(() => navigator.webdriver)).toBe(false);
      const native = await sample(rawBrowser);
      const current = await sample(browser);
      expect(current.webgl).not.toEqual({
        vendor: "Intel Inc.",
        renderer: "Intel Iris OpenGL Engine",
      });
      if (
        native.webgl?.vendor !== null &&
        native.webgl?.renderer !== null &&
        current.webgl?.vendor !== null &&
        current.webgl?.renderer !== null
      ) {
        expect(current.webgl).toEqual(native.webgl);
      }
      expect({ ...current, webdriver: undefined, webgl: undefined }).toEqual({
        ...native,
        webdriver: undefined,
        webgl: undefined,
      });
    } finally {
      await context.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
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

  it("rejects launch options that contradict the stable Spanish identity", () => {
    expect(() => resolveStealthChromiumLaunchOptions({
      args: ["--lang=fr-FR"],
    })).toThrow("LIVE_CHROMIUM_IDENTITY_ARGUMENT_FORBIDDEN");
    expect(() => resolveStealthChromiumLaunchOptions({
      args: ["--user-agent=fixture"],
    })).toThrow("LIVE_CHROMIUM_IDENTITY_ARGUMENT_FORBIDDEN");
    expect(() => resolveStealthChromiumLaunchOptions({
      args: ["--window-size=800,600"],
    })).toThrow("LIVE_CHROMIUM_IDENTITY_ARGUMENT_FORBIDDEN");
    expect(() => resolveStealthChromiumLaunchOptions({
      args: ["--disable-blink-features=SomeOtherFeature"],
    })).toThrow("LIVE_CHROMIUM_IDENTITY_ARGUMENT_FORBIDDEN");
    expect(() => resolveStealthChromiumLaunchOptions({
      ignoreDefaultArgs: true,
    })).toThrow("LIVE_CHROMIUM_IGNORE_DEFAULT_ARGS_FORBIDDEN");
    expect(() => resolveStealthChromiumLaunchOptions({
      ignoreDefaultArgs: ["--disable-extensions"],
    })).toThrow("LIVE_CHROMIUM_IGNORE_DEFAULT_ARGS_FORBIDDEN");
  });
});
