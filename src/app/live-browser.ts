import type { Browser, BrowserContextOptions, LaunchOptions } from "playwright";
import { execFile } from "node:child_process";
import { readdir, readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";

import {
  createStableLiveBrowserContextOptions,
  createStableLiveBrowserLaunchOptions,
} from "../browser/profile/stable-live-profile.js";
import {
  launchInteractiveChromium,
  type InteractiveChromiumOptions,
} from "../browser/profile/interactive-chromium.js";
import {
  parsePreparedRouteDescriptor,
  prepareLiveRouteTransport,
  type PreparedLiveRouteDescriptor,
  type PreparedLiveRouteTransport,
} from "../network/prepared-live-route-transport.js";
import type { LiveNetworkRoute } from "../network/live-network-route.js";
import type { LiveNetworkSettings } from "../network/live-network-settings.js";
import {
  acquireReadyPersistentProfile,
  createLiveBrowserRuntimeOwner,
  launchPersistentLiveRunContext,
  PersistentLaunchCleanupUnprovenError,
  type LiveBrowserRuntimeOwner,
} from "../browser/profile/persistent-live-context.js";
import type { ReadyPersistentProfileLease } from "../browser/persistence/index.js";
import type { AdsPowerBrowserSystem } from "../browser/adspower/adspower-types.js";
import {
  createIsolatedLiveRunContext,
  type RunBoundBrowserContext,
  type RunContextBinding,
} from "../runtime/run-browser-context.js";
import { createContextWithHarFallback } from "../observability/live-har-capture.js";
import {
  latestLiveBrowserRetention,
  type RetainedLiveBrowser,
} from "./live-browser-retention.js";

export const DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS = Object.freeze(
  createStableLiveBrowserLaunchOptions(),
);

export const DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS: BrowserContextOptions =
  Object.freeze(createStableLiveBrowserContextOptions());

export const LIVE_WEBRTC_IP_ISOLATION_ARGUMENT =
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";

export type LiveBrowserPersistentProfileSettings = Pick<
  LiveNetworkSettings,
  "persistentProfiles" | "maxPersistentProfiles" | "onExitIpChange"
> & {
  readonly browserSystems?: readonly AdsPowerBrowserSystem[];
};

export interface OpenLiveBrowserRuntimeInput {
  readonly route: LiveNetworkRoute;
  readonly environment: NodeJS.ProcessEnv;
  readonly profileSettings: LiveBrowserPersistentProfileSettings;
  readonly binding: RunContextBinding;
  readonly identityKey: string;
  readonly contextOptions: BrowserContextOptions;
  readonly signal?: AbortSignal;
}

export interface OpenLiveBrowserRuntimeDependencies {
  readonly prepareTransport?: typeof prepareLiveRouteTransport;
  readonly acquireReadyProfile?: typeof acquireReadyPersistentProfile;
  readonly launchPersistentSession?: typeof launchPersistentLiveRunContext;
  readonly launchEphemeralBrowser?: (
    route: PreparedLiveRouteDescriptor,
  ) => Promise<Browser>;
  readonly createEphemeralSession?: typeof createIsolatedLiveRunContext;
  readonly registerPendingCleanup?: (owner: RetainedLiveBrowser) => Promise<void>;
  readonly confirmProfileDisconnected?: (userDataDir: string) => Promise<boolean>;
}

export interface OpenedLiveBrowserRuntime {
  readonly session: RunBoundBrowserContext;
  readonly runtime: LiveBrowserRuntimeOwner;
}

function liveBrowserArguments(...additional: string[]): string[] {
  return [...new Set([
    ...(DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS.args ?? []),
    LIVE_WEBRTC_IP_ISOLATION_ARGUMENT,
    ...additional,
  ])];
}

function liveBrowserLaunchOptions(...additionalArguments: string[]): LaunchOptions {
  const ignored = DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS.ignoreDefaultArgs;
  return {
    ...DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS,
    args: liveBrowserArguments(...additionalArguments),
    ...(Array.isArray(ignored)
      ? { ignoreDefaultArgs: [...ignored] }
      : ignored === undefined ? {} : { ignoreDefaultArgs: ignored }),
  };
}

export function resolveLiveBrowserLaunchOptions(
  environment: NodeJS.ProcessEnv = process.env,
): LaunchOptions {
  return resolveLiveBrowserLaunchOptionsForRoute(
    parsePreparedRouteDescriptor(environment),
  );
}

export function resolveLiveBrowserLaunchOptionsForRoute(
  route: PreparedLiveRouteDescriptor,
): LaunchOptions {
  if (route.kind === "DIRECT") {
    return liveBrowserLaunchOptions("--no-proxy-server");
  }
  return {
    ...liveBrowserLaunchOptions(),
    proxy: { ...route.proxy },
  };
}

export async function launchHeadedChromium(
  interactive: InteractiveChromiumOptions = {},
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Browser> {
  return launchInteractiveChromium(
    resolveLiveBrowserLaunchOptions(environment),
    interactive,
  );
}

export async function launchHeadedChromiumForRoute(
  route: PreparedLiveRouteDescriptor,
  interactive: InteractiveChromiumOptions = {},
): Promise<Browser> {
  return launchInteractiveChromium(
    resolveLiveBrowserLaunchOptionsForRoute(route),
    interactive,
  );
}

/**
 * Opens either persistent or isolated Chromium from one prepared route and
 * transfers all resources to one idempotent runtime owner.
 */
export async function openLiveBrowserRuntime(
  input: OpenLiveBrowserRuntimeInput,
  dependencies: OpenLiveBrowserRuntimeDependencies = {},
): Promise<OpenedLiveBrowserRuntime> {
  const prepareTransport = dependencies.prepareTransport ?? prepareLiveRouteTransport;
  const acquireReadyProfile = dependencies.acquireReadyProfile ??
    acquireReadyPersistentProfile;
  const launchPersistentSession = dependencies.launchPersistentSession ??
    launchPersistentLiveRunContext;
  const launchEphemeralBrowser = dependencies.launchEphemeralBrowser ??
    ((route) => launchHeadedChromiumForRoute(route));
  const createEphemeralSession = dependencies.createEphemeralSession ??
    createIsolatedLiveRunContext;
  const registerPendingCleanup = dependencies.registerPendingCleanup ??
    ((owner: RetainedLiveBrowser) => latestLiveBrowserRetention.adoptPending(owner));
  const confirmProfileDisconnected = dependencies.confirmProfileDisconnected ??
    confirmPersistentProfileDisconnected;

  let transport: PreparedLiveRouteTransport | null = null;
  let profileLease: ReadyPersistentProfileLease | null = null;
  let browser: Browser | null = null;
  let session: RunBoundBrowserContext | null = null;
  try {
    throwIfOpenAborted(input.signal);
    transport = await prepareTransport(input.route, input.environment);
    throwIfOpenAborted(input.signal);
    const identity = await transport.resolveExitIdentity({
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    throwIfOpenAborted(input.signal);

    if (input.profileSettings.persistentProfiles) {
      profileLease = await acquireReadyProfile({
          exitAddress: identity.address,
          maxPersistentProfiles: input.profileSettings.maxPersistentProfiles,
          ...(input.profileSettings.browserSystems === undefined
            ? {}
            : { browserSystems: input.profileSettings.browserSystems }),
          onExitIpChange: input.profileSettings.onExitIpChange,
      }, {}, input.signal);
      throwIfOpenAborted(input.signal);
      session = await launchPersistentSession({
          userDataDir: profileLease.userDataDir,
          binding: input.binding,
          launchOptions: resolveLiveBrowserLaunchOptionsForRoute(transport.route),
          contextOptions: input.contextOptions,
      });
      throwIfOpenAborted(input.signal);
      const runtime = createLiveBrowserRuntimeOwner({
        session,
        profileLease,
        transport,
        confirmProfileDisconnected,
      });
      profileLease = null;
      transport = null;
      return Object.freeze({ session, runtime });
    }

    browser = await launchEphemeralBrowser(transport.route);
    throwIfOpenAborted(input.signal);
    session = await createContextWithHarFallback(
      input.contextOptions,
      (contextOptions) => createEphemeralSession(
        browser!,
        input.binding,
        contextOptions,
        { identityKey: input.identityKey },
      ),
    );
    throwIfOpenAborted(input.signal);
    const ownedBrowser = browser;
    const ownedTransport = transport;
    const runtime = createLiveBrowserRuntimeOwner({
      session,
      closeBrowser: () => ownedBrowser.close(),
      transport: ownedTransport,
    });
    browser = null;
    transport = null;
    return Object.freeze({ session, runtime });
  } catch (error) {
    if (error instanceof PersistentLaunchCleanupUnprovenError &&
        profileLease !== null && transport !== null) {
      const strandedLease = profileLease;
      const strandedTransport = transport;
      await registerPendingCleanup(createUnprovenLaunchCleanupOwner(
        strandedLease,
        strandedTransport,
        confirmProfileDisconnected,
      ));
      profileLease = null;
      transport = null;
    } else {
      const partialOwner = createPartialRuntimeOwner(
        session,
        browser,
        profileLease,
        transport,
        confirmProfileDisconnected,
      );
      try {
        await partialOwner.close();
      } catch {
        await registerPendingCleanup(partialOwner);
      }
      session = null;
      browser = null;
      profileLease = null;
      transport = null;
    }
    if (input.signal?.aborted) throw new Error("LIVE_BROWSER_OPEN_ABORTED");
    throw error;
  }
}

function createUnprovenLaunchCleanupOwner(
  lease: ReadyPersistentProfileLease,
  transport: PreparedLiveRouteTransport,
  confirmDisconnected: (userDataDir: string) => Promise<boolean>,
): RetainedLiveBrowser {
  let leaseReleased = false;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  return Object.freeze({
    close: (): Promise<void> => {
      if (closed) return Promise.resolve();
      closePromise ??= (async () => {
        if (!await confirmDisconnected(lease.userDataDir)) {
          throw new Error("PERSISTENT_CHROMIUM_CLEANUP_STILL_UNPROVEN");
        }
        if (!leaseReleased) {
          await lease.release();
          leaseReleased = true;
        }
        await transport.close();
        closed = true;
      })().catch((cleanupError) => {
        closePromise = null;
        throw cleanupError;
      });
      return closePromise;
    },
  });
}

export async function confirmPersistentProfileDisconnected(
  userDataDir: string,
): Promise<boolean> {
  const target = await canonicalProfilePath(userDataDir);
  if (process.platform === "linux") {
    try {
      const entries = await readdir("/proc", { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        let command: Buffer;
        try {
          command = await readFile(`/proc/${entry.name}/cmdline`);
        } catch (error) {
          if (isMissingProcessError(error)) continue;
          return false;
        }
        const arguments_ = command.toString("utf8").split("\0").filter(Boolean);
        for (const argument of arguments_) {
          if (!argument.startsWith("--user-data-dir=")) continue;
          if (await profilePathsEqual(argument.slice("--user-data-dir=".length), target)) {
            return false;
          }
        }
      }
      return true;
    } catch {
      return false;
    }
  }
  if (process.platform !== "win32") return false;
  return new Promise((resolveProbe) => {
    const script = [
      "$commands=@(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.CommandLine } | ForEach-Object { $_.CommandLine })",
      "$commands | ConvertTo-Json -Compress",
    ].join("; ");
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: 10_000,
      windowsHide: true,
    }, async (error, stdout) => {
      if (error !== null) return resolveProbe(false);
      try {
        const parsed = JSON.parse(stdout) as string | string[] | null;
        const commands = parsed === null ? [] : Array.isArray(parsed) ? parsed : [parsed];
        for (const command of commands) {
          if (await windowsCommandLineUsesProfile(command, target)) return resolveProbe(false);
        }
        resolveProbe(true);
      } catch {
        resolveProbe(false);
      }
    });
  });
}

export function parseWindowsCommandLine(commandLine: string): string[] {
  const arguments_: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < commandLine.length; index += 1) {
    const character = commandLine[index]!;
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (/\s/.test(character) && !quoted) {
      if (current !== "") arguments_.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (current !== "") arguments_.push(current);
  return arguments_;
}

export async function windowsCommandLineUsesProfile(
  commandLine: string,
  target: string,
): Promise<boolean> {
  const canonicalTarget = await canonicalProfilePath(target);
  for (const argument of parseWindowsCommandLine(commandLine)) {
    if (!argument.startsWith("--user-data-dir=")) continue;
    if (await profilePathsEqual(argument.slice("--user-data-dir=".length), canonicalTarget)) {
      return true;
    }
  }
  return false;
}

async function canonicalProfilePath(path: string): Promise<string> {
  const absolute = resolve(path);
  return realpath(absolute).catch(() => absolute);
}

async function profilePathsEqual(candidate: string, canonicalTarget: string): Promise<boolean> {
  const canonicalCandidate = await canonicalProfilePath(candidate);
  return process.platform === "win32"
    ? canonicalCandidate.toLocaleLowerCase("en") === canonicalTarget.toLocaleLowerCase("en")
    : canonicalCandidate === canonicalTarget;
}

function isMissingProcessError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    ["ENOENT", "ESRCH"].includes(String((error as { code?: unknown }).code));
}

function createPartialRuntimeOwner(
  session: RunBoundBrowserContext | null,
  browser: Browser | null,
  profileLease: ReadyPersistentProfileLease | null,
  transport: PreparedLiveRouteTransport | null,
  confirmProfileDisconnected: (userDataDir: string) => Promise<boolean>,
): RetainedLiveBrowser {
  let sessionClosed = session === null;
  let browserClosed = browser === null && profileLease === null;
  let leaseReleased = profileLease === null;
  let transportClosed = transport === null;
  let closePromise: Promise<void> | null = null;
  return Object.freeze({
    close: (): Promise<void> => {
      closePromise ??= (async () => {
        let firstError: unknown;
        if (!sessionClosed) {
          try {
            await session!.close();
            sessionClosed = true;
          } catch (error) {
            firstError = error;
          }
        }
        if (!browserClosed) {
          const persistentContext = session?.browserContext as ({
            browser?: () => Browser | null;
          }) | undefined;
          const persistentBrowser = profileLease === null ||
              typeof persistentContext?.browser !== "function"
            ? null
            : persistentContext.browser();
          const ownedBrowser = browser ?? persistentBrowser ?? null;
          try {
            if (ownedBrowser !== null) {
              const wasConnected = typeof ownedBrowser.isConnected === "function"
                ? ownedBrowser.isConnected()
                : true;
              let browserCloseError: unknown;
              if (wasConnected) {
                try {
                  await ownedBrowser.close();
                } catch (error) {
                  browserCloseError = error;
                }
              }
              if (typeof ownedBrowser.isConnected === "function") {
                let stillConnected: boolean;
                try {
                  stillConnected = ownedBrowser.isConnected();
                } catch (error) {
                  throw new Error("BROWSER_CLEANUP_UNPROVEN", {
                    cause: browserCloseError ?? error,
                  });
                }
                if (stillConnected) {
                  throw browserCloseError ?? new Error("BROWSER_STILL_CONNECTED");
                }
              } else if (browserCloseError !== undefined) {
                throw browserCloseError;
              }
              browserClosed = true;
              sessionClosed = true;
            } else if (sessionClosed || profileLease === null) {
              browserClosed = true;
            } else if (await confirmProfileDisconnected(profileLease.userDataDir)) {
              browserClosed = true;
              sessionClosed = true;
            } else {
              throw new Error("PERSISTENT_BROWSER_CLEANUP_UNPROVEN", { cause: firstError });
            }
          } catch (error) {
            firstError ??= error;
          }
        }
        if (!browserClosed || !sessionClosed) throw firstError ?? new Error("BROWSER_CLEANUP_UNPROVEN");
        if (!leaseReleased) {
          await profileLease!.release();
          leaseReleased = true;
        }
        if (!transportClosed) {
          await transport!.close();
          transportClosed = true;
        }
      })().catch((error) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    },
  });
}

function throwIfOpenAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("LIVE_BROWSER_OPEN_ABORTED");
}
