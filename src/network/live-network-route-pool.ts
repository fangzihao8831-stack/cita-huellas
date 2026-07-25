import { randomUUID } from "node:crypto";

import type { LiveNetworkRoute } from "./live-network-route.js";

export type LiveNetworkRouteState =
  | "AVAILABLE"
  | "IN_USE"
  | "COOLDOWN"
  | "DISABLED";

export type LiveNetworkRouteDisposition =
  | "SUCCESS"
  | "NO_SLOTS"
  | "PROXY_NO_RESPONSE"
  | "PAGE_REJECTED"
  | "RATE_LIMITED"
  | "TARGET_TIMEOUT"
  | "OTHER_FAILURE";

export interface LiveNetworkRouteLease {
  readonly leaseId: string;
  readonly route: LiveNetworkRoute;
}

export interface LiveNetworkRouteSnapshot {
  readonly id: string;
  readonly fingerprint: string;
  readonly kind: LiveNetworkRoute["kind"];
  readonly state: LiveNetworkRouteState;
  readonly cooldownUntil: string | null;
  readonly failureCount: number;
}

export interface LiveNetworkRoutePoolOptions {
  readonly cooldownMs?: number;
  readonly clock?: () => Date;
  readonly random?: () => number;
  readonly leaseIdFactory?: () => string;
  readonly initialState?: readonly LiveNetworkRouteSnapshot[];
}

interface MutableRoute {
  readonly route: LiveNetworkRoute;
  state: LiveNetworkRouteState;
  cooldownUntil: number | null;
  failureCount: number;
  leaseId: string | null;
}

export class LiveNetworkRoutePool {
  readonly #routes: MutableRoute[];
  readonly #cooldownMs: number;
  readonly #clock: () => Date;
  readonly #random: () => number;
  readonly #leaseIdFactory: () => string;

  public constructor(
    routes: readonly LiveNetworkRoute[],
    options: LiveNetworkRoutePoolOptions = {},
  ) {
    if (routes.length === 0) throw new Error("LIVE_NETWORK_ROUTE_REQUIRED");
    if (new Set(routes.map(({ id }) => id)).size !== routes.length) {
      throw new Error("DUPLICATE_LIVE_NETWORK_ROUTE");
    }
    this.#cooldownMs = options.cooldownMs ?? 300_000;
    if (!Number.isSafeInteger(this.#cooldownMs) || this.#cooldownMs <= 0) {
      throw new Error("INVALID_ROUTE_COOLDOWN");
    }
    this.#clock = options.clock ?? (() => new Date());
    this.#random = options.random ?? Math.random;
    this.#leaseIdFactory = options.leaseIdFactory ?? randomUUID;
    const initialState = options.initialState ?? [];
    this.#routes = routes.map((route) => {
      const restored = initialState.find(({ fingerprint }) =>
        fingerprint === route.fingerprint()
      );
      const restoredCooldown = restored?.cooldownUntil === null ||
          restored?.cooldownUntil === undefined
        ? null
        : Date.parse(restored.cooldownUntil);
      const keepCooldown = restored?.state === "COOLDOWN" &&
        restoredCooldown !== null && Number.isFinite(restoredCooldown) &&
        restoredCooldown > this.#now();
      const keepDisabled = restored?.state === "DISABLED" && route.kind === "PROXY";
      return {
        route,
        state: keepDisabled ? "DISABLED" as const
          : keepCooldown ? "COOLDOWN" as const
          : "AVAILABLE" as const,
        cooldownUntil: keepCooldown ? restoredCooldown : null,
        failureCount:
          restored && Number.isSafeInteger(restored.failureCount) && restored.failureCount >= 0
            ? restored.failureCount
            : 0,
        leaseId: null,
      };
    });
  }

  public acquire(): LiveNetworkRouteLease | null {
    this.#refresh();
    const available = this.#routes.filter(({ state }) => state === "AVAILABLE");
    if (available.length === 0) return null;
    const random = this.#random();
    if (!Number.isFinite(random) || random < 0 || random >= 1) {
      throw new Error("INVALID_ROUTE_RANDOM_VALUE");
    }
    const selected = available[Math.floor(random * available.length)]!;
    const leaseId = requiredId(this.#leaseIdFactory(), "routeLeaseId");
    selected.state = "IN_USE";
    selected.leaseId = leaseId;
    return { leaseId, route: selected.route };
  }

  public release(
    lease: LiveNetworkRouteLease,
    disposition: LiveNetworkRouteDisposition,
  ): void {
    const selected = this.#routes.find(({ route }) => route.id === lease.route.id);
    if (!selected || selected.state !== "IN_USE" || selected.leaseId !== lease.leaseId) {
      throw new Error("STALE_NETWORK_ROUTE_LEASE");
    }
    selected.leaseId = null;
    if (disposition === "SUCCESS" || disposition === "NO_SLOTS") {
      selected.state = "AVAILABLE";
      selected.cooldownUntil = null;
      return;
    }
    selected.failureCount += 1;
    if (disposition === "PROXY_NO_RESPONSE" && selected.route.kind === "PROXY") {
      selected.state = "DISABLED";
      selected.cooldownUntil = null;
      return;
    }
    if (
      disposition === "PAGE_REJECTED" ||
      disposition === "RATE_LIMITED" ||
      disposition === "TARGET_TIMEOUT" ||
      disposition === "PROXY_NO_RESPONSE"
    ) {
      selected.state = "COOLDOWN";
      selected.cooldownUntil = this.#now() + this.#cooldownMs;
      return;
    }
    selected.state = "AVAILABLE";
    selected.cooldownUntil = null;
  }

  public snapshot(): readonly LiveNetworkRouteSnapshot[] {
    this.#refresh();
    return this.#routes.map(({ route, state, cooldownUntil, failureCount }) => ({
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state,
      cooldownUntil:
        cooldownUntil === null ? null : new Date(cooldownUntil).toISOString(),
      failureCount,
    }));
  }

  public nextCooldownExpiry(): number | null {
    this.#refresh();
    const values = this.#routes
      .filter(({ state, cooldownUntil }) => state === "COOLDOWN" && cooldownUntil !== null)
      .map(({ cooldownUntil }) => cooldownUntil!);
    return values.length === 0 ? null : Math.min(...values);
  }

  public hasPotentialRoute(): boolean {
    this.#refresh();
    return this.#routes.some(({ state }) => state !== "DISABLED");
  }

  #refresh(): void {
    const now = this.#now();
    for (const route of this.#routes) {
      if (
        route.state === "COOLDOWN" &&
        route.cooldownUntil !== null &&
        route.cooldownUntil <= now
      ) {
        route.state = "AVAILABLE";
        route.cooldownUntil = null;
      }
    }
  }

  #now(): number {
    const value = this.#clock();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new Error("INVALID_ROUTE_CLOCK");
    }
    return value.getTime();
  }
}

function requiredId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`INVALID_${field.toUpperCase()}`);
  }
  return value.trim();
}
