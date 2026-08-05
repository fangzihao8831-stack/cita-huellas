import type { Browser, BrowserContextOptions, LaunchOptions } from "playwright";

import {
  createStableLiveBrowserContextOptions,
  createStableLiveBrowserLaunchOptions,
} from "../browser/stable-live-profile.js";
import {
  launchInteractiveChrome,
  type InteractiveChromeOptions,
} from "./interactive-chrome.js";

export const DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS = Object.freeze(
  createStableLiveBrowserLaunchOptions(),
);

export const DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS: BrowserContextOptions =
  Object.freeze(createStableLiveBrowserContextOptions());

export const LIVE_WEBRTC_IP_ISOLATION_ARGUMENT =
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";

function liveBrowserArguments(...additional: string[]): string[] {
  return [...new Set([
    ...(DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS.args ?? []),
    LIVE_WEBRTC_IP_ISOLATION_ARGUMENT,
    ...additional,
  ])];
}

export function resolveLiveBrowserLaunchOptions(
  environment: NodeJS.ProcessEnv = process.env,
): LaunchOptions {
  const rawProxy = environment.CITA_PROXY_URL?.trim();
  if (environment.CITA_FORCE_DIRECT === "1") {
    if (rawProxy || environment.CITA_REQUIRE_PROXY === "1") {
      throw new Error("LIVE_NETWORK_ROUTE_CONFLICT");
    }
    return {
      ...DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS,
      args: liveBrowserArguments("--no-proxy-server"),
    };
  }
  if (!rawProxy) {
    if (environment.CITA_REQUIRE_PROXY === "1") {
      throw new Error("LIVE_PROXY_REQUIRED");
    }
    return {
      ...DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS,
      args: liveBrowserArguments(),
    };
  }

  try {
    const proxy = new URL(rawProxy);
    if (
      !["http:", "https:", "socks5:"].includes(proxy.protocol) ||
      !proxy.hostname ||
      (proxy.pathname !== "" && proxy.pathname !== "/") ||
      proxy.search ||
      proxy.hash
    ) throw new Error("invalid proxy URL");
    if (proxy.protocol === "socks5:" && (proxy.username || proxy.password)) {
      throw new Error("authenticated SOCKS5 must use the local bridge");
    }
    const credentials = proxy.protocol === "socks5:"
      ? {}
      : {
          username: decodeURIComponent(proxy.username),
          password: decodeURIComponent(proxy.password),
        };
    return {
      ...DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS,
      args: liveBrowserArguments(),
      proxy: {
        server: `${proxy.protocol}//${proxy.host}`,
        ...credentials,
      },
    };
  } catch {
    throw new Error("LIVE_PROXY_CONFIGURATION_INVALID");
  }
}

export async function launchHeadedChrome(
  interactive: InteractiveChromeOptions = {},
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Browser> {
  return launchInteractiveChrome(
    resolveLiveBrowserLaunchOptions(environment),
    interactive,
    environment,
  );
}
