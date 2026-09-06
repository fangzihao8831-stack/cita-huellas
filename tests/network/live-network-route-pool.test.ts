import { describe, expect, it, vi } from "vitest";

import {
  LiveNetworkRoutePool,
  createLiveNetworkRoutes,
} from "../../src/network/index.js";

describe("LiveNetworkRoutePool", () => {
  it("allows coordinator cancellation to interrupt retries", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    let retryStarted!: () => void;
    const started = new Promise<void>((resolve) => { retryStarted = resolve; });
    const pool = new LiveNetworkRoutePool(createLiveNetworkRoutes([], { includeDirect: true }), {
      onStateChange: write, onPersistenceRetry: retryStarted,
    });
    const lease = (await pool.acquireWithReservation({ workerId: 1 }))!;
    write.mockRejectedValue(Object.assign(new Error(), { code: "EBUSY" }));
    const pending = pool.release(lease, "NO_COOLDOWN");
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await started;
    pool.stopPersistenceRetries();
    await rejected;
    expect(pool.persistenceFailed).toBe(true);
    expect(pool.acquire()).toBeNull();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("allows final cleanup persistence after coordinator cancellation", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const pool = new LiveNetworkRoutePool(createLiveNetworkRoutes([], { includeDirect: true }), { onStateChange: write });
    const lease = (await pool.acquireWithReservation({ workerId: 1 }))!;
    pool.stopPersistenceRetries();
    await pool.release(lease, "NO_COOLDOWN");
    expect(pool.persistenceFailed).toBe(false);
    expect(write).toHaveBeenCalledTimes(2);
    expect(pool.acquire()).toBeNull();
  });

  it("persists successful shutdown releases even after cancellation", async () => {
    const controller = new AbortController();
    const write = vi.fn().mockResolvedValue(undefined);
    const pool = new LiveNetworkRoutePool(createLiveNetworkRoutes([], { includeDirect: true }), {
      onStateChange: write, persistenceSignal: controller.signal,
    });
    const lease = (await pool.acquireWithReservation({ workerId: 1 }))!;
    controller.abort();
    await pool.release(lease, "NO_COOLDOWN");
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]![0][0].state).toBe("AVAILABLE");
    expect(pool.acquire()).toBeNull();
  });

  it.each(["throw", "reject"])("recovers a transient write when the retry observer fails: %s", async (mode) => {
    const write = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), { code: "EBUSY" })).mockResolvedValue(undefined);
    const pool = new LiveNetworkRoutePool(createLiveNetworkRoutes([], { includeDirect: true }), {
      onStateChange: write,
      onPersistenceRetry: () => {
        if (mode === "throw") throw new Error("observer failed");
        return Promise.reject(new Error("observer failed"));
      },
    });
    expect(await pool.acquireWithReservation({ workerId: 1 })).not.toBeNull();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("retries reservation writes without exposing a lease or exhausting pending routes", async () => {
    vi.useFakeTimers();
    try {
      const retry = vi.fn();
      const write = vi.fn().mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" })).mockResolvedValue(undefined);
      const pool = new LiveNetworkRoutePool(createLiveNetworkRoutes([], { includeDirect: true }), {
        onStateChange: write, onPersistenceRetry: retry,
      });
      const pending = pool.acquireWithReservation({ workerId: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(pool.acquire()).toBeNull();
      expect(pool.hasPotentialRoute()).toBe(true);
      await vi.runAllTimersAsync();
      expect(await pending).not.toBeNull();
      expect(write).toHaveBeenCalledTimes(2);
      expect(retry).toHaveBeenCalledWith({ code: "EBUSY", retryCount: 1 });
      expect(write.mock.calls[0]![0]).toEqual(write.mock.calls[1]![0]);
    } finally { vi.useRealTimers(); }
  });

  it("serializes concurrent release writes and applies failures only once", async () => {
    vi.useFakeTimers();
    try {
      const write = vi.fn().mockResolvedValue(undefined);
      const pool = new LiveNetworkRoutePool(createLiveNetworkRoutes(["http://proxy.test:8080"], { includeDirect: true }), { onStateChange: write });
      const first = (await pool.acquireWithReservation({ workerId: 1 }))!;
      const second = (await pool.acquireWithReservation({ workerId: 2 }))!;
      write.mockClear();
      write.mockRejectedValueOnce(new Error("wrapped", { cause: Object.assign(new Error(), { code: "EIO" }) }));
      const a = pool.release(first, "OTHER_FAILURE");
      const b = pool.release(second, "NO_COOLDOWN");
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledTimes(1);
      expect(pool.acquire()).toBeNull();
      await vi.runAllTimersAsync();
      await Promise.all([a, b]);
      expect(write).toHaveBeenCalledTimes(3);
      expect(write.mock.calls[0]![0]).toEqual(write.mock.calls[1]![0]);
      expect(write.mock.calls[2]![0][1].state).toBe("AVAILABLE");
      expect(pool.snapshot()[0]!.failureCount).toBe(1);
      expect((await pool.acquireWithReservation({ workerId: 3 }))?.route.id).toBe(second.route.id);
    } finally { vi.useRealTimers(); }
  });

  it("aborts persistence backoff promptly and keeps the released route unavailable", async () => {
    const controller = new AbortController();
    const write = vi.fn().mockResolvedValue(undefined);
    const pool = new LiveNetworkRoutePool(createLiveNetworkRoutes([], { includeDirect: true }), {
      onStateChange: write, persistenceSignal: controller.signal,
      onPersistenceRetry: () => controller.abort(),
    });
    const lease = (await pool.acquireWithReservation({ workerId: 1 }))!;
    write.mockRejectedValue(Object.assign(new Error(), { code: "ENOSPC" }));
    await expect(pool.release(lease, "NO_COOLDOWN")).rejects.toMatchObject({ name: "AbortError" });
    expect(pool.acquire()).toBeNull();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("does not retry ownership or validation failures", async () => {
    const retry = vi.fn();
    const error = new Error("LIVE_NETWORK_ROUTE_OWNER_MISMATCH");
    const write = vi.fn().mockRejectedValue(error);
    const pool = new LiveNetworkRoutePool(createLiveNetworkRoutes([], { includeDirect: true }), { onStateChange: write, onPersistenceRetry: retry });
    await expect(pool.acquireWithReservation({ workerId: 1 })).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });
  it("treats a busy shared persistent profile as temporary without degrading its route", () => {
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes([], { includeDirect: true }),
      { cooldownMs: 1_000 },
    );
    const lease = pool.acquire()!;

    pool.release(lease, "PROFILE_IN_USE");

    expect(pool.snapshot().find(({ id }) => id === lease.route.id)).toMatchObject({
      state: "AVAILABLE",
      failureCount: 0,
      cooldownUntil: null,
    });
  });
  it("never lends one route to two concurrent workers", () => {
    let lease = 0;
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(["http://proxy.test:8080"], { includeDirect: true }),
      { leaseIdFactory: () => `lease-${++lease}` },
    );
    expect(pool.acquire()?.route.id).toBe("DIRECT");
    expect(pool.acquire()?.route.id).toBe("PROXY_1");
    expect(pool.acquire()).toBeNull();
  });

  it("cycles through direct and proxy routes in configured order", () => {
    let lease = 0;
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(
        ["http://one.test:8080", "http://two.test:8080"],
        { includeDirect: true },
      ),
      { leaseIdFactory: () => `lease-cycle-${++lease}` },
    );
    const selected: string[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const acquired = pool.acquire()!;
      selected.push(acquired.route.id);
      pool.release(acquired, "PROFILE_IN_USE");
    }
    expect(selected).toEqual(["DIRECT", "PROXY_1", "PROXY_2", "DIRECT"]);
  });

  it("cools every route after a completed attempt regardless of outcome", () => {
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(
        ["http://one.test:8080", "http://two.test:8080"],
        { includeDirect: true },
      ),
      {
        clock: () => new Date(0),
        cooldownMs: 300_000,
        leaseIdFactory: (() => {
          let sequence = 0;
          return () => `completed-${++sequence}`;
        })(),
      },
    );

    pool.release(pool.acquire()!, "SUCCESS");
    pool.release(pool.acquire()!, "NO_SLOTS");
    pool.release(pool.acquire()!, "OTHER_FAILURE");

    expect(pool.snapshot()).toEqual([
      expect.objectContaining({ id: "DIRECT", state: "COOLDOWN" }),
      expect.objectContaining({ id: "PROXY_1", state: "COOLDOWN" }),
      expect.objectContaining({ id: "PROXY_2", state: "COOLDOWN" }),
    ]);
  });

  it("persists business disposition and cleanup uncertainty as one transition", () => {
    const changes: Array<readonly unknown[]> = [];
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes([], { includeDirect: true }),
      {
        clock: () => new Date(0),
        cooldownMs: 900_000,
        leaseIdFactory: () => "shadow-cleanup-lease",
        onStateChange: (snapshots) => { changes.push(snapshots); },
      },
    );
    const lease = pool.acquire()!;
    changes.length = 0;

    pool.release(lease, "SHADOW_BAN", { cleanupUncertain: true } as never);

    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual([
      expect.objectContaining({
        state: "COOLDOWN",
        cooldownUntil: "1970-01-01T00:15:00.000Z",
        cleanupUncertain: true,
      }),
    ]);
  });

  it("keeps a cleanup-uncertain proxy disabled until closure clears only the marker", () => {
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(["http://proxy.test:8080"], { includeDirect: false }),
      {
        clock: () => new Date(0),
        leaseIdFactory: () => "proxy-cleanup-lease",
      },
    );
    const lease = pool.acquire()!;

    pool.release(lease, "PROXY_NO_RESPONSE", { cleanupUncertain: true } as never);
    pool.clearCleanupUncertain(lease.route.fingerprint());

    expect(pool.snapshot()[0]).toMatchObject({
      state: "DISABLED",
      cooldownUntil: null,
    });
    expect(pool.snapshot()[0]).not.toHaveProperty("cleanupUncertain");
  });

  it("permanently disables an unresponsive proxy", () => {
    let now = Date.parse("2026-07-25T10:00:00.000Z");
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(["http://proxy.test:8080"], { includeDirect: false }),
      {
        clock: () => new Date(now),
        cooldownMs: 300_000,
        leaseIdFactory: () => "lease",
      },
    );
    const acquired = pool.acquire()!;
    pool.release(acquired, "PROXY_NO_RESPONSE");
    expect(pool.snapshot()[0]).toMatchObject({
      state: "DISABLED",
      failureCount: 1,
      cooldownUntil: null,
    });
    expect(pool.acquire()).toBeNull();
    expect(pool.hasPotentialRoute()).toBe(false);
    now += 7 * 24 * 60 * 60 * 1_000;
    expect(pool.acquire()).toBeNull();
  });

  it("ignores the legacy proxy no-response cooldown setting after blacklisting", () => {
    const now = Date.parse("2026-07-25T10:00:00.000Z");
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(["http://proxy.test:8080"], { includeDirect: false }),
      {
        clock: () => new Date(now),
        cooldownMs: 900_000,
        proxyNoResponseCooldownMs: 1_800_000,
        leaseIdFactory: () => "lease",
      },
    );

    pool.release(pool.acquire()!, "PROXY_NO_RESPONSE");

    expect(pool.snapshot()[0]).toMatchObject({
      state: "DISABLED",
      cooldownUntil: null,
      failureCount: 1,
    });
  });

  it("fails closed by disabling DIRECT if a proxy no-response outcome is misclassified", () => {
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes([], { includeDirect: true }),
      { leaseIdFactory: () => "direct-no-response-lease" },
    );
    const lease = pool.acquire()!;

    expect(lease.route.kind).toBe("DIRECT");
    pool.release(lease, "PROXY_NO_RESPONSE");

    expect(pool.snapshot()[0]).toMatchObject({
      id: "DIRECT",
      state: "DISABLED",
      cooldownUntil: null,
    });
    expect(pool.acquire()).toBeNull();
  });

  it("cools a rejected route for exactly five minutes and restores it", () => {
    let now = Date.parse("2026-07-25T10:00:00.000Z");
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes([], { includeDirect: true }),
      {
        clock: () => new Date(now),
        cooldownMs: 300_000,
        leaseIdFactory: () => "lease",
      },
    );
    pool.release(pool.acquire()!, "RATE_LIMITED");
    expect(pool.acquire()).toBeNull();
    expect(pool.nextCooldownExpiry()).toBe(now + 300_000);
    now += 299_999;
    expect(pool.acquire()).toBeNull();
    now += 1;
    expect(pool.acquire()?.route.id).toBe("DIRECT");
  });

  it("preserves disabled proxies after proxy order changes", () => {
    const firstRoutes = createLiveNetworkRoutes(
      ["http://one.test:8080", "http://two.test:8080"],
      { includeDirect: false },
    );
    const first = new LiveNetworkRoutePool(firstRoutes, {
      leaseIdFactory: () => "first-lease",
    });
    first.release(first.acquire()!, "PROXY_NO_RESPONSE");
    const legacyState = first.snapshot().map((snapshot) =>
      snapshot.id === "PROXY_1"
        ? { ...snapshot, state: "DISABLED" as const, cooldownUntil: null }
        : snapshot
    );
    const restored = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(
        ["http://two.test:8080", "http://one.test:8080"],
        { includeDirect: false },
      ),
      {
        initialState: legacyState,
        leaseIdFactory: () => "second-lease",
      },
    );
    expect(restored.snapshot()).toEqual([
      expect.objectContaining({ id: "PROXY_1", state: "AVAILABLE" }),
      expect.objectContaining({ id: "PROXY_2", state: "DISABLED" }),
    ]);
    expect(restored.acquire()?.route.id).toBe("PROXY_1");
  });

  it("keeps an interrupted in-use route disabled until startup proves its owner closed", () => {
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const restored = new LiveNetworkRoutePool([route], {
      initialState: [{
        id: route.id,
        fingerprint: route.fingerprint(),
        kind: route.kind,
        state: "IN_USE",
        cooldownUntil: null,
        failureCount: 2,
      }],
      leaseIdFactory: () => "new-lease",
    });
    expect(restored.acquire()).toBeNull();
    expect(restored.hasPotentialRoute()).toBe(false);
  });
});
