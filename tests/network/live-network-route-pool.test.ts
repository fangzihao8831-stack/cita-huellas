import { describe, expect, it } from "vitest";

import {
  LiveNetworkRoutePool,
  createLiveNetworkRoutes,
} from "../../src/network/index.js";

describe("LiveNetworkRoutePool", () => {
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
      pool.release(acquired, "SUCCESS");
    }
    expect(selected).toEqual(["DIRECT", "PROXY_1", "PROXY_2", "DIRECT"]);
  });

  it("disables an unresponsive proxy for the rest of the run", () => {
    const pool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(["http://proxy.test:8080"], { includeDirect: false }),
      { leaseIdFactory: () => "lease" },
    );
    const acquired = pool.acquire()!;
    pool.release(acquired, "PROXY_NO_RESPONSE");
    expect(pool.snapshot()[0]).toMatchObject({ state: "DISABLED", failureCount: 1 });
    expect(pool.acquire()).toBeNull();
    expect(pool.hasPotentialRoute()).toBe(false);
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

  it("restores disabled proxies by fingerprint after proxy order changes", () => {
    const firstRoutes = createLiveNetworkRoutes(
      ["http://one.test:8080", "http://two.test:8080"],
      { includeDirect: false },
    );
    const first = new LiveNetworkRoutePool(firstRoutes, {
      leaseIdFactory: () => "first-lease",
    });
    first.release(first.acquire()!, "PROXY_NO_RESPONSE");
    const restored = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(
        ["http://two.test:8080", "http://one.test:8080"],
        { includeDirect: false },
      ),
      {
        initialState: first.snapshot(),
        leaseIdFactory: () => "second-lease",
      },
    );
    expect(restored.snapshot()).toEqual([
      expect.objectContaining({ id: "PROXY_1", state: "AVAILABLE" }),
      expect.objectContaining({ id: "PROXY_2", state: "DISABLED" }),
    ]);
  });

  it("restores an interrupted in-use route as available", () => {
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
    expect(restored.acquire()).toMatchObject({
      leaseId: "new-lease",
      route: { id: "DIRECT" },
    });
  });
});
