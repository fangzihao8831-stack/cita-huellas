import {
  FingerprintGenerator,
  type BrowserFingerprintWithHeaders,
  type FingerprintGeneratorOptions,
} from "fingerprint-generator";
import { newInjectedContext } from "fingerprint-injector";
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
} from "playwright";

import { installMaximizedPageWindows } from "./maximized-page.js";

export interface BrowserFingerprintSource {
  getFingerprint(
    options?: Partial<FingerprintGeneratorOptions>,
  ): BrowserFingerprintWithHeaders;
}

const defaultFingerprintSource = new FingerprintGenerator();

export function createLiveFingerprintOptions(
  platform: NodeJS.Platform = process.platform,
): Partial<FingerprintGeneratorOptions> {
  const operatingSystems: FingerprintGeneratorOptions["operatingSystems"] =
    platform === "win32"
      ? ["windows"]
      : platform === "darwin"
        ? ["macos"]
        : ["linux"];

  return {
    browsers: ["chrome"],
    devices: ["desktop"],
    operatingSystems,
    locales: ["es-ES", "es"],
    strict: true,
  };
}

export function generateRandomizedLiveFingerprint(
  source: BrowserFingerprintSource = defaultFingerprintSource,
  platform: NodeJS.Platform = process.platform,
): BrowserFingerprintWithHeaders {
  return source.getFingerprint(createLiveFingerprintOptions(platform));
}

/**
 * Creates one isolated Playwright context with one newly generated fingerprint.
 * All pages in that context share the same fingerprint; the next call generates
 * a new one.
 */
export async function createRandomizedLiveBrowserContext(
  browser: Browser,
  contextOptions: BrowserContextOptions = {},
  source: BrowserFingerprintSource = defaultFingerprintSource,
  platform: NodeJS.Platform = process.platform,
): Promise<BrowserContext> {
  const fingerprint = generateRandomizedLiveFingerprint(source, platform);
  const context = await newInjectedContext(browser, {
    fingerprint,
    newContextOptions: contextOptions,
  });
  installMaximizedPageWindows(context);
  return context;
}
