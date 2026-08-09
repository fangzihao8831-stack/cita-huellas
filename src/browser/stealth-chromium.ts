import { chromium as playwrightChromium } from "playwright";
import { addExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";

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
