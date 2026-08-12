import {
  chromium as playwrightChromium,
  type Browser,
  type LaunchOptions,
} from "playwright";
import { addExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";

import { createStableLiveBrowserLaunchOptions } from "./stable-live-profile.js";

export const STEALTH_BROWSER_LOCALE = "es-ES,es";

/** One shared launcher ensures every runtime Chromium path uses the same evasions. */
export const stealthChromium = addExtra(playwrightChromium);

stealthChromium.plugins.setDependencyDefaults(
  "stealth/evasions/user-agent-override",
  {
    locale: STEALTH_BROWSER_LOCALE,
    maskLinux: false,
  },
);
stealthChromium.plugins.setDependencyDefaults(
  "stealth/evasions/navigator.languages",
  { languages: ["es-ES", "es"] },
);
stealthChromium.plugins.setDependencyDefaults(
  "stealth/evasions/chrome.runtime",
  { runOnInsecureOrigins: true },
);
stealthChromium.use(StealthPlugin());

export function resolveStealthChromiumLaunchOptions(
  options: LaunchOptions = {},
): LaunchOptions {
  if (options.channel !== undefined || options.executablePath !== undefined) {
    throw new Error("LIVE_CHROMIUM_EXTERNAL_EXECUTABLE_FORBIDDEN");
  }
  const defaults = createStableLiveBrowserLaunchOptions();
  const defaultIgnored = defaults.ignoreDefaultArgs;
  const requestedIgnored = options.ignoreDefaultArgs;
  const ignoreDefaultArgs = requestedIgnored === true
    ? true
    : [
        ...(Array.isArray(defaultIgnored) ? defaultIgnored : []),
        ...(Array.isArray(requestedIgnored) ? requestedIgnored : []),
      ].filter((value, index, values) => values.indexOf(value) === index);
  return {
    ...defaults,
    ...options,
    args: [...new Set([...(defaults.args ?? []), ...(options.args ?? [])])],
    ignoreDefaultArgs,
  };
}

/** The only production Chromium launcher: bundled engine plus the stable stealth profile. */
export function launchStealthChromium(
  options: LaunchOptions = {},
): Promise<Browser> {
  return stealthChromium.launch(resolveStealthChromiumLaunchOptions(options));
}
