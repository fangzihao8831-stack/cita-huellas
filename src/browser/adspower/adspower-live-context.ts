import type {
  Browser,
  BrowserContext,
  Page,
} from "playwright";
import { chromium as playwrightChromium } from "playwright";

import type { ReadyPersistentProfileLease } from "../persistence/persistent-profile-registry.js";
import {
  bindPersistentRunContextWithBlankPage,
  type RunBoundBrowserContext,
  type RunContextBinding,
  type RunContextCloseOptions,
} from "../../runtime/run-browser-context.js";
import { createMaximizedPage, markHeadlessContext } from "../profile/maximized-page.js";

const ADSPOWER_LEASE_CLEANUP_COMPLETE = Symbol("adspowerLeaseCleanupComplete");

interface LeaseCleanupMarkedError extends Error {
  readonly [ADSPOWER_LEASE_CLEANUP_COMPLETE]?: boolean;
}

/** Retryable owner for a failed AdsPower attach. */
export interface AdsPowerPendingCleanupOwner {
  readonly close: () => Promise<void>;
  /** True only after stop and release have both been proven complete. */
  readonly leaseCleanupComplete?: boolean;
}

/** The browser object returned by AdsPower's CDP endpoint. */
export interface AdsPowerLiveContext {
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly session: RunBoundBrowserContext;
}

export interface LaunchAdsPowerLiveContextOptions {
  readonly headless?: boolean;
  readonly lease: ReadyPersistentProfileLease;
  readonly binding: RunContextBinding;
  readonly closeOptions?: RunContextCloseOptions;
}

export interface AdsPowerLiveContextDependencies {
  readonly connectOverCDP?: (
    endpoint: string,
  ) => Promise<Browser>;
  readonly createMaximizedPage?: (context: BrowserContext) => Promise<Page>;
}

/** Whether a failed launch already completed the lease stop/release sequence. */
export function adsPowerLaunchLeaseCleanupComplete(error: unknown): boolean {
  return error instanceof Error &&
    (error as LeaseCleanupMarkedError)[ADSPOWER_LEASE_CLEANUP_COMPLETE] === true;
}

/**
 * Starts an already-leased AdsPower profile and binds its default CDP context
 * to one booking run. AdsPower owns the context's storage and fingerprint;
 * this boundary only adopts a page for Playwright automation.
 */
export async function launchAdsPowerLiveRunContext(
  options: LaunchAdsPowerLiveContextOptions,
  dependencies: AdsPowerLiveContextDependencies = {},
): Promise<AdsPowerLiveContext> {
  const connectOverCDP = dependencies.connectOverCDP ??
    ((endpoint: string) => playwrightChromium.connectOverCDP(endpoint));
  const makePage = dependencies.createMaximizedPage ?? createMaximizedPage;
  let browser: Browser | null = null;
  let session: RunBoundBrowserContext | null = null;
  try {
    const started = await options.lease.start({
      headless: options.headless ?? false,
    });
    const cdpUrl = started.cdpUrl.trim();
    if (cdpUrl === "") {
      throw new Error("ADSPOWER_CDP_URL_MISSING");
    }
    if (started.profileId !== options.lease.adsPowerProfileId) {
      throw new Error("ADSPOWER_PROFILE_ID_MISMATCH");
    }
    browser = await connectOverCDP(cdpUrl);
    const contexts = browser.contexts();
    if (contexts.length === 0) throw new Error("ADSPOWER_DEFAULT_CONTEXT_MISSING");
    if (contexts.length !== 1) throw new Error("ADSPOWER_DEFAULT_CONTEXT_AMBIGUOUS");
    const context = contexts[0]!;
    if (options.headless === true) markHeadlessContext(context);
    // AdsPower can restore tabs from the profile. Create the replacement page
    // before closing restored tabs: headed AdsPower exits when its last page
    // disappears, so the context must never pass through zero pages. Cookies
    // and storage remain intentionally intact.
    const restoredPages = [...context.pages()];
    const page = await makePage(context);
    await Promise.all(
      restoredPages
        .filter((restoredPage) => restoredPage !== page)
        .map((restoredPage) => restoredPage.close()),
    );
    session = await bindPersistentRunContextWithBlankPage(
      context,
      options.binding,
      page,
      options.closeOptions,
    );
    return Object.freeze({ browser, context, page, session });
  } catch (error) {
    const cleanupOwner = createLaunchCleanupOwner(browser, session, options.lease);
    let cleanupError: unknown;
    try {
      // A failed attach still owns every resource created so far.  The owner
      // proves the CDP channel is disconnected before it ever stops/releases
      // the remote Profile; if that proof is unavailable it remains retryable.
      await cleanupOwner.close();
    } catch (caughtCleanupError) {
      cleanupError = caughtCleanupError;
    }
    throw markLeaseCleanup(
      error,
      cleanupOwner.leaseCleanupComplete === true,
      cleanupError === undefined ? undefined : cleanupOwner,
      cleanupError,
    );
  }
}

export function adsPowerLaunchPendingCleanupOwner(
  error: unknown,
): AdsPowerPendingCleanupOwner | null {
  if (!(error instanceof Error)) return null;
  const candidate = (error as Error & {
    readonly pendingCleanupOwner?: unknown;
  }).pendingCleanupOwner;
  return isPendingCleanupOwner(candidate) ? candidate : null;
}

function markLeaseCleanup(
  error: unknown,
  complete: boolean,
  pendingOwner?: AdsPowerPendingCleanupOwner,
  cleanupError?: unknown,
): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  let target = failure;
  let markerAttached = false;
  try {
    Object.defineProperty(target, ADSPOWER_LEASE_CLEANUP_COMPLETE, {
      value: complete,
      configurable: true,
    });
    markerAttached = true;
  } catch {
    // Wrap below so a sealed platform error cannot hide cleanup state.
  }
  let ownerAttached = pendingOwner === undefined;
  let cleanupAttached = cleanupError === undefined;
  if (pendingOwner !== undefined) {
    ownerAttached = defineFailureDetail(target, "pendingCleanupOwner", pendingOwner);
  }
  if (cleanupError !== undefined) {
    cleanupAttached = defineFailureDetail(target, "cleanupCause", cleanupError);
  }
  if (!markerAttached || !ownerAttached || !cleanupAttached) {
    target = new Error(failure.message, { cause: failure });
    Object.defineProperty(target, ADSPOWER_LEASE_CLEANUP_COMPLETE, {
      value: complete,
      configurable: true,
    });
    if (pendingOwner !== undefined) {
      Object.defineProperty(target, "pendingCleanupOwner", {
        value: pendingOwner,
        configurable: true,
      });
    }
    if (cleanupError !== undefined) {
      Object.defineProperty(target, "cleanupCause", {
        value: cleanupError,
        configurable: true,
      });
    }
  }
  return target;
}

function defineFailureDetail(error: Error, property: string, value: unknown): boolean {
  try {
    Object.defineProperty(error, property, { value, configurable: true });
    return true;
  } catch {
    return false;
  }
}

function isPendingCleanupOwner(value: unknown): value is AdsPowerPendingCleanupOwner {
  return typeof value === "object" && value !== null &&
    typeof (value as { readonly close?: unknown }).close === "function";
}

export interface AdsPowerLiveRuntimeOwnerInput {
  readonly session: RunBoundBrowserContext;
  readonly browser: Browser;
  readonly profileLease: ReadyPersistentProfileLease;
  readonly transport?: { close(): Promise<void> };
  readonly createMaximizedPage?: (context: BrowserContext) => Promise<Page>;
}

export interface AdsPowerLiveRuntimeOwner {
  /** The active run binding. It changes only after resetForReuse succeeds. */
  readonly session: RunBoundBrowserContext;
  /** Stable remote identity held by this worker slot. */
  readonly adsPowerProfileId: string;
  /** Bind a fresh run to the existing AdsPower BrowserContext. */
  readonly openRun: (binding: RunContextBinding) => Promise<RunBoundBrowserContext>;
  /** End the active run while preserving the AdsPower profile/browser process. */
  readonly resetForReuse: () => Promise<void>;
  /**
   * Close the browser and delete the route profile after a definitive site
   * rejection, including a verified Shadow Ban.
   */
  readonly discardForRejection: () => Promise<void>;
  /** True once a requested rejection discard has proven delete and release. */
  readonly rejectionCleanupComplete: boolean;
  close(): Promise<void>;
}

interface RuntimeCloseState {
  sessionClosed: boolean;
  cdpDisconnected: boolean;
  profileStopped: boolean;
  profileReleaseStarted: boolean;
  profileReleaseSucceeded: boolean;
  leaseReleased: boolean;
  rejectionDeleted: boolean;
  transportClosed: boolean;
}

/**
 * Owns the complete AdsPower runtime. Stop/release are never skipped merely
 * because Playwright reported a close error; release is attempted only after
 * the lease proves the remote profile inactive.
 */
export function createAdsPowerLiveRuntimeOwner(
  input: AdsPowerLiveRuntimeOwnerInput,
): AdsPowerLiveRuntimeOwner {
  const context = input.session.browserContext;
  let activeSession: RunBoundBrowserContext | null = input.session;
  let runtimeClosed = false;
  let rejectionDiscardRequested = false;
  let closePromise: Promise<void> | null = null;
  let rejectionPromise: Promise<void> | null = null;
  let lastRejectionFailure: unknown;
  let rejectionFailureRecorded = false;
  let operationTail: Promise<void> = Promise.resolve();
  const state: RuntimeCloseState = {
    sessionClosed: false,
    cdpDisconnected: false,
    profileStopped: false,
    profileReleaseStarted: false,
    profileReleaseSucceeded: false,
    leaseReleased: false,
    rejectionDeleted: false,
    transportClosed: input.transport === undefined,
  };
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = operationTail.then(operation, operation);
    operationTail = result.then(() => undefined, () => undefined);
    return result;
  };
  return Object.freeze({
    get session(): RunBoundBrowserContext {
      if (activeSession === null) {
        throw new Error("ADSPOWER_RUNTIME_RUN_NOT_ACTIVE");
      }
      return activeSession;
    },
    adsPowerProfileId: input.profileLease.adsPowerProfileId,
    get rejectionCleanupComplete(): boolean {
      return rejectionDiscardRequested && state.rejectionDeleted && state.leaseReleased;
    },
    openRun: (binding: RunContextBinding): Promise<RunBoundBrowserContext> =>
      enqueue(async (): Promise<RunBoundBrowserContext> => {
        if (runtimeClosed) throw new Error("ADSPOWER_RUNTIME_CLOSED");
        if (activeSession !== null) throw new Error("ADSPOWER_RUNTIME_RUN_ACTIVE");
        // resetForReuse leaves exactly one about:blank parked page.  Adopt it
        // directly; creating another page or closing this one would briefly
        // leave AdsPower with no tabs and can terminate the profile.
        const pages = context.pages();
        if (pages.length !== 1) {
          throw new Error("ADSPOWER_PARKED_PAGE_MISSING");
        }
        const page = pages[0]!;
        if (page.url() !== "about:blank") {
          throw new Error("ADSPOWER_PARKED_PAGE_INVALID");
        }
        const session = await bindPersistentRunContextWithBlankPage(
          context,
          binding,
          page,
        );
        // close() marks the owner terminal synchronously.  Do not let an
        // in-flight bind become active after that fence was raised; the queued
        // close operation will tear this session down exactly once.
        activeSession = session;
        state.sessionClosed = false;
        if (runtimeClosed) throw new Error("ADSPOWER_RUNTIME_CLOSED");
        return session;
      }),
    resetForReuse: (): Promise<void> => enqueue(async (): Promise<void> => {
      if (runtimeClosed) throw new Error("ADSPOWER_RUNTIME_CLOSED");
      if (activeSession === null) return;
      await activeSession.resetForReuse();
      activeSession = null;
      state.sessionClosed = true;
    }),
    discardForRejection: (): Promise<void> => {
      runtimeClosed = true;
      rejectionDiscardRequested = true;
      if (rejectionPromise !== null) return rejectionPromise;
      if (state.profileReleaseStarted) {
        if (state.leaseReleased) {
          return Promise.reject(new Error("ADSPOWER_PROFILE_DISCARD_LEASE_RELEASED"));
        }
        const genericCloseInFlight = closePromise !== null;
        const rejection = (async (): Promise<void> => {
          if (input.profileLease.discardForRejection === undefined) {
            throw new Error("ADSPOWER_PROFILE_DISCARD_UNAVAILABLE");
          }
          await input.profileLease.discardForRejection();
          assertProfileLeaseReleased(input.profileLease);
          // The lease's rejection operation is the authoritative delete plus
          // release transaction. Ordinary stop/release cannot satisfy this proof.
          state.rejectionDeleted = true;
          state.profileStopped = true;
          // A late discard that races an in-flight generic close must let that
          // close observe the destructive result before it can finish. If the
          // generic attempt has already failed, this successful retry owns the
          // remaining terminal close and may start a fresh close operation.
          if (state.profileReleaseSucceeded || !genericCloseInFlight) {
            state.leaseReleased = true;
          }
          if (!genericCloseInFlight) await startClose();
        })().catch((error) => {
          lastRejectionFailure = error;
          rejectionFailureRecorded = true;
          rejectionPromise = null;
          throw error;
        });
        rejectionPromise = rejection;
        return rejection;
      }
      return startClose();
    },
    close: (): Promise<void> => {
      runtimeClosed = true;
      return startClose();
    },
  });

  function startClose(): Promise<void> {
    closePromise ??= enqueue(() => closeAdsPowerRuntime(
      input,
      state,
      () => activeSession,
      () => rejectionDiscardRequested,
      () => { state.profileReleaseStarted = true; },
      async () => {
        if (state.rejectionDeleted) return;
        if (rejectionPromise !== null) {
          await rejectionPromise;
          if (state.rejectionDeleted) return;
        }
        if (rejectionFailureRecorded) throw lastRejectionFailure;
        throw new Error("ADSPOWER_PROFILE_DISCARD_REQUIRED");
      },
    )).catch((error) => {
      closePromise = null;
      throw error;
    });
    return closePromise;
  }
}

async function closeAdsPowerRuntime(
  input: AdsPowerLiveRuntimeOwnerInput,
  state: RuntimeCloseState,
  activeSession: () => RunBoundBrowserContext | null = () => input.session,
  shouldDiscardForRejection: () => boolean = () => false,
  onProfileReleaseStarted: () => void = () => undefined,
  waitForRejectionCleanup: () => Promise<void> = async () => undefined,
): Promise<void> {
  let firstError: unknown;
  if (!state.sessionClosed) {
    try {
      await (activeSession() ?? input.session).close();
      state.sessionClosed = true;
    } catch (error) {
      firstError = error;
    }
  }

  if (!state.cdpDisconnected) {
    try {
      const connected = input.browser.isConnected();
      if (connected) {
        try {
          await input.browser.close();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (input.browser.isConnected()) {
        throw firstError ?? new Error("ADSPOWER_CDP_STILL_CONNECTED");
      }
      state.cdpDisconnected = true;
    } catch (error) {
      firstError ??= error;
    }
  }

  // A connected CDP channel is evidence that the AdsPower owner may still be
  // alive. Do not stop or release its profile until the browser close is
  // observed to have disconnected; doing so could let another worker acquire
  // the same remote profile while this owner still has a live transport.
  if (!state.cdpDisconnected) {
    throw firstError ?? new Error("ADSPOWER_CDP_STILL_CONNECTED");
  }

  // The profile API is authoritative only after the local CDP owner is known
  // to be disconnected. Release remains fail-closed while that proof is
  // missing.
  const discardForRejection = async (): Promise<void> => {
    if (state.rejectionDeleted) return;
    try {
      if (input.profileLease.discardForRejection === undefined) {
        throw new Error("ADSPOWER_PROFILE_DISCARD_UNAVAILABLE");
      }
      await input.profileLease.discardForRejection();
      assertProfileLeaseReleased(input.profileLease);
      // The lease's rejection operation is the authoritative delete plus
      // release transaction. Ordinary stop/release cannot satisfy this proof.
      state.rejectionDeleted = true;
      state.profileStopped = true;
      state.leaseReleased = true;
    } catch (error) {
      // Protected/active/unknown profiles must remain mapped. A refusal is
      // not permission to fall back to ordinary stop/release: doing so would
      // turn a failed rejection delete into an unsafe profile mutation.
      throw firstError ?? error;
    }
  };

  // Re-read the destructive intent after every awaited browser operation. A
  // generic close may already be blocked in session/CDP shutdown when a
  // stronger rejection request arrives; that request must upgrade this same
  // serialized operation before stop/release can happen.
  if (shouldDiscardForRejection()) await discardForRejection();
  if (!state.profileStopped && !state.rejectionDeleted) {
    try {
      await input.profileLease.stop();
      state.profileStopped = true;
    } catch (error) {
      firstError ??= error;
    }
  }
  if (!state.profileStopped) {
    throw firstError ?? new Error("ADSPOWER_PROFILE_INACTIVITY_UNPROVEN");
  }

  // A stopped remote profile plus a disconnected CDP channel proves that
  // the run's context is gone, even if Playwright's close raced the shutdown.
  // Do not retry an already-dead session or turn that stale local error into
  // a fatal batch failure. Lease and transport failures below remain fatal.
  state.sessionClosed = true;
  firstError = undefined;

  if (shouldDiscardForRejection()) await discardForRejection();
  if (!state.leaseReleased && !state.rejectionDeleted) {
    let releaseSucceeded = false;
    try {
      onProfileReleaseStarted();
      await input.profileLease.release();
      assertProfileLeaseReleased(input.profileLease);
      releaseSucceeded = true;
      state.profileReleaseSucceeded = true;
    } catch (error) {
      firstError ??= error;
    }
    if (releaseSucceeded) {
      // The release call may have been entered before a destructive intent
      // arrived. Keep its result pending until that intent proves deletion;
      // otherwise a failed delete would permanently lose the owner needed for
      // retry.
      if (shouldDiscardForRejection()) await waitForRejectionCleanup();
      state.leaseReleased = true;
    }
  }
  if (!state.leaseReleased) throw firstError ?? new Error("ADSPOWER_PROFILE_RELEASE_FAILED");

  if (!state.transportClosed) {
    await input.transport!.close();
    state.transportClosed = true;
  }
  if (firstError !== undefined) throw firstError;
}

function createLaunchCleanupOwner(
  browser: Browser | null,
  session: RunBoundBrowserContext | null,
  profileLease: ReadyPersistentProfileLease,
): AdsPowerPendingCleanupOwner {
  let sessionClosed = session === null;
  let cdpDisconnected = browser === null;
  let profileStopped = false;
  let leaseReleased = false;
  let closePromise: Promise<void> | null = null;
  const owner: AdsPowerPendingCleanupOwner = {
    get leaseCleanupComplete(): boolean {
      return profileStopped && leaseReleased;
    },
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
        if (browser !== null && !cdpDisconnected) {
          try {
            if (browser.isConnected()) await browser.close();
            if (browser.isConnected()) throw new Error("ADSPOWER_CDP_STILL_CONNECTED");
            cdpDisconnected = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        // A profile lease is never released while the CDP owner might still
        // be live. This is the fail-closed boundary for partial attaches.
        if (!cdpDisconnected) {
          throw firstError ?? new Error("ADSPOWER_CDP_STILL_CONNECTED");
        }
        if (!profileStopped) {
          try {
            await profileLease.stop();
            profileStopped = true;
          } catch (error) {
            firstError ??= error;
          }
        }
        if (profileStopped && !leaseReleased) {
          try {
            await profileLease.release();
            assertProfileLeaseReleased(profileLease);
            leaseReleased = true;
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
  };
  return Object.freeze(owner);
}

function assertProfileLeaseReleased(profileLease: ReadyPersistentProfileLease): void {
  // Older test-only adapters do not expose the optional observation. The
  // production registry lease always does, and a positive observation after
  // release is never accepted as terminal cleanup proof.
  if (profileLease.isActuallyHeld === true) {
    throw new Error("PERSISTENT_PROFILE_LEASE_RELEASE_UNPROVEN");
  }
}
