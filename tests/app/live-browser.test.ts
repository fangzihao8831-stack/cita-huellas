import { describe, expect, it, vi } from "vitest";

import {
  openLiveBrowserRuntime,
  parseWindowsCommandLine,
  windowsCommandLineUsesProfile,
  resolveLiveBrowserLaunchOptions,
} from "../../src/app/live-browser.js";
import type { LiveNetworkRoute } from "../../src/network/index.js";
import { PersistentLaunchCleanupUnprovenError } from "../../src/browser/profile/persistent-live-context.js";

const WEBRTC_PROXY_ONLY_POLICY =
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";

describe("live Chrome network isolation", () => {
  it("parses quoted Windows profile arguments without substring matches", () => {
    expect(parseWindowsCommandLine(
      'chrome.exe "--user-data-dir=C:\\Profiles\\Slot One" --flag',
    )).toEqual([
      "chrome.exe",
      "--user-data-dir=C:\\Profiles\\Slot One",
      "--flag",
    ]);
    expect(parseWindowsCommandLine(
      'chrome.exe --other=prefix--user-data-dir=C:\\Profiles\\Slot',
    )).toEqual([
      "chrome.exe",
      "--other=prefix--user-data-dir=C:\\Profiles\\Slot",
    ]);
  });

  it("matches Windows profile arguments case-insensitively but not by substring", async () => {
    await expect(windowsCommandLineUsesProfile(
      'chrome.exe "--user-data-dir=C:\\Profiles\\Slot One"',
      "c:\\profiles\\slot one",
    )).resolves.toBe(true);
    await expect(windowsCommandLineUsesProfile(
      'chrome.exe --other=prefix--user-data-dir=C:\\Profiles\\Slot',
      "C:\\Profiles\\Slot",
    )).resolves.toBe(false);
  });
  it("blocks WebRTC from using non-proxied UDP on every live route", () => {
    const direct = resolveLiveBrowserLaunchOptions({ CITA_FORCE_DIRECT: "1" });
    const proxy = resolveLiveBrowserLaunchOptions({
      CITA_PROXY_URL: "http://127.0.0.1:30001",
      CITA_REQUIRE_PROXY: "1",
    });

    expect(direct.args).toContain(WEBRTC_PROXY_ONLY_POLICY);
    expect(proxy.args).toContain(WEBRTC_PROXY_ONLY_POLICY);
  });
});

describe("live browser runtime integration", () => {
  const route: LiveNetworkRoute = {
    id: "PROXY_1",
    kind: "PROXY",
    fingerprint: () => "opaque",
    environment: (base) => ({ ...base, CITA_PROXY_URL: "http://unused.invalid:8080" }),
  };

  it("uses one prepared route for exit identity and persistent Chrome, including HAR", async () => {
    const order: string[] = [];
    const preparedRoute = {
      kind: "PROXY" as const,
      proxy: { server: "http://127.0.0.1:30123" },
    };
    const transport = {
      route: preparedRoute,
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => ({
        address: "80.24.1.2",
        country: "ES" as const,
      })),
      resolveSpanishExitIdentityInContext: vi.fn(async () => ({
        address: "80.24.1.2",
        country: "ES" as const,
      })),
      close: vi.fn(async () => { order.push("transport"); }),
    };
    const lease = {
      phase: "ready" as const,
      profileId: "profile-ready",
      requiresReset: false as const,
      userDataDir: "C:\\opaque-slot",
      release: vi.fn(async () => { order.push("lease"); }),
    };
    const session = {
      close: vi.fn(async () => { order.push("session"); }),
    };
    const launchPersistentSession = vi.fn(async () => session as never);

    const opened = await openLiveBrowserRuntime({
      route,
      environment: {},
      profileSettings: {
        persistentProfiles: true,
        maxPersistentProfiles: 25,
        onExitIpChange: "switch-profile",
      },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: { recordHar: { path: "run.har" } },
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => lease),
      launchPersistentSession,
    });

    expect(transport.resolveExitIdentity).toHaveBeenCalledOnce();
    expect(transport.resolveSpanishExitIdentityInContext).not.toHaveBeenCalled();
    expect(launchPersistentSession).toHaveBeenCalledWith(expect.objectContaining({
      userDataDir: lease.userDataDir,
      contextOptions: { recordHar: { path: "run.har" } },
      launchOptions: expect.objectContaining({ proxy: preparedRoute.proxy }),
    }));
    await opened.runtime.close();
    expect(order).toEqual(["session", "lease", "transport"]);
  });

  it("closes the prepared transport and starts no Chrome when exit observation aborts", async () => {
    const abort = new AbortController();
    const close = vi.fn(async () => undefined);
    const launch = vi.fn();
    const acquire = vi.fn();
    const transport = {
      route: { kind: "PROXY" as const, proxy: { server: "http://127.0.0.1:30123" } },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => {
        abort.abort();
        throw new Error("observer aborted");
      }),
      resolveSpanishExitIdentityInContext: vi.fn(),
      close,
    };

    await expect(openLiveBrowserRuntime({
      route,
      environment: {},
      profileSettings: {
        persistentProfiles: true,
        maxPersistentProfiles: 25,
        onExitIpChange: "switch-profile",
      },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
      signal: abort.signal,
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: acquire,
      launchPersistentSession: launch,
    })).rejects.toThrow("LIVE_BROWSER_OPEN_ABORTED");

    expect(close).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("registers failed-open cleanup when transport close rejects and retries it", async () => {
    const close = vi.fn()
      .mockRejectedValueOnce(new Error("bridge busy"))
      .mockResolvedValueOnce(undefined);
    let pending: { close(): Promise<void> } | undefined;
    const transport = {
      route: { kind: "DIRECT" as const },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => { throw new Error("observer failed"); }),
      resolveSpanishExitIdentityInContext: vi.fn(),
      close,
    };
    await expect(openLiveBrowserRuntime({
      route: { ...route, kind: "DIRECT" },
      environment: {},
      profileSettings: { persistentProfiles: false, maxPersistentProfiles: 25, onExitIpChange: "switch-profile" },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      registerPendingCleanup: vi.fn(async (owner) => { pending = owner; }),
    })).rejects.toThrow("observer failed");
    expect(pending).toBeDefined();
    await expect(pending!.close()).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("keeps the isolated path fresh and closes context before browser and transport", async () => {
    const order: string[] = [];
    const transport = {
      route: { kind: "DIRECT" as const },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => ({
        address: "80.24.1.2",
        country: "ES" as const,
      })),
      resolveSpanishExitIdentityInContext: vi.fn(async () => ({
        address: "80.24.1.2",
        country: "ES" as const,
      })),
      close: vi.fn(async () => { order.push("transport"); }),
    };
    const browser = { close: vi.fn(async () => { order.push("browser"); }) };
    const session = { close: vi.fn(async () => { order.push("session"); }) };
    const createSession = vi.fn(async () => session as never);

    const opened = await openLiveBrowserRuntime({
      route: { ...route, kind: "DIRECT" },
      environment: {},
      profileSettings: {
        persistentProfiles: false,
        maxPersistentProfiles: 25,
        onExitIpChange: "switch-profile",
      },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      launchEphemeralBrowser: vi.fn(async () => browser as never),
      createEphemeralSession: createSession,
    });

    expect(transport.resolveExitIdentity).toHaveBeenCalledOnce();
    expect(transport.resolveSpanishExitIdentityInContext).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledOnce();
    await opened.runtime.close();
    expect(order).toEqual(["session", "browser", "transport"]);
  });

  it("holds the lease and prepared route when persistent launch cleanup is unproven", async () => {
    const release = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const transport = {
      route: { kind: "DIRECT" as const },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => ({ address: "80.24.1.2" })),
      resolveSpanishExitIdentityInContext: vi.fn(),
      close,
    };
    let pendingOwner: { close(): Promise<void> } | undefined;
    const disconnected = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    await expect(openLiveBrowserRuntime({
      route: { ...route, kind: "DIRECT" },
      environment: {},
      profileSettings: { persistentProfiles: true, maxPersistentProfiles: 25, onExitIpChange: "switch-profile" },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => ({
        phase: "ready" as const,
        profileId: "profile",
        requiresReset: false as const,
        userDataDir: "C:\\opaque-slot",
        release,
      })),
      launchPersistentSession: vi.fn(async () => {
        throw new PersistentLaunchCleanupUnprovenError(new Error("launch"));
      }),
      registerPendingCleanup: vi.fn(async (owner) => { pendingOwner = owner; }),
      confirmProfileDisconnected: disconnected,
    })).rejects.toThrow("PERSISTENT_CHROMIUM_LAUNCH_CLEANUP_UNPROVEN");
    expect(release).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await expect(pendingOwner!.close()).rejects.toThrow("CLEANUP_STILL_UNPROVEN");
    expect(release).not.toHaveBeenCalled();
    await expect(pendingOwner!.close()).resolves.toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps an opened handle-less persistent runtime pending until its exact profile is absent", async () => {
    const userDataDir = "C:\\profiles\\opened-exact";
    const release = vi.fn(async () => undefined);
    const closeTransport = vi.fn(async () => undefined);
    const confirmProfileDisconnected = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const transport = {
      route: { kind: "DIRECT" as const },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => ({ address: "80.24.1.2" })),
      resolveSpanishExitIdentityInContext: vi.fn(async () => ({ address: "80.24.1.2", country: "ES" as const })),
      close: closeTransport,
    };
    const session = {
      browserContext: { browser: () => null },
      close: vi.fn(async () => { throw new Error("context close failed"); }),
    };
    const opened = await openLiveBrowserRuntime({
      route: { ...route, kind: "DIRECT" },
      environment: {},
      profileSettings: { persistentProfiles: true, maxPersistentProfiles: 25, onExitIpChange: "switch-profile" },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => ({
        phase: "ready" as const,
        profileId: "profile",
        requiresReset: false as const,
        userDataDir,
        release,
      })),
      launchPersistentSession: vi.fn(async () => session as never),
      confirmProfileDisconnected,
    });

    await expect(opened.runtime.close()).rejects.toThrow("PERSISTENT_BROWSER_CLEANUP_UNPROVEN");
    expect(release).not.toHaveBeenCalled();
    expect(closeTransport).not.toHaveBeenCalled();
    await expect(opened.runtime.close()).resolves.toBeUndefined();
    expect(confirmProfileDisconnected).toHaveBeenNthCalledWith(1, userDataDir);
    expect(confirmProfileDisconnected).toHaveBeenNthCalledWith(2, userDataDir);
    expect(release).toHaveBeenCalledOnce();
    expect(closeTransport).toHaveBeenCalledOnce();
  });

  it("retains aborted-open resources while a handle-less profile process may remain", async () => {
    const abort = new AbortController();
    const userDataDir = "C:\\profiles\\partial-exact";
    const release = vi.fn(async () => undefined);
    const closeTransport = vi.fn(async () => undefined);
    const confirmProfileDisconnected = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    let pending: { close(): Promise<void> } | undefined;
    const transport = {
      route: { kind: "DIRECT" as const },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => ({ address: "80.24.1.2" })),
      resolveSpanishExitIdentityInContext: vi.fn(async () => { throw new Error("browser observer failed"); }),
      close: closeTransport,
    };
    const session = {
      browserContext: { browser: () => null },
      close: vi.fn(async () => { throw new Error("context close failed"); }),
    };

    await expect(openLiveBrowserRuntime({
      route: { ...route, kind: "DIRECT" },
      environment: {},
      profileSettings: { persistentProfiles: true, maxPersistentProfiles: 25, onExitIpChange: "switch-profile" },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
      signal: abort.signal,
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => ({
        phase: "ready" as const,
        profileId: "profile",
        requiresReset: false as const,
        userDataDir,
        release,
      })),
      launchPersistentSession: vi.fn(async () => {
        abort.abort();
        return session as never;
      }),
      confirmProfileDisconnected,
      registerPendingCleanup: vi.fn(async (owner) => { pending = owner; }),
    })).rejects.toThrow("LIVE_BROWSER_OPEN_ABORTED");

    expect(pending).toBeDefined();
    expect(release).not.toHaveBeenCalled();
    expect(closeTransport).not.toHaveBeenCalled();
    await expect(pending!.close()).resolves.toBeUndefined();
    expect(confirmProfileDisconnected).toHaveBeenNthCalledWith(1, userDataDir);
    expect(confirmProfileDisconnected).toHaveBeenNthCalledWith(2, userDataDir);
    expect(release).toHaveBeenCalledOnce();
    expect(closeTransport).toHaveBeenCalledOnce();
  });

  it("finishes aborted-open cleanup when browser close rejects after disconnecting", async () => {
    const abort = new AbortController();
    let connected = true;
    const release = vi.fn(async () => undefined);
    const closeTransport = vi.fn(async () => undefined);
    const registerPendingCleanup = vi.fn();
    const browser = {
      isConnected: () => connected,
      close: vi.fn(async () => {
        connected = false;
        throw new Error("browser channel closed during close");
      }),
    };
    const transport = {
      route: { kind: "DIRECT" as const },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => ({ address: "80.24.1.2" })),
      resolveSpanishExitIdentityInContext: vi.fn(async () => { throw new Error("browser observer failed"); }),
      close: closeTransport,
    };
    const session = {
      browserContext: { browser: () => browser },
      close: vi.fn(async () => { throw new Error("context close failed"); }),
    };

    await expect(openLiveBrowserRuntime({
      route: { ...route, kind: "DIRECT" },
      environment: {},
      profileSettings: { persistentProfiles: true, maxPersistentProfiles: 25, onExitIpChange: "switch-profile" },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
      signal: abort.signal,
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => ({
        phase: "ready" as const,
        profileId: "profile",
        requiresReset: false as const,
        userDataDir: "C:\\profiles\\partial-reject-after-disconnect",
        release,
      })),
      launchPersistentSession: vi.fn(async () => {
        abort.abort();
        return session as never;
      }),
      registerPendingCleanup,
    })).rejects.toThrow("LIVE_BROWSER_OPEN_ABORTED");

    expect(registerPendingCleanup).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(closeTransport).toHaveBeenCalledOnce();
  });

  it("acquires exactly one profile from the single background observation", async () => {
    const released: string[] = [];
    const firstSession = { browserContext: {}, close: vi.fn(async () => undefined) };
    const secondSession = { browserContext: {}, close: vi.fn(async () => undefined) };
    const transport = {
      route: { kind: "DIRECT" as const },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => ({ address: "80.24.1.2" })),
      resolveSpanishExitIdentityInContext: vi.fn()
        .mockResolvedValueOnce({ address: "80.24.1.3", country: "ES" as const })
        .mockResolvedValueOnce({ address: "80.24.1.3", country: "ES" as const }),
      close: vi.fn(async () => undefined),
    };
    const acquire = vi.fn(async ({ exitAddress }: { exitAddress: string }) => ({
      phase: "ready" as const,
      profileId: exitAddress,
      requiresReset: false as const,
      userDataDir: `C:\\${exitAddress}`,
      release: async () => { released.push(exitAddress); },
    }));
    const launch = vi.fn()
      .mockResolvedValueOnce(firstSession)
      .mockResolvedValueOnce(secondSession);

    const opened = await openLiveBrowserRuntime({
      route: { ...route, kind: "DIRECT" },
      environment: {},
      profileSettings: { persistentProfiles: true, maxPersistentProfiles: 25, onExitIpChange: "switch-profile" },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: acquire as never,
      launchPersistentSession: launch,
    });

    expect(acquire.mock.calls.map(([input]) => input.exitAddress)).toEqual(["80.24.1.2"]);
    expect(firstSession.close).not.toHaveBeenCalled();
    expect(released).toEqual([]);
    expect(opened.session).toBe(firstSession);
    await opened.runtime.close();
  });
  it("passes configured desktop systems through to persistent profile acquisition", async () => {
    const transport = {
      route: { kind: "DIRECT" as const },
      request: vi.fn(),
      resolveExitIdentity: vi.fn(async () => ({ address: "80.24.1.2" })),
      resolveSpanishExitIdentityInContext: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const release = vi.fn(async () => undefined);
    const acquire = vi.fn(async (input: { readonly browserSystems?: readonly string[] }) => {
      expect(input.browserSystems).toEqual(["macos", "linux"]);
      return {
        phase: "ready" as const,
        profileId: "profile",
        requiresReset: false as const,
        userDataDir: "C:\\profiles\\browser-systems",
        release,
      };
    });
    const session = { close: vi.fn(async () => undefined) };

    const opened = await openLiveBrowserRuntime({
      route: { ...route, kind: "DIRECT" },
      environment: {},
      profileSettings: {
        persistentProfiles: true,
        maxPersistentProfiles: 25,
        onExitIpChange: "switch-profile",
        browserSystems: ["macos", "linux"],
      },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: acquire as never,
      launchPersistentSession: vi.fn(async () => session as never),
    });

    expect(acquire).toHaveBeenCalledOnce();
    await opened.runtime.close();
  });

});
