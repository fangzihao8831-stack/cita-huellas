import { describe, expect, it, vi } from "vitest";

import {
  openLiveBrowserRuntime,
  type LiveBrowserProfileSelection,
} from "../../src/app/live-browser.js";
import type { LiveNetworkRoute } from "../../src/network/index.js";

const proxy = {
  protocol: "socks5" as const,
  host: "provider.invalid",
  port: 10029,
  username: "username",
  password: "password",
};

function route(kind: "DIRECT" | "PROXY"): LiveNetworkRoute {
  const base = {
    id: kind === "DIRECT" ? "DIRECT" : "PROXY_1",
    kind,
    fingerprint: () => kind,
    environment: (environment: NodeJS.ProcessEnv) => ({ ...environment }),
  } as LiveNetworkRoute;
  if (kind === "DIRECT") return base;
  Object.defineProperties(base, {
    proxy: { value: proxy, enumerable: false },
    originalProxy: { value: proxy, enumerable: false },
  });
  return base;
}

function lease(action: "CREATED" | "REUSED" = "REUSED") {
  return {
    logicalProfileId: "logical-profile-1",
    profileId: "logical-profile-1",
    adsPowerProfileId: "ads-profile-1",
    exitIpHash: `sha256:${"a".repeat(64)}`,
    profileAction: action,
    phase: "ready" as const,
    requiresReset: false as const,
    lifecycle: "ready" as const,
    state: "ready" as const,
    start: vi.fn(async () => ({
      profileId: "ads-profile-1",
      cdpUrl: "ws://ads-power",
    })),
    stop: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
}

function openedRuntime(order: string[] = []) {
  let connected = true;
  const browser = {
    isConnected: vi.fn(() => connected),
    close: vi.fn(async () => {
      order.push("cdp");
      connected = false;
    }),
  };
  const session = {
    close: vi.fn(async () => { order.push("session"); }),
    browserContext: {},
  };
  return { browser, session };
}

function transportFor(
  identity = "83.58.125.236",
  close = vi.fn(async () => undefined),
) {
  return {
    route: { kind: "PROXY" as const, proxy: { server: "http://127.0.0.1:30123" } },
    request: vi.fn(),
    resolveExitIdentity: vi.fn(async () => ({ address: identity })),
    resolveExitIdentityInContext: vi.fn(async () => ({
      address: identity,
      samples: [identity, identity, identity],
      stable: true as const,
    })),
    close,
  };
}

describe("AdsPower live browser runtime", () => {
  it.each([false, true])("passes headless=%s from settings to AdsPower launch", async (headless) => {
    const runtime = openedRuntime();
    const launch = vi.fn(async () => ({
      browser: runtime.browser, context: {} as never, page: {} as never, session: runtime.session,
    }));
    const opened = await openLiveBrowserRuntime({
      route: route("DIRECT"), environment: {}, profileSettings: { headless },
      binding: { caseId: "case", runId: "run" }, identityKey: "identity", contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transportFor() as never),
      acquireReadyProfile: vi.fn(async () => lease()),
      launchAdsPowerSession: launch as never,
    });
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ headless }));
    await opened.runtime.close();
  });
  it("reports the profile after browser identity verification and passes the original proxy to profile acquisition", async () => {
    const order: string[] = [];
    const selected = vi.fn((value: LiveBrowserProfileSelection) => {
      order.push("reported");
      expect(value.logicalProfileId).toBe("logical-profile-1");
      expect(value.adsPowerProfileId).toBe("ads-profile-1");
    });
    const profileLease = lease("CREATED");
    const transport = transportFor();
    const runtime = openedRuntime(order);
    const acquire = vi.fn(async (options: { proxy?: typeof proxy }) => {
      expect(options.proxy).toEqual(proxy);
      return profileLease;
    });
    const launch = vi.fn(async () => {
      order.push("attached");
      return {
        browser: runtime.browser,
        context: {} as never,
        page: {} as never,
        session: runtime.session,
      };
    });

    const opened = await openLiveBrowserRuntime({
      route: route("PROXY"),
      environment: {},
      profileSettings: {
        maxProfiles: 15,
        protectedIds: ["ads-profile-1"],
        onExitIpChange: "switch-profile",
      },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
      onProfileSelected: selected,
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: acquire as never,
      launchAdsPowerSession: launch as never,
    });

    expect(selected).toHaveBeenCalledWith(expect.objectContaining({
      route: "PROXY_1",
      proxyPort: 10029,
      exitIp: "83.58.125.236",
      exitIpHash: profileLease.exitIpHash,
      logicalProfileId: "logical-profile-1",
      adsPowerProfileId: "ads-profile-1",
      profileId: "logical-profile-1",
      profileAction: "CREATED",
    }));
    expect(order).toEqual(["attached", "reported"]);
    expect(JSON.stringify(selected.mock.calls)).not.toMatch(/username|password/);
    await opened.runtime.close();
  });

  it("passes configured desktop systems through to profile acquisition", async () => {
    const transport = transportFor();
    const profileLease = lease("CREATED");
    const runtime = openedRuntime();
    const acquire = vi.fn(async (options: { browserSystems?: readonly string[] }) => {
      expect(options.browserSystems).toEqual(["macos", "linux"]);
      return profileLease;
    });

    const opened = await openLiveBrowserRuntime({
      route: route("DIRECT"),
      environment: {},
      profileSettings: {
        maxProfiles: 15,
        browserSystems: ["macos", "linux"],
      },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
       prepareTransport: vi.fn(async () => transport as never),
       acquireReadyProfile: acquire as never,
       launchAdsPowerSession: vi.fn(async () => ({
         browser: runtime.browser,
         context: {} as never,
         page: {} as never,
         session: runtime.session,
       })) as never,
    });

    await opened.runtime.close();
  });

  it("keeps the browser flow alive when the profile observer fails", async () => {
    const order: string[] = [];
    const warning = vi.fn(() => { order.push("warning"); });
    const transport = transportFor();
    const profileLease = lease();
    const runtime = openedRuntime(order);
    const opened = await openLiveBrowserRuntime({
      route: route("DIRECT"),
      environment: {},
      profileSettings: { maxProfiles: 15 },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
      onProfileSelected: () => {
        order.push("observer");
        throw new Error("observer contained credentials");
      },
      onProfileSelectionError: warning,
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => profileLease) as never,
      launchAdsPowerSession: vi.fn(async () => {
        order.push("attached");
        return {
          browser: runtime.browser,
          context: {} as never,
          page: {} as never,
          session: runtime.session,
        };
      }) as never,
    });

    expect(order).toEqual(["attached", "observer", "warning"]);
    expect(warning).toHaveBeenCalledWith();
    await opened.runtime.close();
  });

  it("closes the prepared transport when exit observation aborts before profile acquisition", async () => {
    const abort = new AbortController();
    const close = vi.fn(async () => undefined);
    const transport = transportFor("80.24.1.2", close);
    transport.resolveExitIdentity.mockImplementation(async () => {
      abort.abort();
      throw new Error("observer aborted");
    });
    const acquire = vi.fn();
    const launch = vi.fn();

    await expect(openLiveBrowserRuntime({
      route: route("PROXY"),
      environment: {},
      profileSettings: { maxProfiles: 15 },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
      signal: abort.signal,
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: acquire as never,
      launchAdsPowerSession: launch as never,
    })).rejects.toThrow("LIVE_BROWSER_OPEN_ABORTED");

    expect(close).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("lets the runtime owner finish an aborted AdsPower open", async () => {
    const abort = new AbortController();
    const order: string[] = [];
    const transport = transportFor("80.24.1.2", vi.fn(async () => { order.push("transport"); }));
    const profileLease = lease();
    profileLease.stop.mockImplementation(async () => { order.push("stop"); });
    profileLease.release.mockImplementation(async () => { order.push("release"); });
    const runtime = openedRuntime(order);

    await expect(openLiveBrowserRuntime({
      route: route("DIRECT"),
      environment: {},
      profileSettings: { maxProfiles: 15 },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
      signal: abort.signal,
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => profileLease) as never,
      launchAdsPowerSession: vi.fn(async () => {
        abort.abort();
        return {
          browser: runtime.browser,
          context: {} as never,
          page: {} as never,
          session: runtime.session,
        };
      }) as never,
    })).rejects.toThrow("LIVE_BROWSER_OPEN_ABORTED");

    expect(order).toEqual(["session", "cdp", "stop", "release", "transport"]);
  });

  it("keeps a pending owner attached to an aborted open when partial cleanup fails", async () => {
    const abort = new AbortController();
    const transport = transportFor();
    const profileLease = lease();
    const runtime = openedRuntime();
    const pendingOwners: unknown[] = [];
    runtime.session.close.mockRejectedValueOnce(new Error("SESSION_CLOSE_UNPROVEN"));

    await expect(openLiveBrowserRuntime({
      route: route("DIRECT"),
      environment: {},
      profileSettings: { maxProfiles: 15 },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
      signal: abort.signal,
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => profileLease) as never,
      launchAdsPowerSession: vi.fn(async () => {
        abort.abort();
        return {
          browser: runtime.browser,
          context: {} as never,
          page: {} as never,
          session: runtime.session,
        };
      }) as never,
      registerPendingCleanup: vi.fn(async (owner) => {
        pendingOwners.push(owner);
      }),
    })).rejects.toMatchObject({
      message: "LIVE_BROWSER_OPEN_ABORTED",
      pendingCleanupOwner: expect.anything(),
    });

    expect(pendingOwners).toHaveLength(1);
  });

  it("stops and releases the profile when CDP attach fails", async () => {
    const transport = transportFor();
    const profileLease = lease();
    const launch = vi.fn(async () => {
      throw new Error("ADSPOWER_CDP_ATTACH_FAILED");
    });

    await expect(openLiveBrowserRuntime({
      route: route("DIRECT"),
      environment: {},
      profileSettings: { maxProfiles: 15 },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => profileLease) as never,
      launchAdsPowerSession: launch as never,
    })).rejects.toThrow("ADSPOWER_CDP_ATTACH_FAILED");

    expect(profileLease.stop).toHaveBeenCalledOnce();
    expect(profileLease.release).toHaveBeenCalledOnce();
    expect(transport.close).toHaveBeenCalledOnce();
  });

  it("does not rebuild or release a launch owner whose CDP cleanup is uncertain", async () => {
    const transport = transportFor();
    const profileLease = lease();
    const pendingOwner = {
      close: vi.fn(async () => {
        throw new Error("ADSPOWER_CDP_STILL_CONNECTED");
      }),
    };
    const launchError = new Error("ADSPOWER_PARKING_FAILED");
    Object.defineProperty(launchError, "pendingCleanupOwner", {
      value: pendingOwner,
      configurable: true,
    });
    const pendingOwners: unknown[] = [];

    await expect(openLiveBrowserRuntime({
      route: route("DIRECT"),
      environment: {},
      profileSettings: { maxProfiles: 15 },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => profileLease) as never,
      launchAdsPowerSession: vi.fn(async () => { throw launchError; }) as never,
      registerPendingCleanup: vi.fn(async (owner) => { pendingOwners.push(owner); }),
    })).rejects.toMatchObject({
      message: "ADSPOWER_PARKING_FAILED",
      cleanupUncertain: true,
      pendingCleanupOwner: expect.objectContaining({ close: expect.any(Function) }),
    });

    expect(pendingOwner.close).toHaveBeenCalledOnce();
    expect(profileLease.stop).not.toHaveBeenCalled();
    expect(profileLease.release).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
    expect(pendingOwners).toHaveLength(1);
  });

  it("keeps the original open failure and exposes a pending owner when retention registration fails", async () => {
    const transport = transportFor();
    const profileLease = lease();
    const runtime = openedRuntime();
    runtime.session.close.mockRejectedValueOnce(new Error("SESSION_CLOSE_UNPROVEN"));
    const registerPendingCleanup = vi.fn(async () => {
      throw new Error("RETENTION_REGISTRY_UNAVAILABLE");
    });
    const launch = vi.fn(async () => ({
      browser: runtime.browser,
      context: {} as never,
      page: {} as never,
      session: runtime.session,
    }));
    transport.resolveExitIdentityInContext.mockRejectedValueOnce(
      new Error("EXIT_IDENTITY_OBSERVER_FAILED"),
    );

    let thrown: unknown;
    try {
      await openLiveBrowserRuntime({
        route: route("DIRECT"),
        environment: {},
        profileSettings: { maxProfiles: 15 },
        binding: { caseId: "case", runId: "run" },
        identityKey: "identity",
        contextOptions: {},
      }, {
        prepareTransport: vi.fn(async () => transport as never),
        acquireReadyProfile: vi.fn(async () => profileLease) as never,
        launchAdsPowerSession: launch as never,
        registerPendingCleanup,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("ADSPOWER_BROWSER_EXIT_UNSTABLE");
    expect((thrown as Error & { readonly pendingCleanupOwner?: unknown })
      .pendingCleanupOwner).toBeDefined();
    expect(registerPendingCleanup).toHaveBeenCalledOnce();
  });

  it("wraps a sealed open failure when partial-owner cleanup and registration both fail", async () => {
    const transport = transportFor("83.58.125.236");
    transport.resolveExitIdentityInContext.mockResolvedValueOnce({
      address: "80.24.1.2",
      samples: ["80.24.1.2", "80.24.1.2", "80.24.1.2"],
      stable: true as const,
    });
    const profileLease = lease();
    const sealedOpenError = new Error("ADSPOWER_PROFILE_STOP_UNPROVEN");
    Object.preventExtensions(sealedOpenError);
    profileLease.stop.mockRejectedValueOnce(sealedOpenError);
    const runtime = openedRuntime();
    runtime.session.close
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error("SESSION_CLOSE_UNPROVEN"));
    const registerPendingCleanup = vi.fn(async () => {
      throw new Error("RETENTION_REGISTRY_UNAVAILABLE");
    });

    let thrown: unknown;
    try {
      await openLiveBrowserRuntime({
        route: route("DIRECT"),
        environment: {},
        profileSettings: { maxProfiles: 15 },
        binding: { caseId: "case", runId: "run" },
        identityKey: "identity",
        contextOptions: {},
      }, {
        prepareTransport: vi.fn(async () => transport as never),
        acquireReadyProfile: vi.fn(async () => profileLease) as never,
         launchAdsPowerSession: vi.fn(async () => {
           throw sealedOpenError;
         }) as never,
        registerPendingCleanup,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      message: "ADSPOWER_PROFILE_STOP_UNPROVEN",
      cleanupUncertain: true,
      pendingCleanupOwner: expect.objectContaining({ close: expect.any(Function) }),
      cleanupCause: expect.any(Error),
      pendingCleanupRegistrationError: expect.objectContaining({
        message: "RETENTION_REGISTRY_UNAVAILABLE",
      }),
    });
    expect((thrown as Error).cause).toBe(sealedOpenError);
    expect(registerPendingCleanup).toHaveBeenCalledOnce();
  });

  it("does not stop or release a partial profile when the browser close is unproven", async () => {
    const transport = transportFor();
    const profileLease = lease();
    const runtime = openedRuntime();
    runtime.browser.close.mockRejectedValueOnce(new Error("CDP_CLOSE_FAILED"));
    transport.resolveExitIdentityInContext.mockRejectedValueOnce(
      new Error("ADSPOWER_BROWSER_EXIT_UNSTABLE"),
    );

    await expect(openLiveBrowserRuntime({
      route: route("DIRECT"),
      environment: {},
      profileSettings: { maxProfiles: 15 },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => profileLease) as never,
      // Deliberately return a partial launch result so the open boundary must
      // use its fail-closed partial-owner cleanup path.
      launchAdsPowerSession: vi.fn(async () => ({
        browser: runtime.browser,
        context: {} as never,
        page: {} as never,
        session: null,
      })) as never,
    })).rejects.toMatchObject({
      cleanupUncertain: true,
      pendingCleanupOwner: expect.anything(),
    });

    expect(profileLease.stop).not.toHaveBeenCalled();
    expect(profileLease.release).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
  });

  it("does not release a protected partial profile while CDP is still connected", async () => {
    const transport = transportFor();
    const profileLease = lease();
    const runtime = openedRuntime();
    runtime.browser.close.mockImplementation(async () => undefined);
    transport.resolveExitIdentityInContext.mockRejectedValueOnce(
      new Error("ADSPOWER_PROFILE_DISCARD_PROTECTED"),
    );

    await expect(openLiveBrowserRuntime({
      route: route("DIRECT"),
      environment: {},
      profileSettings: { maxProfiles: 15 },
      binding: { caseId: "case", runId: "run" },
      identityKey: "identity",
      contextOptions: {},
    }, {
      prepareTransport: vi.fn(async () => transport as never),
      acquireReadyProfile: vi.fn(async () => profileLease) as never,
      launchAdsPowerSession: vi.fn(async () => ({
        browser: runtime.browser,
        context: {} as never,
        page: {} as never,
        session: null,
      })) as never,
    })).rejects.toMatchObject({
      cleanupUncertain: true,
      pendingCleanupOwner: expect.anything(),
    });

    expect(profileLease.release).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
  });
});
