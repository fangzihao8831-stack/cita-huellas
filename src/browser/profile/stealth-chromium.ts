import {
  chromium as playwrightChromium,
  type Browser,
  type LaunchOptions,
} from "playwright";

import { CENTRAL_BROWSER_PROFILE } from "./browser-profile.js";
import { createStableLiveBrowserLaunchOptions } from "./stable-live-profile.js";

/** Shared native launcher; identity values come from Chromium and the host. */
export const stealthChromium = playwrightChromium;

const FORBIDDEN_IDENTITY_ARGUMENTS = [
  "--accept-lang",
  "--force-device-scale-factor",
  "--headless",
  "--user-agent",
  "--window-size",
] as const;

export function resolveStealthChromiumLaunchOptions(
  options: LaunchOptions = {},
): LaunchOptions {
  if (options.channel !== undefined || options.executablePath !== undefined) {
    throw new Error("LIVE_CHROMIUM_EXTERNAL_EXECUTABLE_FORBIDDEN");
  }
  if (options.ignoreDefaultArgs === true) {
    throw new Error("LIVE_CHROMIUM_IGNORE_DEFAULT_ARGS_FORBIDDEN");
  }
  if (
    Array.isArray(options.ignoreDefaultArgs) &&
    options.ignoreDefaultArgs.some((argument) =>
      !CENTRAL_BROWSER_PROFILE.launch.ignoreDefaultArgs.includes(argument)
    )
  ) {
    throw new Error("LIVE_CHROMIUM_IGNORE_DEFAULT_ARGS_FORBIDDEN");
  }
  for (const argument of options.args ?? []) {
    const normalized = argument.toLocaleLowerCase("en");
    if (normalized.startsWith("--lang") && normalized !== "--lang=es-es") {
      throw new Error("LIVE_CHROMIUM_IDENTITY_ARGUMENT_FORBIDDEN");
    }
    if (
      normalized.startsWith("--disable-blink-features") &&
      normalized !== "--disable-blink-features=automationcontrolled"
    ) {
      throw new Error("LIVE_CHROMIUM_IDENTITY_ARGUMENT_FORBIDDEN");
    }
    if (FORBIDDEN_IDENTITY_ARGUMENTS.some((name) =>
      normalized === name || normalized.startsWith(`${name}=`)
    )) {
      throw new Error("LIVE_CHROMIUM_IDENTITY_ARGUMENT_FORBIDDEN");
    }
  }
  const defaults = createStableLiveBrowserLaunchOptions();
  const defaultIgnored = defaults.ignoreDefaultArgs;
  const requestedIgnored = options.ignoreDefaultArgs;
  const ignoreDefaultArgs = [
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

/** The only production Chromium launcher: bundled engine plus the stable native profile. */
export function launchStealthChromium(
  options: LaunchOptions = {},
): Promise<Browser> {
  return stealthChromium.launch(resolveStealthChromiumLaunchOptions(options));
}
