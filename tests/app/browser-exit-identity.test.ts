import { describe, expect, it, vi } from "vitest";

import {
  openLiveBrowserRuntime,
  type LiveBrowserProfileSelection,
  type OpenLiveBrowserRuntimeInput,
} from "../../src/app/live-browser.js";
import type { LiveNetworkRoute } from "../../src/network/live-network-route.js";

const route: LiveNetworkRoute = {
  id: "PROXY_1",
  kind: "PROXY",
  fingerprint: () => "proxy-1",
  environment: (environment) => ({ ...environment }),
  proxy: {
    protocol: "socks5",
    host: "proxy.example",
    port: 1080,
    username: "user",
    password: "secret",
  },
  originalProxy: {
    protocol: "socks5",
    host: "proxy.example",
    port: 1080,
    username: "user",
    password: "secret",
  },
};

function lease(
  action: "CREATED" | "REUSED",
  logicalProfileId: string,
  exitIpHash: string,
  rekeyResult?: unknown,
  options: {
    readonly adsPowerProfileId?: string;
    readonly protectedDiscard?: boolean;
  } = {},
) {
  const value = {
    logicalProfileId,
    profileId: logicalProfileId,
    adsPowerProfileId: options.adsPowerProfileId ?? `ads-${logicalProfileId}`,
    exitIpHash,
    profileAction: action,
    phase: "ready" as const,
    requiresReset: false as const,
    lifecycle: "ready" as const,
    state: "ready" as const,
    start: vi.fn(async () => ({
      profileId: `ads-${logicalProfileId}`,
      cdpUrl: `ws://${logicalProfileId}`,
    })),
    stop: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    rekeyToExitAddress: vi.fn(async () => {
      if (rekeyResult && (rekeyResult as { kind?: string }).kind === "REKEYED") {
        (value as { logicalProfileId: string }).logicalProfileId =
          (rekeyResult as { logicalProfileId: string }).logicalProfileId;
        (value as { profileId: string }).profileId =
          (rekeyResult as { logicalProfileId: string }).logicalProfileId;
        (value as { exitIpHash: string }).exitIpHash =
          (rekeyResult as { exitIpHash: string }).exitIpHash;
      }
      return rekeyResult;
    }),
    discardIfUnused: vi.fn(async () => {
      if (options.protectedDiscard) {
        throw new Error("ADSPOWER_PROFILE_DISCARD_PROTECTED");
      }
    }),
  };
  return value;
}

function runtimeParts(order: string[] = []) {
  let connected = true;
  const context = { id: Math.random() };
  const browser = {
    isConnected: vi.fn(() => connected),
    close: vi.fn(async () => {
      order.push("cdp");
      connected = false;
    }),
  };
  const session = {
    browserContext: context,
    close: vi.fn(async () => { order.push("session"); }),
    page: vi.fn(async () => ({ url: () => "about:blank" })),
  };
  return { context, browser, session };
}

function input(
  onProfileSelected?: (selection: LiveBrowserProfileSelection) => void,
): OpenLiveBrowserRuntimeInput {
  const base = {
    route,
    environment: {},
    profileSettings: { maxProfiles: 15, protectedIds: ["k1578wth"] },
    binding: { caseId: "case", runId: "run" },
    identityKey: "identity",
    contextOptions: {},
  };
  return onProfileSelected === undefined ? base : { ...base, onProfileSelected };
}

function transport(
  samples: readonly string[],
  order: string[],
) {
  return {
    route: { kind: "PROXY" as const, proxy: { server: "socks5://proxy.example:1080" } },
    request: vi.fn(),
    requestInContext: vi.fn(),
    resolveExitIdentity: vi.fn(async () => ({ address: "1.1.1.1" })),
    resolveExitIdentityInContext: vi.fn(async (_context: unknown, _options: unknown) => ({
      address: samples[0]!,
      samples: [...samples],
      stable: new Set(samples).size === 1,
    })),
    close: vi.fn(async () => { order.push("transport"); }),
  };
}

describe("AdsPower browser exit identity gate", () => {
  it("verifies three same-context browser samples before notifying the observer", async () => {
    const order: string[] = [];
    const parts = runtimeParts(order);
    const profile = lease("REUSED", "logical-a", "sha256:a");
    const selected = vi.fn((value: LiveBrowserProfileSelection) => {
      order.push("selected");
      expect(value.exitIp).toBe("1.1.1.1");
    });
    const prepared = transport(["1.1.1.1", "1.1.1.1", "1.1.1.1"], order);
    const opened = await openLiveBrowserRuntime(input(selected), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: vi.fn(async () => profile) as never,
      launchAdsPowerSession: vi.fn(async () => {
        order.push("attached");
        return { ...parts, page: {} as never };
      }) as never,
    });

    expect(prepared.resolveExitIdentityInContext).toHaveBeenCalledWith(
      parts.context,
      expect.objectContaining({ sampleCount: 3 }),
    );
    expect(prepared.request).not.toHaveBeenCalled();
    expect(order).toEqual(["attached", "selected"]);
    expect(selected).toHaveBeenCalledWith(expect.objectContaining({
      exitIp: "1.1.1.1",
      browserExitSamples: ["1.1.1.1", "1.1.1.1", "1.1.1.1"],
      browserExitStable: true,
      mappingIdentitySource: "browser",
    }));
    await opened.runtime.close();
  });

  it("keeps the stable route profile when browser exit observation differs", async () => {
    const order: string[] = [];
    const parts = runtimeParts(order);
    const profile = lease("REUSED", "logical-stable", "sha256:stable");
    const selected = vi.fn();
    const prepared = transport(["2.2.2.2", "2.2.2.2", "2.2.2.2"], order);
    const acquire = vi.fn(async () => profile);

    const opened = await openLiveBrowserRuntime(input(selected), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: acquire as never,
      launchAdsPowerSession: vi.fn(async () => ({ ...parts, page: {} as never })) as never,
    });

    expect(acquire).toHaveBeenCalledOnce();
    expect(profile.rekeyToExitAddress).not.toHaveBeenCalled();
    expect(profile.stop).not.toHaveBeenCalled();
    expect(profile.release).not.toHaveBeenCalled();
    expect(selected).toHaveBeenCalledWith(expect.objectContaining({
      logicalProfileId: "logical-stable",
      exitIp: "2.2.2.2",
      exitIpHash: "sha256:stable",
    }));
    await opened.runtime.close();
  });

  it("rechecks browser identity on every new AdsPower start", async () => {
    const order: string[] = [];
    const prepared = transport(["1.1.1.1", "1.1.1.1", "1.1.1.1"], order);
    const acquire = vi.fn(async () => lease(
      "REUSED",
      "logical-a",
      "sha256:a",
    ));
    const launch = vi.fn(async () => {
      const parts = runtimeParts(order);
      return { ...parts, page: {} as never };
    });

    const first = await openLiveBrowserRuntime(input(), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: acquire as never,
      launchAdsPowerSession: launch as never,
    });
    await first.runtime.close();
    const second = await openLiveBrowserRuntime(input(), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: acquire as never,
      launchAdsPowerSession: launch as never,
    });

    expect(acquire).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(prepared.resolveExitIdentity).toHaveBeenCalledTimes(2);
    expect(prepared.resolveExitIdentityInContext).toHaveBeenCalledTimes(2);
    expect(prepared.resolveExitIdentityInContext.mock.calls.map((call) => call[1]))
      .toEqual([
        expect.objectContaining({ sampleCount: 3 }),
        expect.objectContaining({ sampleCount: 3 }),
      ]);
    await second.runtime.close();
  });

  it("does not rekey a newly created candidate when the browser exit differs from preflight", async () => {
    const order: string[] = [];
    const parts = runtimeParts(order);
    const profile = lease("CREATED", "logical-a", "sha256:a", {
      kind: "REKEYED",
      logicalProfileId: "logical-b",
      exitIpHash: "sha256:b",
    });
    const selected = vi.fn();
    const prepared = transport(["2.2.2.2", "2.2.2.2", "2.2.2.2"], order);

    const opened = await openLiveBrowserRuntime(input(selected as never), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: vi.fn(async () => profile) as never,
      launchAdsPowerSession: vi.fn(async () => ({ ...parts, page: {} as never })) as never,
    });

    expect(profile.rekeyToExitAddress).not.toHaveBeenCalled();
    expect(profile.discardIfUnused).not.toHaveBeenCalled();
    expect(selected).toHaveBeenCalledWith(expect.objectContaining({
      exitIp: "2.2.2.2",
      logicalProfileId: "logical-a",
      exitIpHash: "sha256:a",
    }));
    await opened.runtime.close();
  });

  it("keeps a conflicting created candidate because exit is not profile identity", async () => {
    const order: string[] = [];
    const first = runtimeParts(order);
    const candidate = lease("CREATED", "logical-a", "sha256:a", {
      kind: "CONFLICT",
    });
    const prepared = transport(["2.2.2.2", "2.2.2.2", "2.2.2.2"], order);
    const acquire = vi.fn(async () => candidate);

    const opened = await openLiveBrowserRuntime(input(vi.fn() as never), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: acquire as never,
      launchAdsPowerSession: vi.fn(async () => ({ ...first, page: {} as never })) as never,
    });

    expect(candidate.discardIfUnused).not.toHaveBeenCalled();
    expect(candidate.rekeyToExitAddress).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledOnce();
    await opened.runtime.close();
  });

  it("does not stop or delete a protected created candidate when exit differs", async () => {
    const order: string[] = [];
    const parts = runtimeParts(order);
    const candidate = lease(
      "CREATED",
      "logical-protected",
      "sha256:a",
      { kind: "CONFLICT" },
      { adsPowerProfileId: "k1578wth", protectedDiscard: true },
    );
    const prepared = transport(["2.2.2.2", "2.2.2.2", "2.2.2.2"], order);

    const opened = await openLiveBrowserRuntime(input(), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: vi.fn(async () => candidate) as never,
      launchAdsPowerSession: vi.fn(async () => ({ ...parts, page: {} as never })) as never,
    });

    expect(candidate.discardIfUnused).not.toHaveBeenCalled();
    expect(candidate.stop).not.toHaveBeenCalled();
    expect(candidate.release).not.toHaveBeenCalled();
    await opened.runtime.close();
    expect(prepared.close).toHaveBeenCalledOnce();
  });

  it("never closes or replaces a reused profile after an exit change", async () => {
    const order: string[] = [];
    const first = runtimeParts(order);
    const old = lease("REUSED", "logical-a", "sha256:a");
    const prepared = transport(["2.2.2.2", "2.2.2.2", "2.2.2.2"], order);
    const launch = vi.fn(async () => ({
      ...first,
      page: {} as never,
    }));
    const acquire = vi.fn(async () => old);

    const opened = await openLiveBrowserRuntime(input(vi.fn() as never), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: acquire as never,
      launchAdsPowerSession: launch as never,
    });

    expect(old.rekeyToExitAddress).not.toHaveBeenCalled();
    expect(old.stop).not.toHaveBeenCalled();
    expect(old.release).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledOnce();
    await opened.runtime.close();
  });

  it("does not switch profiles when later exit observations differ", async () => {
    const order: string[] = [];
    const old = lease("REUSED", "logical-a", "sha256:a");
    const next = lease("REUSED", "logical-b", "sha256:b");
    const prepared = transport(["2.2.2.2", "2.2.2.2", "2.2.2.2"], order);
    prepared.resolveExitIdentityInContext
      .mockResolvedValueOnce({
        address: "2.2.2.2",
        samples: ["2.2.2.2", "2.2.2.2", "2.2.2.2"],
        stable: true as const,
      })
      .mockResolvedValueOnce({
        address: "1.1.1.1",
        samples: ["1.1.1.1", "1.1.1.1", "1.1.1.1"],
        stable: true as const,
      });
    let launchCount = 0;
    const acquire = vi.fn(async () => launchCount === 0 ? old : next);
    const launch = vi.fn(async () => ({
      ...runtimeParts(order),
      page: {} as never,
      run: ++launchCount,
    }));

    const opened = await openLiveBrowserRuntime(input(), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: acquire as never,
      launchAdsPowerSession: launch as never,
    });

    expect(acquire).toHaveBeenCalledOnce();
    expect(old.stop).not.toHaveBeenCalled();
    expect(old.release).not.toHaveBeenCalled();
    expect(next.stop).not.toHaveBeenCalled();
    expect(next.release).not.toHaveBeenCalled();
    await opened.runtime.close();
    expect(prepared.close).toHaveBeenCalledOnce();
  });

  it.each([
    {
      label: "timeout",
      resolve: async () => { throw new Error("EXIT_IP_REQUEST_TIMEOUT"); },
    },
    {
      label: "non-public address",
      resolve: async () => ({
        address: "127.0.0.1",
        samples: ["127.0.0.1", "127.0.0.1", "127.0.0.1"],
        stable: true as const,
      }),
    },
  ])("fails closed for a browser identity $label", async ({ resolve }) => {
    const order: string[] = [];
    const profile = lease("REUSED", "logical-a", "sha256:a");
    const parts = runtimeParts(order);
    const prepared = transport(["1.1.1.1", "1.1.1.1", "1.1.1.1"], order);
    prepared.resolveExitIdentityInContext.mockImplementation(resolve as never);

    await expect(openLiveBrowserRuntime(input(), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: vi.fn(async () => profile) as never,
      launchAdsPowerSession: vi.fn(async () => ({ ...parts, page: {} as never })) as never,
    })).rejects.toThrow("ADSPOWER_BROWSER_EXIT_UNSTABLE");

    expect(profile.stop).toHaveBeenCalledOnce();
    expect(profile.release).toHaveBeenCalledOnce();
    expect(prepared.close).toHaveBeenCalledOnce();
  });

  it("fails closed and cleans up when three browser samples are unstable", async () => {
    const order: string[] = [];
    const parts = runtimeParts(order);
    const profile = lease("REUSED", "logical-a", "sha256:a");
    const prepared = transport(["1.1.1.1", "2.2.2.2", "1.1.1.1"], order);

    await expect(openLiveBrowserRuntime(input(), {
      prepareTransport: vi.fn(async () => prepared as never),
      acquireReadyProfile: vi.fn(async () => profile) as never,
      launchAdsPowerSession: vi.fn(async () => ({ ...parts, page: {} as never })) as never,
    })).rejects.toThrow("ADSPOWER_BROWSER_EXIT_UNSTABLE");

    expect(profile.stop).toHaveBeenCalledOnce();
    expect(profile.release).toHaveBeenCalledOnce();
    expect(prepared.close).toHaveBeenCalledOnce();
  });
});
