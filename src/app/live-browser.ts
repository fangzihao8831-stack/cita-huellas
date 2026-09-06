import { createHash } from "node:crypto";
import type { BrowserContextOptions } from "playwright";

import {
  prepareLiveRouteTransport,
  type PreparedLiveRouteTransport,
} from "../network/prepared-live-route-transport.js";
import type { LiveNetworkRoute } from "../network/live-network-route.js";
import {
  canonicalizePublicIpAddress,
  type ExitIpSampleResolution,
} from "../browser/persistence/exit-ip-resolver.js";
import {
  adsPowerLaunchLeaseCleanupComplete,
  adsPowerLaunchPendingCleanupOwner,
  createAdsPowerLiveRuntimeOwner,
  launchAdsPowerLiveRunContext,
  type AdsPowerPendingCleanupOwner,
  type AdsPowerLiveRuntimeOwner,
} from "../browser/adspower/adspower-live-context.js";
import type { ReadyPersistentProfileLease } from "../browser/persistence/index.js";
import type { AdsPowerBrowserSystem } from "../browser/adspower/adspower-types.js";
import {
  acquirePersistentProfile,
  type AcquirePersistentProfileOptions,
} from "../browser/persistence/persistent-profile-registry.js";
import type {
  RunBoundBrowserContext,
  RunContextBinding,
  RunContextCloseOptions,
} from "../runtime/run-browser-context.js";
import {
  latestLiveBrowserRetention,
  type RetainedLiveBrowser,
} from "./live-browser-retention.js";

/** AdsPower owns launch, fingerprint, locale, timezone, and profile storage. */
export const DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS: BrowserContextOptions = Object.freeze({});

export interface LiveBrowserPersistentProfileSettings {
  readonly headless?: boolean;
  /** Schema-v2 AdsPower profile settings. */
  readonly maxProfiles?: number;
  readonly protectedIds?: readonly string[];
  /** Desktop systems eligible when AdsPower creates a new profile. */
  readonly browserSystems?: readonly AdsPowerBrowserSystem[];
  /** Transitional aliases accepted while the batch adapter is migrated. */
  readonly persistentProfiles?: boolean;
  readonly maxPersistentProfiles?: number;
  readonly onExitIpChange?: "switch-profile" | "stop";
}

export interface OpenLiveBrowserRuntimeInput {
  readonly route: LiveNetworkRoute;
  readonly environment: NodeJS.ProcessEnv;
  readonly profileSettings: LiveBrowserPersistentProfileSettings;
  readonly binding: RunContextBinding;
  readonly identityKey: string;
  readonly contextOptions: BrowserContextOptions;
  readonly closeOptions?: RunContextCloseOptions;
  readonly signal?: AbortSignal;
  readonly onProfileSelected?: (selection: LiveBrowserProfileSelection) => void | Promise<void>;
  readonly onProfileSelectionError?: () => void | Promise<void>;
}

export interface LiveBrowserProfileSelection {
  readonly route: string;
  readonly proxyPort: number | null;
  readonly exitIp: string;
  readonly exitIpHash: string;
  readonly logicalProfileId: string;
  readonly adsPowerProfileId: string;
  /** Transitional logical alias; never use this as the remote AdsPower ID. */
  readonly profileId: string;
  readonly profileAction: "CREATED" | "REUSED";
  /** Hash of the Node-side candidate observation; never used as final identity. */
  readonly preflightExitIpHash: string;
  /** Canonical samples observed through the final AdsPower BrowserContext. */
  readonly browserExitSamples: readonly string[];
  readonly browserExitStable: true;
  readonly mappingIdentitySource: "browser";
}

export interface OpenLiveBrowserRuntimeDependencies {
  readonly prepareTransport?: typeof prepareLiveRouteTransport;
  readonly acquireReadyProfile?: typeof acquirePersistentProfile;
  readonly launchAdsPowerSession?: typeof launchAdsPowerLiveRunContext;
  readonly registerPendingCleanup?: (owner: RetainedLiveBrowser) => Promise<void>;
}

export interface OpenedLiveBrowserRuntime {
  readonly session: RunBoundBrowserContext;
  readonly runtime: AdsPowerLiveRuntimeOwner;
}

const REQUIRED_BROWSER_EXIT_SAMPLES = 3;

/** Opens one exclusive AdsPower profile from one prepared route. */
export async function openLiveBrowserRuntime(
  input: OpenLiveBrowserRuntimeInput,
  dependencies: OpenLiveBrowserRuntimeDependencies = {},
): Promise<OpenedLiveBrowserRuntime> {
  const prepareTransport = dependencies.prepareTransport ?? prepareLiveRouteTransport;
  const acquireReadyProfile = dependencies.acquireReadyProfile ??
    acquirePersistentProfile;
  const launchAdsPowerSession = dependencies.launchAdsPowerSession ??
    launchAdsPowerLiveRunContext;
  const registerPendingCleanup = dependencies.registerPendingCleanup ??
    ((owner: RetainedLiveBrowser) => latestLiveBrowserRetention.adoptPending(owner));

  let transport: PreparedLiveRouteTransport | null = null;
  let profileLease: ReadyPersistentProfileLease | null = null;
  let session: RunBoundBrowserContext | null = null;
  let browser: import("playwright").Browser | null = null;
  try {
    throwIfOpenAborted(input.signal);
    transport = await prepareTransport(input.route, input.environment);
    throwIfOpenAborted(input.signal);
    const preflightIdentity = await transport.resolveExitIdentity({
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    throwIfOpenAborted(input.signal);

    const maxProfiles = input.profileSettings.maxProfiles ??
      input.profileSettings.maxPersistentProfiles;
    const proxy = input.route.originalProxy ?? input.route.proxy;
    const acquireOptions: AcquirePersistentProfileOptions = {
      // The preflight address is observation metadata only. Profile identity
      // is selected by the route/proxy fingerprint inside the registry.
      exitAddress: preflightIdentity.address,
      ...(maxProfiles === undefined ? {} : { maxProfiles }),
      ...(input.profileSettings.protectedIds === undefined
        ? {}
        : { protectedIds: input.profileSettings.protectedIds }),
      ...(input.profileSettings.browserSystems === undefined
        ? {}
        : { browserSystems: input.profileSettings.browserSystems }),
      ...(proxy === undefined ? {} : { proxy }),
      ...(input.profileSettings.onExitIpChange === undefined
        ? {}
        : { onExitIpChange: input.profileSettings.onExitIpChange }),
    };
    profileLease = await acquireReadyProfile(acquireOptions);
    throwIfOpenAborted(input.signal);
    const opened = await launchAdsPowerSession({
      headless: input.profileSettings.headless ?? false,
      lease: profileLease,
      binding: input.binding,
      ...(input.closeOptions === undefined ? {} : { closeOptions: input.closeOptions }),
    });
    session = opened.session;
    browser = opened.browser;
    throwIfOpenAborted(input.signal);

    const browserIdentity = await resolveBrowserExitIdentity(
      transport,
      opened.context,
      input.signal,
    );
    throwIfOpenAborted(input.signal);
    const actualAddress = browserIdentity.address;
    // A stable browser exit observation is useful evidence, but it is not a
    // profile identity. A proxy can legitimately rotate its egress address;
    // never rekey, discard, or replace the route's resident Profile here.
    const selection = Object.freeze({
      route: input.route.id,
      proxyPort: selectedProxyPort(input.route),
      exitIp: actualAddress,
      exitIpHash: profileLease.exitIpHash,
      logicalProfileId: profileLease.logicalProfileId,
      adsPowerProfileId: profileLease.adsPowerProfileId,
      profileId: profileLease.logicalProfileId,
      profileAction: profileLease.profileAction,
      preflightExitIpHash: publicExitAddressHash(preflightIdentity.address),
      browserExitSamples: browserIdentity.samples,
      browserExitStable: true as const,
      mappingIdentitySource: "browser" as const,
    });
    try {
      await input.onProfileSelected?.(selection);
    } catch {
      try {
        await input.onProfileSelectionError?.();
      } catch {
        // Observability failures must not change the booking flow.
      }
    }
    const runtime = createAdsPowerLiveRuntimeOwner({
      session,
      browser,
      profileLease,
      transport,
    });
    browser = null;
    profileLease = null;
    transport = null;
    return Object.freeze({ session, runtime });
  } catch (error) {
    let failure = error;
    const launchPendingOwner = adsPowerLaunchPendingCleanupOwner(error);
    if (adsPowerLaunchLeaseCleanupComplete(error)) {
      // The AdsPower attach boundary already stopped and released the lease;
      // retain only the remaining transport cleanup here.
      profileLease = null;
    }
    // A failed AdsPower attach may already own a browser/CDP channel that the
    // launch boundary could not prove closed.  Transfer that owner intact;
    // rebuilding a second partial owner here would bypass its fail-closed
    // CDP check and could stop/release a still-live Profile.
    if (launchPendingOwner !== null) {
      session = null;
      browser = null;
      profileLease = null;
    }
    const partialOwner = launchPendingOwner !== null
      ? createLaunchPendingRuntimeOwner(launchPendingOwner, transport)
      : isProtectedDiscardError(error)
        ? createProtectedPartialRuntimeOwner(session, browser, profileLease, transport)
        : createPartialRuntimeOwner(session, browser, profileLease, transport);
    try {
      await partialOwner.close();
    } catch (cleanupError) {
      // The caller must keep the route lease while this owner is uncertain.
      // If the pending registry itself is unavailable, carry the owner on the
      // original open error so a worker slot can close it before releasing the
      // route instead of treating an empty runtime as fully cleaned up.
      const cleanupAttached = attachFailureDetail(
        failure,
        "cleanupCause",
        cleanupError,
      );
      const ownerAttached = attachFailureDetail(
        failure,
        "pendingCleanupOwner",
        partialOwner,
      );
      let registrationError: unknown;
      try {
        await registerPendingCleanup(partialOwner);
      } catch (caughtRegistrationError) {
        registrationError = caughtRegistrationError;
        attachFailureDetail(
          failure,
          "pendingCleanupRegistrationError",
          registrationError,
        );
      }
      if (!cleanupAttached || !ownerAttached || registrationError !== undefined ||
        !attachFailureDetail(failure, "cleanupUncertain", true)) {
        failure = createUncertainOpenFailure(
          failure,
          partialOwner,
          cleanupError,
          registrationError,
        );
      }
    }
    session = null;
    browser = null;
    profileLease = null;
    transport = null;
    if (input.signal?.aborted) {
      // Keep the stable abort category for callers, but carry the original
      // open failure and any uncertain owner along with it.  Otherwise a
      // partially cleaned AdsPower owner registered above becomes invisible
      // to a worker slot, which could release its route while the profile is
      // still alive.
      const aborted = new Error("LIVE_BROWSER_OPEN_ABORTED", { cause: failure });
      for (const property of [
        "cleanupCause",
        "pendingCleanupOwner",
        "pendingCleanupRegistrationError",
        "cleanupUncertain",
      ]) {
        copyFailureDetail(failure, aborted, property);
      }
      throw aborted;
    }
    throw failure;
  }
}

async function resolveBrowserExitIdentity(
  transport: PreparedLiveRouteTransport,
  context: import("playwright").BrowserContext,
  signal: AbortSignal | undefined,
): Promise<ExitIpSampleResolution> {
  const resolver = transport.resolveExitIdentityInContext;
  if (typeof resolver !== "function") {
    throw browserExitIdentityUnstable(
      new Error("ADSPOWER_BROWSER_EXIT_OBSERVER_UNAVAILABLE"),
    );
  }
  try {
    const observed = await resolver(context, {
      sampleCount: REQUIRED_BROWSER_EXIT_SAMPLES,
      ...(signal === undefined ? {} : { signal }),
    });
    if (
      observed.stable !== true ||
      observed.samples.length < REQUIRED_BROWSER_EXIT_SAMPLES
    ) throw new Error("ADSPOWER_BROWSER_EXIT_SAMPLES_INCOMPLETE");
    const samples = observed.samples.map((sample) =>
      canonicalizePublicIpAddress(sample));
    if (new Set(samples).size !== 1 ||
      canonicalizePublicIpAddress(observed.address) !== samples[0]) {
      throw new Error("ADSPOWER_BROWSER_EXIT_SAMPLES_UNSTABLE");
    }
    return Object.freeze({
      address: samples[0]!,
      samples: Object.freeze(samples),
      stable: true as const,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "LIVE_BROWSER_OPEN_ABORTED") {
      throw error;
    }
    if (signal?.aborted) throw new Error("LIVE_BROWSER_OPEN_ABORTED");
    throw browserExitIdentityUnstable(error);
  }
}

function browserExitIdentityUnstable(cause: unknown): Error {
  return new Error("ADSPOWER_BROWSER_EXIT_UNSTABLE", { cause });
}

function publicExitAddressHash(address: string): string {
  const canonical = canonicalizePublicIpAddress(address);
  return `sha256:${createHash("sha256")
    .update("cita-huellas-browser-exit-v1\0", "utf8")
    .update(canonical, "utf8")
    .digest("hex")}`;
}

function isProtectedDiscardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === "ADSPOWER_PROFILE_DISCARD_PROTECTED") return true;
  return isProtectedDiscardError(error.cause);
}

function selectedProxyPort(
  route: LiveNetworkRoute,
): number | null {
  if (route.kind === "DIRECT") return null;
  const port = route.originalProxy?.port ?? route.proxy?.port;
  if (port === undefined) throw new Error("LIVE_PROXY_PORT_UNAVAILABLE");
  return port;
}

function createPartialRuntimeOwner(
  session: RunBoundBrowserContext | null,
  browser: import("playwright").Browser | null,
  profileLease: ReadyPersistentProfileLease | null,
  transport: PreparedLiveRouteTransport | null,
): RetainedLiveBrowser {
  let closePromise: Promise<void> | null = null;
  const runtimeOwner = session !== null && browser !== null && profileLease !== null
    ? createAdsPowerLiveRuntimeOwner({
        session,
        browser,
        profileLease,
        ...(transport === null ? {} : { transport }),
      })
    : null;
  let profileStopped = profileLease === null;
  let leaseReleased = profileLease === null;
  let transportClosed = transport === null;
  // A profile lease is an exclusive remote owner.  It is safe to stop or
  // release it only after the CDP channel has been observed disconnected.
  // Keep this proof across retries when close() fails or the browser remains
  // connected.
  let cdpDisconnected = browser === null;
  return Object.freeze({
    close: (): Promise<void> => {
      closePromise ??= (async () => {
        if (runtimeOwner !== null) {
          await runtimeOwner.close();
          return;
        }
        let firstError: unknown;
        if (session !== null) {
          try {
            await session.close();
          } catch (error) {
            firstError = error;
          }
        }
        if (browser !== null && !cdpDisconnected) {
          try {
            if (browser.isConnected()) await browser.close();
            if (browser.isConnected()) {
              throw new Error("ADSPOWER_CDP_STILL_CONNECTED");
            }
            cdpDisconnected = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        if (!cdpDisconnected) {
          throw firstError ?? new Error("ADSPOWER_CDP_STILL_CONNECTED");
        }
        if (profileLease !== null && !profileStopped) {
          try {
            await profileLease.stop();
            profileStopped = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        if (profileLease !== null && profileStopped && !leaseReleased) {
          try {
            await profileLease.release();
            leaseReleased = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        if (transport !== null && leaseReleased && !transportClosed) {
          try {
            await transport.close();
            transportClosed = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        if (firstError !== undefined) throw firstError;
      })().catch((error) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    },
  });
}

/** Combines a retryable AdsPower launch owner with the route transport. */
function createLaunchPendingRuntimeOwner(
  launchOwner: AdsPowerPendingCleanupOwner,
  transport: PreparedLiveRouteTransport | null,
): RetainedLiveBrowser {
  let ownerClosed = false;
  let transportClosed = transport === null;
  let closePromise: Promise<void> | null = null;
  return Object.freeze({
    close: (): Promise<void> => {
      closePromise ??= (async () => {
        if (!ownerClosed) {
          await launchOwner.close();
          ownerClosed = true;
        }
        if (transport !== null && !transportClosed) {
          await transport.close();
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

/**
 * Cleanup for a protected candidate is intentionally different from normal
 * failure cleanup: protection forbids the automatic stop as well as delete.
 * We close our CDP handles, release only when AdsPower already proves the
 * profile inactive, and otherwise retain this owner for manual resolution.
 */
function createProtectedPartialRuntimeOwner(
  session: RunBoundBrowserContext | null,
  browser: import("playwright").Browser | null,
  profileLease: ReadyPersistentProfileLease | null,
  transport: PreparedLiveRouteTransport | null,
): RetainedLiveBrowser {
  let closePromise: Promise<void> | null = null;
  let sessionClosed = session === null;
  let browserClosed = browser === null;
  let leaseReleased = profileLease === null;
  let transportClosed = transport === null;
  return Object.freeze({
    close: (): Promise<void> => {
      closePromise ??= (async () => {
        let firstError: unknown;
        if (session !== null && !sessionClosed) {
          try {
            await session.close();
            sessionClosed = true;
          } catch (error) {
            firstError = error;
          }
        }
        if (browser !== null && !browserClosed) {
          try {
            if (browser.isConnected()) await browser.close();
            if (browser.isConnected()) throw new Error("ADSPOWER_CDP_STILL_CONNECTED");
            browserClosed = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        // Never call stop() here: this owner exists only because the remote
        // ID is protected. `release()` itself refuses active profiles.
        // A protected profile cannot be stopped by this cleanup path.  It is
        // still unsafe to release its lease while CDP remains connected.
        if (profileLease !== null && browserClosed && !leaseReleased) {
          try {
            await profileLease.release();
            leaseReleased = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        if (transport !== null && browserClosed && leaseReleased && !transportClosed) {
          try {
            await transport.close();
            transportClosed = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        if (firstError !== undefined) throw firstError;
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

function attachFailureDetail(
  error: unknown,
  property: string,
  value: unknown,
): boolean {
  if (!(error instanceof Error)) return false;
  try {
    const existing = (error as Error & Record<string, unknown>)[property];
    if (existing === value) return true;
    Object.defineProperty(error, property, {
      value,
      configurable: true,
    });
    return true;
  } catch {
    return false;
  }
}

function createUncertainOpenFailure(
  primary: unknown,
  owner: RetainedLiveBrowser,
  cleanupError: unknown,
  registrationError: unknown,
): Error {
  const failure = new Error(
    primary instanceof Error ? primary.message : String(primary),
    primary instanceof Error ? { cause: primary } : undefined,
  );
  Object.defineProperties(failure, {
    cleanupUncertain: { value: true, configurable: true },
    pendingCleanupOwner: { value: owner, configurable: true },
    cleanupCause: { value: cleanupError, configurable: true },
    ...(registrationError === undefined
      ? {}
      : { pendingCleanupRegistrationError: { value: registrationError, configurable: true } }),
  });
  return failure;
}

function copyFailureDetail(
  source: unknown,
  target: Error,
  property: string,
): void {
  if (!(source instanceof Error)) return;
  const value = (source as Error & Record<string, unknown>)[property];
  if (value !== undefined) attachFailureDetail(target, property, value);
}
