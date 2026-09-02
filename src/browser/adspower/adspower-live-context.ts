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
import { createMaximizedPage } from "../profile/maximized-page.js";

const ADSPOWER_LEASE_CLEANUP_COMPLETE = Symbol("adspowerLeaseCleanupComplete");

interface LeaseCleanupMarkedError extends Error {
  readonly [ADSPOWER_LEASE_CLEANUP_COMPLETE]?: boolean;
}

/** The browser object returned by AdsPower's CDP endpoint. */
export interface AdsPowerLiveContext {
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly session: RunBoundBrowserContext;
}

export interface LaunchAdsPowerLiveContextOptions {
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
      headless: false,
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
    // AdsPower can restore tabs from the profile. The run always starts from
    // one new blank page, while cookies/storage remain intentionally intact.
    await Promise.all(context.pages().map((page) => page.close()));
    const page = await makePage(context);
    session = await bindPersistentRunContextWithBlankPage(
      context,
      options.binding,
      page,
      options.closeOptions,
    );
    return Object.freeze({ browser, context, page, session });
  } catch (error) {
    await closeStartedResources(browser, session);
    let leaseCleanupComplete = false;
    try {
      // A failed attach still owns the started profile. Stop is authoritative
      // and release is attempted only after stop has proved it inactive.
      await options.lease.stop();
      await options.lease.release();
      leaseCleanupComplete = true;
    } catch (cleanupError) {
      if (error instanceof Error && error.cause === undefined) {
        try {
          Object.defineProperty(error, "cause", {
            value: cleanupError,
            configurable: true,
          });
        } catch {
          // Keep the original launch error when an error object is sealed.
        }
      }
    }
    throw markLeaseCleanup(error, leaseCleanupComplete);
  }
}

function markLeaseCleanup(error: unknown, complete: boolean): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  try {
    Object.defineProperty(failure, ADSPOWER_LEASE_CLEANUP_COMPLETE, {
      value: complete,
      configurable: true,
    });
  } catch {
    // A non-extensible error still carries its original launch message.
  }
  return failure;
}

export interface AdsPowerLiveRuntimeOwnerInput {
  readonly session: RunBoundBrowserContext;
  readonly browser: Browser;
  readonly profileLease: ReadyPersistentProfileLease;
  readonly transport?: { close(): Promise<void> };
}

export interface AdsPowerLiveRuntimeOwner {
  readonly session: RunBoundBrowserContext;
  close(): Promise<void>;
}

interface RuntimeCloseState {
  sessionClosed: boolean;
  cdpDisconnected: boolean;
  profileStopped: boolean;
  leaseReleased: boolean;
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
  let closePromise: Promise<void> | null = null;
  const state: RuntimeCloseState = {
    sessionClosed: false,
    cdpDisconnected: false,
    profileStopped: false,
    leaseReleased: false,
    transportClosed: input.transport === undefined,
  };
  return Object.freeze({
    session: input.session,
    close: (): Promise<void> => {
      closePromise ??= closeAdsPowerRuntime(input, state).catch((error) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    },
  });
}

async function closeAdsPowerRuntime(
  input: AdsPowerLiveRuntimeOwnerInput,
  state: RuntimeCloseState,
): Promise<void> {
  let firstError: unknown;
  if (!state.sessionClosed) {
    try {
      await input.session.close();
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

  // The profile API is authoritative even if Playwright could not close its
  // channel. This also lets AdsPower prove inactivity after a CDP failure.
  if (!state.profileStopped) {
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

  if (!state.leaseReleased) {
    try {
      await input.profileLease.release();
      state.leaseReleased = true;
    } catch (error) {
      firstError ??= error;
    }
  }
  if (!state.leaseReleased) throw firstError ?? new Error("ADSPOWER_PROFILE_RELEASE_FAILED");

  if (!state.transportClosed) {
    await input.transport!.close();
    state.transportClosed = true;
  }
  if (firstError !== undefined) throw firstError;
}

async function closeStartedResources(
  browser: Browser | null,
  session: RunBoundBrowserContext | null,
): Promise<void> {
  if (session !== null) {
    try {
      await session.close();
    } catch {
      // The caller still asks AdsPower to stop the profile.
    }
  }
  if (browser !== null) {
    try {
      if (browser.isConnected()) await browser.close();
    } catch {
      // The lease stop below is authoritative for remote process state.
    }
  }
}
