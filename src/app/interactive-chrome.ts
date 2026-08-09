import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import type { Browser, LaunchOptions } from "playwright";

import { maximizeExistingBrowserPages } from "../browser/maximized-page.js";
import { STABLE_LIVE_BROWSER_PROFILE } from "../browser/stable-live-profile.js";
import { stealthChromium } from "../browser/stealth-chromium.js";

const CDP_START_TIMEOUT_MS = 15_000;
const PROFILE_PREFIX = "cita-live-chrome-";

export interface InteractiveChromeOptions {
  readonly initialUrl?: string;
  readonly preConnectDelayMs?: number;
}

export async function launchInteractiveChrome(
  options: LaunchOptions,
  interactive: InteractiveChromeOptions = {},
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Browser> {
  if (
    options.channel !== "chrome" ||
    options.headless !== false
  ) {
    return stealthChromium.launch(options);
  }

  const proxyArgument = resolveInteractiveChromeProxyArgument(options.proxy);
  const executable = resolveChromeExecutable(environment);
  const port = await freePort();
  const startupArguments = interactiveStartArguments(interactive.initialUrl);
  const preConnectDelayMs = validPreConnectDelay(interactive.preConnectDelayMs);
  const launchArguments = [...new Set([
    ...STABLE_LIVE_BROWSER_PROFILE.launchArgs,
    ...(options.args ?? []),
  ])];
  const profile = await mkdtemp(join(tmpdir(), PROFILE_PREFIX));
  let child: ChildProcess | null = null;

  try {
    await preparePrivateChromeProfile(profile);
    child = spawn(executable, [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      `--lang=${STABLE_LIVE_BROWSER_PROFILE.locale}`,
      ...(proxyArgument === null ? [] : [proxyArgument]),
      ...launchArguments,
      ...startupArguments,
    ], {
      stdio: "ignore",
      windowsHide: false,
    });
    await waitForCdp(port, child);
    if (preConnectDelayMs > 0) {
      await waitWhileChildRuns(child, preConnectDelayMs);
    }
    const browser = await stealthChromium.connectOverCDP(`http://127.0.0.1:${port}`);
    await maximizeExistingBrowserPages(browser);
    return attachCleanup(browser, child, profile);
  } catch (error) {
    if (child === null) await cleanupProfile(profile);
    else await cleanupChrome(child, profile);
    throw error;
  }
}

function interactiveStartArguments(value: string | undefined): readonly string[] {
  // Chrome otherwise creates a visible default about:blank window. The live
  // attempt then creates its isolated native-identity context in a second
  // window. Start without a window so the fingerprinted context is the only
  // visible booking window.
  if (value === undefined) return ["--no-startup-window"];
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) throw new Error("LIVE_CHROME_INITIAL_URL_INVALID");
  return [url.href];
}

/** Applies privacy preferences only to the disposable profile for this run. */
export async function preparePrivateChromeProfile(profile: string): Promise<void> {
  assertTemporaryProfile(profile);
  const directory = resolve(profile, "Default");
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, "Preferences"), JSON.stringify({
    webrtc: {
      ip_handling_policy: "disable_non_proxied_udp",
      multiple_routes_enabled: false,
      nonproxied_udp_enabled: false,
    },
  }), "utf8");
}

export function resolveInteractiveChromeProxyArgument(
  proxy: LaunchOptions["proxy"],
): string | null {
  if (proxy === undefined) return null;
  if ((proxy.username ?? "") !== "" || (proxy.password ?? "") !== "") {
    throw new Error("LIVE_CHROME_PROXY_CREDENTIALS_UNEXPECTED");
  }
  try {
    const server = new URL(proxy.server);
    if (
      !["http:", "https:", "socks5:"].includes(server.protocol) ||
      !server.hostname ||
      server.username ||
      server.password ||
      (server.pathname !== "" && server.pathname !== "/") ||
      server.search ||
      server.hash
    ) throw new Error("invalid proxy server");
    return `--proxy-server=${server.protocol}//${server.host}`;
  } catch {
    throw new Error("LIVE_CHROME_PROXY_CONFIGURATION_INVALID");
  }
}

function validPreConnectDelay(value: number | undefined): number {
  const delay = value ?? 0;
  if (!Number.isSafeInteger(delay) || delay < 0 || delay > 30_000) {
    throw new Error("LIVE_CHROME_PRECONNECT_DELAY_INVALID");
  }
  return delay;
}

async function waitWhileChildRuns(
  child: ChildProcess,
  milliseconds: number,
): Promise<void> {
  if (child.exitCode !== null) throw new Error("LIVE_CHROME_CDP_START_FAILED");
  await new Promise<void>((resolvePromise, reject) => {
    const timeout = setTimeout(() => {
      child.off("exit", onExit);
      resolvePromise();
    }, milliseconds);
    const onExit = (): void => {
      clearTimeout(timeout);
      reject(new Error("LIVE_CHROME_CDP_START_FAILED"));
    };
    child.once("exit", onExit);
  });
}

export function resolveChromeExecutable(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = environmentValue(
    environment,
    "CITA_CHROME_EXECUTABLE",
    platform,
  )?.trim();
  if (explicit) {
    const executable = resolve(explicit);
    if (!existsSync(executable)) {
      throw new Error("LIVE_CHROME_EXECUTABLE_MISSING");
    }
    return executable;
  }
  const candidates = platform === "win32"
    ? [
        environmentValue(environment, "PROGRAMFILES", platform) && join(
          environmentValue(environment, "PROGRAMFILES", platform)!,
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        ),
        environmentValue(environment, "PROGRAMFILES(X86)", platform) && join(
          environmentValue(environment, "PROGRAMFILES(X86)", platform)!,
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        ),
        environmentValue(environment, "LOCALAPPDATA", platform) && join(
          environmentValue(environment, "LOCALAPPDATA", platform)!,
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        ),
      ]
    : platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          environmentValue(environment, "HOME", platform) && join(
            environmentValue(environment, "HOME", platform)!,
            "Applications",
            "Google Chrome.app",
            "Contents",
            "MacOS",
            "Google Chrome",
          ),
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/opt/google/chrome/chrome",
          "/snap/bin/google-chrome",
          "/snap/bin/chromium",
        ];
  const pathNames = platform === "win32"
    ? ["chrome.exe"]
    : platform === "darwin"
      ? ["google-chrome"]
      : ["google-chrome", "google-chrome-stable", "chromium"];
  const pathSeparator = platform === "win32" ? ";" : ":";
  const fromPath = (environmentValue(environment, "PATH", platform) ?? "")
    .split(pathSeparator)
    .filter(Boolean)
    .flatMap((directory) => pathNames.map((name) => join(directory, name)));
  const executable = [...candidates, ...fromPath]
    .filter((candidate): candidate is string => typeof candidate === "string")
    .map((candidate) => resolve(candidate))
    .find((candidate) => existsSync(candidate));
  if (!executable) throw new Error("LIVE_CHROME_EXECUTABLE_MISSING");
  return executable;
}

function environmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = environment[name];
  if (direct !== undefined || platform !== "win32") return direct;
  const matchingKey = Object.keys(environment).find((key) =>
    key.toLocaleLowerCase("en") === name.toLocaleLowerCase("en")
  );
  return matchingKey === undefined ? undefined : environment[matchingKey];
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("LIVE_CHROME_CDP_PORT_UNAVAILABLE"));
        return;
      }
      server.close((error) => error
        ? reject(error)
        : resolvePromise(address.port));
    });
  });
}

async function waitForCdp(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + CDP_START_TIMEOUT_MS;
  let spawnFailed = false;
  const onSpawnError = (): void => {
    spawnFailed = true;
  };
  child.once("error", onSpawnError);
  try {
    while (Date.now() < deadline) {
      if (spawnFailed || child.exitCode !== null) {
        throw new Error("LIVE_CHROME_CDP_START_FAILED");
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (response.ok) return;
      } catch {
        // Chrome is still starting.
      }
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100));
    }
    throw new Error("LIVE_CHROME_CDP_START_TIMEOUT");
  } finally {
    child.off("error", onSpawnError);
  }
}

function attachCleanup(
  browser: Browser,
  child: ChildProcess,
  profile: string,
): Browser {
  const originalClose = browser.close.bind(browser);
  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      try {
        await originalClose();
      } finally {
        await cleanupChrome(child, profile);
      }
    })();
    return closePromise;
  };
  return new Proxy(browser, {
    get(target, property) {
      if (property === "close") return close;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function cleanupChrome(child: ChildProcess, profile: string): Promise<void> {
  if (child.exitCode === null) {
    try {
      child.kill();
    } catch {
      // The failed process never started.
    }
  }
  await waitForChildExit(child, 2_000);
  await cleanupProfile(profile);
}

async function cleanupProfile(profile: string): Promise<void> {
  assertTemporaryProfile(profile);
  await rm(profile, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}

async function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolvePromise) => {
    const timeout = setTimeout(resolvePromise, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolvePromise();
    });
  });
}

function assertTemporaryProfile(profile: string): void {
  const root = resolve(tmpdir());
  const target = resolve(profile);
  const fromRoot = relative(root, target);
  if (
    !fromRoot.startsWith(PROFILE_PREFIX) ||
    isAbsolute(fromRoot) ||
    fromRoot.startsWith("..")
  ) {
    throw new Error("LIVE_CHROME_PROFILE_PATH_INVALID");
  }
}
