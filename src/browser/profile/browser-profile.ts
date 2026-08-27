/**
 * Central source of truth for the existing Chromium launch, context, and
 * stealth-plugin settings. Keep runtime behavior in the consuming modules;
 * this object only owns configuration values.
 */
export const CENTRAL_BROWSER_PROFILE = Object.freeze({
  id: "playwright-chromium-es-es-v1",
  context: Object.freeze({
    locale: "es-ES",
    timezoneId: "Europe/Madrid",
    viewport: null,
  }),
  launch: Object.freeze({
    headless: false,
    args: Object.freeze([
      "--start-maximized",
      "--lang=es-ES",
      "--disable-blink-features=AutomationControlled",
    ]),
    ignoreDefaultArgs: Object.freeze(["--enable-automation"]),
  }),
});
