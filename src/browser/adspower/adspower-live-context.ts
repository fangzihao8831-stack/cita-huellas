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
    const context = contexts[0];
    if (context === undefined) {
      throw new Error("ADSPOWER_DEFAULT_CONTEXT_MISSING");
    }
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
    // The caller owns the lease and performs the authoritative stop/release
    // sequence. This boundary only disposes handles it created before the
    // run context was returned, avoiding duplicate profile mutations.
    await closeStartedResources(browser, session);
    throw error;
  }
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
