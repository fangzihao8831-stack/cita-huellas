import { describe, expect, it } from "vitest";

import {
  createLiveNetworkRoutes,
  formatLiveNetworkMode,
  isLiveAppointmentEntryResponse,
  isLiveRouteRetryOutcome,
  isSmartLiveNetworkMode,
  liveNetworkModeIncludesDirect,
  liveNetworkModeUsesProxy,
  parseLiveNetworkMode,
} from "../../src/network/index.js";

describe("live network route pool", () => {
  it("keeps each URL's original protocol, endpoint, and credentials on the route", () => {
    const routes = createLiveNetworkRoutes([
      "socks5://user-one:pass-one@127.0.0.1:8001",
      "https://user-two:p%40ss-two@127.0.0.2:8002/",
    ], { includeDirect: false });

    expect(routes.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: "PROXY_1", kind: "PROXY" },
      { id: "PROXY_2", kind: "PROXY" },
    ]);
    expect(routes[0]?.proxy).toEqual({
      protocol: "socks5",
      host: "127.0.0.1",
      port: 8001,
      username: "user-one",
      password: "pass-one",
    });
    expect(routes[1]?.originalProxy).toEqual({
      protocol: "https",
      host: "127.0.0.2",
      port: 8002,
      username: "user-two",
      password: "p@ss-two",
    });
    expect(JSON.stringify(routes)).not.toContain("pass-one");
    expect(JSON.stringify(routes)).not.toContain("p%40ss-two");
  });

  it("forces direct traffic and removes inherited proxy variables", () => {
    const [direct] = createLiveNetworkRoutes([]);
    const environment = direct!.environment({
      ALL_PROXY: "http://127.0.0.9:9000",
      HTTPS_PROXY: "http://127.0.0.9:9000",
      CITA_PROXY_URL: "http://127.0.0.9:9000",
      CITA_REQUIRE_PROXY: "1",
    });
    expect(environment.CITA_FORCE_DIRECT).toBe("1");
    expect(environment.ALL_PROXY).toBeUndefined();
    expect(environment.HTTPS_PROXY).toBeUndefined();
    expect(environment.CITA_PROXY_URL).toBeUndefined();
    expect(environment.CITA_REQUIRE_PROXY).toBeUndefined();
    expect(direct!.proxy).toBeUndefined();
  });

  it("makes every proxy route carry the original URL while retaining prepared transport environment wiring", () => {
    const [, proxy] = createLiveNetworkRoutes([
      "http://fixture-user:fixture-pass@127.0.0.1:8080",
    ]);
    const environment = proxy!.environment({ CITA_FORCE_DIRECT: "1" });
    expect(proxy!.proxy).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 8080,
      username: "fixture-user",
      password: "fixture-pass",
    });
    expect(environment.CITA_FORCE_DIRECT).toBeUndefined();
    expect(environment.CITA_REQUIRE_PROXY).toBe("1");
    expect(environment.CITA_PROXY_URL).toBe(
      "http://fixture-user:fixture-pass@127.0.0.1:8080/",
    );
    expect(environment.HTTPS_PROXY).toBe(environment.CITA_PROXY_URL);
    expect(environment.NO_PROXY).toBe("");
  });

  it("parses every proxy protocol from its own URL and rejects scheme-free entries", () => {
    const routes = createLiveNetworkRoutes([
      "http://127.0.0.1:8080",
      "https://127.0.0.2:8443",
      "socks5://127.0.0.3:1080",
    ], { includeDirect: false });

    expect(routes.map((route) => route.proxy?.protocol)).toEqual([
      "http",
      "https",
      "socks5",
    ]);
    expect(() => createLiveNetworkRoutes([
      "fixture-user:fixture-pass@127.0.0.1:1080",
    ], { includeDirect: false })).toThrow("INVALID_PROXY_CONFIGURATION");
  });

  it("supports proxy-only mode and rejects malformed or duplicate pools", () => {
    expect(createLiveNetworkRoutes([
      "http://user:pass@127.0.0.1:8080",
    ], { includeDirect: false }).map(({ id }) => id)).toEqual(["PROXY_1"]);
    expect(() => createLiveNetworkRoutes([], { includeDirect: false }))
      .toThrow("LIVE_NETWORK_ROUTE_REQUIRED");
    expect(() => createLiveNetworkRoutes(["http://127.0.0.1/path"]))
      .toThrow("INVALID_PROXY_CONFIGURATION");
    expect(() => createLiveNetworkRoutes(["http://127.0.0.1:8080"]))
      .not.toThrow();
    expect(() => createLiveNetworkRoutes([
      "http://user:pass@127.0.0.1:8080",
      "http://user:pass@127.0.0.1:8080/",
    ])).toThrow("DUPLICATE_PROXY_CONFIGURATION");
    expect(() => createLiveNetworkRoutes(["http://user@127.0.0.1:8080"]))
      .toThrow("INVALID_PROXY_CONFIGURATION");
  });

  it("accepts at least 1,000 proxies without a user-configurable pool limit", () => {
    const proxies = Array.from(
      { length: 1_000 },
      (_, index) => `http://proxy-${index + 1}.test:8080`,
    );

    const routes = createLiveNetworkRoutes(proxies, { includeDirect: false });

    expect(routes).toHaveLength(1_000);
    expect(routes[0]?.id).toBe("PROXY_1");
    expect(routes[999]?.id).toBe("PROXY_1000");
    expect(new Set(routes.map(({ id }) => id))).toHaveLength(1_000);
    expect(new Set(routes.map((route) => route.fingerprint()))).toHaveLength(1_000);
  });

  it("retains a broad internal safety budget for accidental enormous pools", () => {
    const proxies = Array.from(
      { length: 10_001 },
      (_, index) => `http://proxy-${index + 1}.test:8080`,
    );

    expect(() => createLiveNetworkRoutes(proxies, { includeDirect: false }))
      .toThrow("PROXY_POOL_SAFETY_BUDGET_EXCEEDED");
  });

  it("switches routes for retry, rate-limit, block, and transport outcomes only", () => {
    for (const outcome of [
      "NAVIGATION_FAILED",
      "DEADLINE_EXCEEDED",
      "NO_PROGRESS",
      "ROUTE_RETRY_REQUIRED",
      "RETRY_SCHEDULED",
      "RATE_LIMITED",
      "BLOCKED",
      "SITE_ERROR",
      "ADAPTER_RETRY_SCHEDULED",
    ]) expect(isLiveRouteRetryOutcome(outcome)).toBe(true);
    for (const outcome of [
      "NO_SLOTS",
      "PROCEDURE_UNAVAILABLE",
      "FINAL_REVIEW_REACHED_DRY_RUN_STOP",
      "NAVIGATION_OR_PAGE_CHANGED",
    ]) expect(isLiveRouteRetryOutcome(outcome)).toBe(false);
  });

  it("exposes explicit direct-only, fallback, and proxy-only modes", () => {
    expect(parseLiveNetworkMode("direct-only")).toBe("DIRECT_ONLY");
    expect(parseLiveNetworkMode("direct-then-proxy")).toBe("DIRECT_THEN_PROXY");
    expect(parseLiveNetworkMode("proxy-only")).toBe("PROXY_ONLY");
    expect(parseLiveNetworkMode("smart-auto")).toBe("SMART_AUTO");
    expect(parseLiveNetworkMode("smart-proxy")).toBe("SMART_PROXY");
    expect(() => parseLiveNetworkMode("automatic"))
      .toThrow("INVALID_NETWORK_MODE");
  });

  it("describes smart routing without duplicating mode rules in scripts", () => {
    expect(isSmartLiveNetworkMode("SMART_AUTO")).toBe(true);
    expect(isSmartLiveNetworkMode("SMART_PROXY")).toBe(true);
    expect(isSmartLiveNetworkMode("DIRECT_THEN_PROXY")).toBe(false);
    expect(liveNetworkModeIncludesDirect("SMART_AUTO")).toBe(true);
    expect(liveNetworkModeIncludesDirect("SMART_PROXY")).toBe(false);
    expect(liveNetworkModeUsesProxy("DIRECT_ONLY")).toBe(false);
    expect(liveNetworkModeUsesProxy("SMART_PROXY")).toBe(true);
    expect(formatLiveNetworkMode("SMART_PROXY")).toBe("smart-proxy");
  });

  it("accepts only a successful real appointment entry page", () => {
    const entry = `
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label>Seleccione provincia</label>
        <select><option value="">Seleccione provincia</option></select>
      </main>`;
    expect(isLiveAppointmentEntryResponse(entry, 200)).toBe(true);
    expect(isLiveAppointmentEntryResponse("Request Rejected", 200)).toBe(false);
    expect(isLiveAppointmentEntryResponse(entry, 403)).toBe(false);
    expect(isLiveAppointmentEntryResponse("<html>OK</html>", 200)).toBe(false);
  });
});
