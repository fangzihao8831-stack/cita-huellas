import type {
  BrowserContext,
  BrowserContextOptions,
  LaunchOptions,
  Page,
} from "playwright";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import {
  acquirePersistentProfile,
  type AcquirePersistentProfileOptions,
  type ReadyPersistentProfileLease,
} from "../persistence/persistent-profile-registry.js";
import { ICPPLUS_ENTRY_URL, PUBLIC_ENTRY_URL } from "../public-entry.js";
import {
  bindPersistentRunContextWithBlankPage,
  type RunBoundBrowserContext,
  type RunContextBinding,
  type RunContextCloseOptions,
} from "../../runtime/run-browser-context.js";
import {
  createStableLiveBrowserContextOptions,
} from "./stable-live-profile.js";
import {
  resolveStealthChromiumLaunchOptions,
  stealthChromium,
} from "./stealth-chromium.js";
import {
  createMaximizedPage,
  installMaximizedPageWindows,
  maximizePageWindow,
} from "./maximized-page.js";
import { assertNativeLiveBrowserContextOptions } from "./native-live-context.js";

type PersistentLaunchOptions = NonNullable<
  Parameters<typeof stealthChromium.launchPersistentContext>[1]
>;

export interface PersistentLiveContextDependencies {
  readonly launchPersistentContext?: (
    userDataDir: string,
    options: PersistentLaunchOptions,
  ) => Promise<BrowserContext>;
}

export interface LaunchPersistentLiveRunContextOptions
  extends PersistentLiveContextDependencies {
  readonly userDataDir: string;
  readonly binding: RunContextBinding;
  readonly launchOptions: LaunchOptions;
  readonly contextOptions?: BrowserContextOptions;
  readonly closeOptions?: RunContextCloseOptions;
}

export interface OfflinePersistentCleanupDependencies
  extends PersistentLiveContextDependencies {
  readonly launchOffline?: (
    userDataDir: string,
    options: PersistentLaunchOptions,
  ) => Promise<BrowserContext>;
}

export interface AcquireReadyPersistentProfileDependencies {
  readonly acquire?: typeof acquirePersistentProfile;
  readonly cleanOffline?: (
    userDataDir: string,
    options?: OfflinePersistentCleanupDependencies,
  ) => Promise<void>;
  readonly cleanupDependencies?: OfflinePersistentCleanupDependencies;
}

export class PersistentLaunchCleanupUnprovenError extends Error {
  public readonly cleanupProven = false;
  public constructor(cause: unknown) {
    super("PERSISTENT_CHROMIUM_LAUNCH_CLEANUP_UNPROVEN", { cause });
    this.name = "PersistentLaunchCleanupUnprovenError";
  }
}

export interface LiveBrowserRuntimeOwner {
  readonly session: RunBoundBrowserContext;
  close(): Promise<void>;
}

export interface LiveBrowserRuntimeOwnerInput {
  readonly session: RunBoundBrowserContext;
  readonly closeBrowser?: () => Promise<void>;
  readonly profileLease?: Pick<ReadyPersistentProfileLease, "userDataDir" | "release">;
  readonly transport?: { close(): Promise<void> };
  readonly confirmProfileDisconnected?: (userDataDir: string) => Promise<boolean>;
}

/** Launches a ready physical slot and adopts exactly one initial blank page. */
export async function launchPersistentLiveRunContext(
  options: LaunchPersistentLiveRunContextOptions,
): Promise<RunBoundBrowserContext> {
  const launch = options.launchPersistentContext ??
    ((userDataDir: string, launchOptions: PersistentLaunchOptions) =>
      stealthChromium.launchPersistentContext(userDataDir, launchOptions));
  const persistentOptions = persistentContextOptions(
    options.launchOptions,
    options.contextOptions ?? {},
  );
  await preflightPersistentHarPath(persistentOptions.recordHar?.path);
  let context: BrowserContext;
  try {
    context = await launch(options.userDataDir, persistentOptions);
  } catch (error) {
    // Playwright can reject launch after spawning browserless persistent
    // Chromium. With no handle there is no safe proof that the profile lock is
    // gone, so the caller must retain its external lease and route.
    throw new PersistentLaunchCleanupUnprovenError(error);
  }
  try {
    installMaximizedPageWindows(context);
    const page = await normalizeInitialBlankPage(context);
    return await bindPersistentRunContextWithBlankPage(
      context,
      options.binding,
      page,
      options.closeOptions,
    );
  } catch (error) {
    try {
      await context.close();
    } catch (closeError) {
      throw new PersistentLaunchCleanupUnprovenError(closeError);
    }
    throw error;
  }
}

/** Replaces one registry-owned slot without traversing links in retired data. */
export async function replacePersistentProfileDirectory(userDataDir: string): Promise<void> {
  const slot = resolve(userDataDir);
  const parent = dirname(slot);
  if (!/^slot-[a-f\d]{64}$/.test(basename(slot)) || basename(parent) !== "profiles") {
    throw new Error("UNSAFE_PROFILE_PATH");
  }
  const root = dirname(parent);
  const [rootInfo, parentInfo, slotInfo] = await Promise.all([
    lstat(root), lstat(parent), lstat(slot),
  ]);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() ||
      !parentInfo.isDirectory() || parentInfo.isSymbolicLink() ||
      !slotInfo.isDirectory() || slotInfo.isSymbolicLink() ||
      resolve(await realpath(root)) !== root ||
      resolve(await realpath(parent)) !== parent ||
      resolve(await realpath(slot)) !== slot) {
    throw new Error("UNSAFE_PROFILE_PATH");
  }
  const rootHandle = await open(root, "r");
  try {
    const canonicalRoot = resolve(await realpath(root));
    await reapRetiredProfileDirectories(root);
    if (resolve(await realpath(root)) !== canonicalRoot) {
      throw new Error("UNSAFE_PROFILE_ROOT");
    }
    const retiredEntries = (await readdir(root)).filter((name) =>
      /^\.retired-slot-[0-9a-f-]{36}$/.test(name)
    );
    if (retiredEntries.length >= 32) {
      throw new Error("PERSISTENT_PROFILE_QUARANTINE_LIMIT");
    }
    const retired = join(root, `.retired-slot-${randomUUID()}`);
    await rename(slot, retired);
    if (resolve(await realpath(root)) !== canonicalRoot) {
      throw new Error("UNSAFE_PROFILE_ROOT");
    }
    try {
      await mkdir(slot, { recursive: false, mode: 0o700 });
      await syncDirectory(parent);
    } catch (error) {
      await rename(retired, slot).catch(() => undefined);
      throw error;
    }
    await syncDirectory(parent);
    await syncDirectory(root);
  } finally {
    await rootHandle.close();
  }
}

async function reapRetiredProfileDirectories(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  const retired = entries.filter((entry) =>
    /^\.retired-slot-[0-9a-f-]{36}$/.test(entry.name)
  );
  // Threat model: the app-private store's same OS user is trusted not to race
  // path replacement during this maintenance operation. Persisted web content
  // is not trusted, so traversal still lstat/realpath-checks directories and
  // unlinks symlinks instead of following them on every supported platform.
  for (const entry of retired) {
    const candidate = join(root, entry.name);
    try {
      await removeRetiredTreeNoFollow(candidate, candidate);
    } catch {
      // Retain quarantine for a later bounded retry. Never weaken no-follow.
    }
  }
}

async function removeRetiredTreeNoFollow(root: string, path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    await unlink(path);
    return;
  }
  const canonical = resolve(await realpath(path));
  if (canonical !== resolve(path) ||
      (path !== root && !canonical.startsWith(`${resolve(root)}${process.platform === "win32" ? "\\" : "/"}`))) {
    throw new Error("UNSAFE_RETIRED_PROFILE_PATH");
  }
  const directory = await opendir(path);
  try {
    for await (const entry of directory) {
      await removeRetiredTreeNoFollow(root, join(path, entry.name));
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  await rmdir(path);
}

/**
 * Opens a recycled slot offline and removes every persisted site/session
 * artifact before the registry may publish the new assignment as ready.
 */
export async function cleanPersistentProfileOffline(
  userDataDir: string,
  dependencies: OfflinePersistentCleanupDependencies = {},
): Promise<void> {
  const launch = dependencies.launchOffline ?? dependencies.launchPersistentContext ??
    ((directory: string, options: PersistentLaunchOptions) =>
      stealthChromium.launchPersistentContext(directory, options));
  const launchOptions = persistentContextOptions(
    resolveStealthChromiumLaunchOptions({ args: ["--no-proxy-server"] }),
    { offline: true },
  );
  const context = await launch(userDataDir, launchOptions);
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await clearPersistentProfileData(context, page);
  } finally {
    // completeReset/completeRetirement must never run until this settles.
    await context.close();
  }
}

export async function acquireReadyPersistentProfile(
  options: AcquirePersistentProfileOptions,
  dependencies: AcquireReadyPersistentProfileDependencies = {},
  signal?: AbortSignal,
): Promise<ReadyPersistentProfileLease> {
  const acquire = dependencies.acquire ?? acquirePersistentProfile;
  const cleanOffline = dependencies.cleanOffline ?? resetPersistentProfileSlotOffline;
  for (;;) {
    throwIfAborted(signal);
    const lease = await acquire(options);
    if (lease.phase === "ready") {
      try {
        throwIfAborted(signal);
        return lease;
      } catch (error) {
        await lease.release().catch(() => undefined);
        throw error;
      }
    }

    if (lease.phase === "maintenance") {
      try {
        throwIfAborted(signal);
        await cleanOffline(lease.resetUserDataDir, dependencies.cleanupDependencies);
        throwIfAborted(signal);
        await lease.completeRetirement();
      } finally {
        await lease.release();
      }
      continue;
    }

    if ((lease as { readonly phase: string }).phase !== "resetting") {
      await (lease as { release(): Promise<void> }).release().catch(() => undefined);
      throw new Error("PERSISTENT_PROFILE_PHASE_INVALID");
    }

    try {
      throwIfAborted(signal);
      await cleanOffline(lease.resetUserDataDir, dependencies.cleanupDependencies);
      throwIfAborted(signal);
      return await lease.completeReset();
    } catch (error) {
      await lease.release().catch(() => undefined);
      throw error;
    }
  }
}

export function createLiveBrowserRuntimeOwner(
  input: LiveBrowserRuntimeOwnerInput,
): LiveBrowserRuntimeOwner {
  let closePromise: Promise<void> | null = null;
  const state = {
    sessionClosed: false,
    browserClosed: input.closeBrowser === undefined && input.profileLease === undefined,
    leaseReleased: input.profileLease === undefined,
    transportClosed: input.transport === undefined,
  };
  return Object.freeze({
    session: input.session,
    close: (): Promise<void> => {
      closePromise ??= closeRuntimeInOrder(input, state).catch((error) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    },
  });
}

async function clearPersistentProfileData(
  context: BrowserContext,
  page: Page,
): Promise<void> {
  const session = await context.newCDPSession(page);
  try {
    await session.send("Network.clearBrowserCookies");
    await session.send("Network.clearBrowserCache");
    const origins = new Set([
      new URL(PUBLIC_ENTRY_URL).origin,
      new URL(ICPPLUS_ENTRY_URL).origin,
    ]);
    for (const origin of origins) {
      await session.send("Storage.clearDataForOrigin", {
        origin,
        storageTypes: "all",
      });
    }
  } finally {
    await session.detach();
  }
  await Promise.all(context.serviceWorkers().map((worker) =>
    worker.evaluate("self.registration.unregister()")
  ));
  await context.clearPermissions();
}

async function normalizeInitialBlankPage(context: BrowserContext): Promise<Page> {
  const initial = context.pages();
  if (initial.length === 1 && initial[0]!.url() === "about:blank") {
    await maximizePageWindow(initial[0]!);
    return initial[0]!;
  }
  await Promise.all(initial.map((page) => page.close().catch(() => undefined)));
  return createMaximizedPage(context);
}

function persistentContextOptions(
  launchOptions: LaunchOptions,
  contextOptions: BrowserContextOptions,
): PersistentLaunchOptions {
  assertNativeLiveBrowserContextOptions(contextOptions);
  if (contextOptions.proxy !== undefined) {
    throw new Error("PERSISTENT_CONTEXT_PROXY_OVERRIDE_FORBIDDEN");
  }
  if (contextOptions.storageState !== undefined) {
    throw new Error("PERSISTENT_STORAGE_STATE_IMPORT_FORBIDDEN");
  }
  const stableContext = createStableLiveBrowserContextOptions(contextOptions);
  return {
    ...stableContext,
    ...resolveStealthChromiumLaunchOptions(launchOptions),
  } as PersistentLaunchOptions;
}

interface RuntimeCloseState {
  sessionClosed: boolean;
  browserClosed: boolean;
  leaseReleased: boolean;
  transportClosed: boolean;
}

async function closeRuntimeInOrder(
  input: LiveBrowserRuntimeOwnerInput,
  state: RuntimeCloseState,
): Promise<void> {
  let sessionCloseError: unknown;
  if (!state.sessionClosed) {
    try {
      await input.session.close();
      state.sessionClosed = true;
    } catch (error) {
      sessionCloseError = error;
    }
  }

  if (!state.browserClosed && input.closeBrowser !== undefined) {
    await input.closeBrowser();
    state.browserClosed = true;
    state.sessionClosed = true;
  }

  if (!state.browserClosed && input.profileLease !== undefined) {
    const context = input.session.browserContext as (BrowserContext & {
      browser?: () => ReturnType<BrowserContext["browser"]>;
    }) | undefined;
    const browser = typeof context?.browser === "function" ? context.browser() : null;
    if (browser !== null) {
      let browserCloseError: unknown;
      if (browser.isConnected()) {
        try {
          await browser.close();
        } catch (error) {
          browserCloseError = error;
        }
      }
      let stillConnected: boolean;
      try {
        stillConnected = browser.isConnected();
      } catch (error) {
        throw new Error("PERSISTENT_BROWSER_CLEANUP_UNPROVEN", {
          cause: browserCloseError ?? error,
        });
      }
      if (stillConnected) {
        throw browserCloseError ?? new Error("PERSISTENT_BROWSER_STILL_CONNECTED", {
          cause: sessionCloseError,
        });
      }
      state.browserClosed = true;
      state.sessionClosed = true;
    } else if (state.sessionClosed) {
      state.browserClosed = true;
    } else {
      if (input.confirmProfileDisconnected === undefined) {
        throw sessionCloseError ?? new Error("PERSISTENT_BROWSER_CLEANUP_UNPROVEN");
      }
      const disconnected = await input.confirmProfileDisconnected(
        input.profileLease.userDataDir,
      );
      if (!disconnected) {
        throw new Error("PERSISTENT_BROWSER_CLEANUP_UNPROVEN", { cause: sessionCloseError });
      }
      state.browserClosed = true;
      state.sessionClosed = true;
    }
  }

  if (!state.sessionClosed || !state.browserClosed) {
    throw sessionCloseError ?? new Error("BROWSER_CLEANUP_UNPROVEN");
  }
  if (!state.leaseReleased) {
    await input.profileLease!.release();
    state.leaseReleased = true;
  }
  if (!state.transportClosed) {
    await input.transport!.close();
    state.transportClosed = true;
  }
}

async function resetPersistentProfileSlotOffline(
  userDataDir: string,
  dependencies: OfflinePersistentCleanupDependencies = {},
): Promise<void> {
  await cleanPersistentProfileOffline(userDataDir, dependencies);
  await replacePersistentProfileDirectory(userDataDir);
}

async function preflightPersistentHarPath(path: string | undefined): Promise<void> {
  if (path === undefined) return;
  const target = resolve(path);
  const parent = dirname(target);
  let exists = true;
  try {
    const targetInfo = await lstat(target);
    if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) {
      throw new Error("PERSISTENT_HAR_PATH_INVALID");
    }
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) {
      exists = false;
    } else {
      if (error instanceof Error && error.message === "PERSISTENT_HAR_PATH_INVALID") throw error;
      throw new Error("PERSISTENT_HAR_PATH_INVALID", { cause: error });
    }
  }
  try {
    const parentInfo = await lstat(parent);
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() ||
        resolve(await realpath(parent)) !== parent) {
      throw new Error("invalid HAR parent");
    }
    const handle = await open(target, exists ? "a" : "wx", 0o600);
    try {
      await handle.sync();
    } finally {
      await handle.close();
      if (!exists) await unlink(target).catch(() => undefined);
    }
  } catch (error) {
    throw new Error("PERSISTENT_HAR_PATH_INVALID", { cause: error });
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    try {
      await handle.sync();
    } catch (error) {
      if (process.platform !== "win32" || !isErrorCode(error, "EPERM")) throw error;
      // Windows does not expose directory fsync through Node. Force a durable
      // write in that exact directory instead of silently treating EPERM as a
      // successful barrier.
      const sentinel = join(path, `.sync-${randomUUID()}.tmp`);
      const sentinelHandle = await open(sentinel, "wx", 0o600);
      try {
        await sentinelHandle.writeFile("sync");
        await sentinelHandle.sync();
      } finally {
        await sentinelHandle.close();
        await unlink(sentinel).catch(() => undefined);
      }
    }
  } finally {
    await handle.close();
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as { readonly code?: unknown }).code === code;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("PERSISTENT_PROFILE_ACQUISITION_ABORTED");
}
