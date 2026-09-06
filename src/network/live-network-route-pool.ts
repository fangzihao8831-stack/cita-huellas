import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { LiveNetworkRouteOwnerState } from "./live-network-route-state-store.js";
import type { LiveNetworkRoute } from "./live-network-route.js";

export type LiveNetworkRouteState =
  | "AVAILABLE"
  | "IN_USE"
  | "COOLDOWN"
  | "DISABLED";

export type LiveNetworkRouteDisposition =
  | "NO_COOLDOWN"
  | "SUCCESS"
  | "NO_SLOTS"
  | "SHADOW_BAN"
  | "PROXY_NO_RESPONSE"
  | "PAGE_REJECTED"
  | "RATE_LIMITED"
  | "TARGET_TIMEOUT"
  | "PROFILE_IN_USE"
  | "OTHER_FAILURE";

export interface LiveNetworkRouteLease {
  readonly leaseId: string;
  readonly route: LiveNetworkRoute;
}

/** Owner written atomically with the route's IN_USE reservation. */
export type LiveNetworkRouteReservationOwner = Omit<
  LiveNetworkRouteOwnerState,
  "leaseId"
>;

export interface LiveNetworkRouteSnapshot {
  readonly id: string;
  readonly fingerprint: string;
  readonly kind: LiveNetworkRoute["kind"];
  readonly state: LiveNetworkRouteState;
  readonly cooldownUntil: string | null;
  readonly failureCount: number;
  /** Browser/Profile cleanup is unproven; the route remains non-rentable. */
  readonly cleanupUncertain?: boolean;
}

export interface LiveNetworkRoutePoolOptions {
  readonly persistenceSignal?: AbortSignal;
  /** Sanitized diagnostics; no error messages, file paths or credentials. */
  readonly onPersistenceRetry?: (event: { readonly code: string; readonly retryCount: number }) => void | Promise<void>;
  readonly cooldownMs?: number;
  /**
   * @deprecated Proxy no-response routes are permanently disabled now. The
   * option remains accepted for checkpoint/config compatibility but is ignored.
   */
  readonly proxyNoResponseCooldownMs?: number;
  readonly clock?: () => Date;
  readonly leaseIdFactory?: () => string;
  readonly initialState?: readonly LiveNetworkRouteSnapshot[];
  /**
   * Persist every lease transition before it is exposed. The optional owner
   * map is populated for reservations/releases so the journal can authorize
   * the transition against the same durable lease.
   */
  readonly onStateChange?: (
    snapshots: readonly LiveNetworkRouteSnapshot[],
    owners?: ReadonlyMap<string, LiveNetworkRouteOwnerState>,
  ) => void | Promise<void>;
}

export interface LiveNetworkRouteReleaseOptions {
  /** Keep the route out of new leases until browser/Profile cleanup is proven. */
  readonly cleanupUncertain?: boolean;
}

interface MutableRoute {
  readonly route: LiveNetworkRoute;
  state: LiveNetworkRouteState;
  cooldownUntil: number | null;
  failureCount: number;
  leaseId: string | null;
  owner: LiveNetworkRouteOwnerState | null;
  cleanupUncertain: boolean;
}

export class LiveNetworkRoutePool {
  readonly #routes: MutableRoute[];
  readonly #cooldownMs: number;
  readonly #clock: () => Date;
  readonly #leaseIdFactory: () => string;
  readonly #onStateChange: LiveNetworkRoutePoolOptions["onStateChange"];
  readonly #persistenceSignal: AbortSignal | undefined;
  readonly #persistenceController = new AbortController();
  readonly #onPersistenceRetry: LiveNetworkRoutePoolOptions["onPersistenceRetry"];
  #persistenceTail: Promise<void> | undefined;
  #pendingPersistence = 0;
  #persistenceFailed = false;
  #nextRouteIndex = 0;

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
    this.#leaseIdFactory = options.leaseIdFactory ?? randomUUID;
    this.#onStateChange = options.onStateChange;
    this.#persistenceSignal = options.persistenceSignal === undefined
      ? this.#persistenceController.signal
      : AbortSignal.any([options.persistenceSignal, this.#persistenceController.signal]);
    this.#onPersistenceRetry = options.onPersistenceRetry;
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
        (restored?.cleanupUncertain === true ||
          restoredCooldown !== null && Number.isFinite(restoredCooldown) &&
          restoredCooldown > this.#now());
      const keepDisabled = restored?.state === "DISABLED";
      return {
        route,
        // An interrupted lease is not safe to lend after a process restart.
        // The route-state recovery layer may pass AVAILABLE only after it has
        // proved the recorded browser/Profile owner is closed. Keep the
        // explicit IN_USE state in memory so it is not confused with a
        // permanently disabled route and cannot be accidentally reacquired.
        state: keepDisabled ? "DISABLED" as const
          : keepCooldown ? "COOLDOWN" as const
          : restored?.state === "IN_USE" ? "IN_USE" as const
            : "AVAILABLE" as const,
        cooldownUntil: keepCooldown ? restoredCooldown : null,
        failureCount:
          restored && Number.isSafeInteger(restored.failureCount) && restored.failureCount >= 0
            ? restored.failureCount
            : 0,
        leaseId: null,
        owner: null,
        cleanupUncertain: restored?.cleanupUncertain === true,
      };
    });
  }

  /** Stop recovery waits while allowing a final successful cleanup write. */
  public stopPersistenceRetries(reason?: unknown): void {
    this.#persistenceController.abort(reason);
  }

  public get persistenceFailed(): boolean {
    return this.#persistenceFailed;
  }

  public acquire(): LiveNetworkRouteLease | null;
  public acquire(
    reservationOwner: LiveNetworkRouteReservationOwner,
  ): Promise<LiveNetworkRouteLease | null>;
  public acquire(
    reservationOwner?: LiveNetworkRouteReservationOwner,
  ): LiveNetworkRouteLease | null | Promise<LiveNetworkRouteLease | null> {
    if (reservationOwner === undefined) return this.#acquireUnreserved();
    return this.#acquireReserved(reservationOwner);
  }

  /** Reserve a route and durably journal its RESERVING owner atomically. */
  public acquireWithReservation(
    reservationOwner: LiveNetworkRouteReservationOwner,
  ): Promise<LiveNetworkRouteLease | null> {
    return this.#acquireReserved(reservationOwner);
  }

  #acquireUnreserved(): LiveNetworkRouteLease | null {
    if (this.#pendingPersistence > 0 || this.#persistenceFailed || this.#persistenceSignal?.aborted) return null;
    this.#refresh();
    let selected: MutableRoute | undefined;
    for (let offset = 0; offset < this.#routes.length; offset += 1) {
      const index = (this.#nextRouteIndex + offset) % this.#routes.length;
      const candidate = this.#routes[index]!;
      if (candidate.state === "AVAILABLE" && !candidate.cleanupUncertain) {
        selected = candidate;
        this.#nextRouteIndex = (index + 1) % this.#routes.length;
        break;
      }
    }
    if (selected === undefined) return null;
    const leaseId = requiredId(this.#leaseIdFactory(), "routeLeaseId");
    selected.state = "IN_USE";
    selected.leaseId = leaseId;
    selected.owner = null;
    try {
      this.#notifyStateChangeSync();
    } catch (error) {
      selected.state = "DISABLED";
      selected.leaseId = null;
      if (!selected.cleanupUncertain) selected.owner = null;
      throw error;
    }
    return { leaseId, route: selected.route };
  }

  async #acquireReserved(
    reservationOwner: LiveNetworkRouteReservationOwner,
  ): Promise<LiveNetworkRouteLease | null> {
    if (this.#pendingPersistence > 0 || this.#persistenceFailed || this.#persistenceSignal?.aborted) return null;
    this.#refresh();
    let selected: MutableRoute | undefined;
    for (let offset = 0; offset < this.#routes.length; offset += 1) {
      const index = (this.#nextRouteIndex + offset) % this.#routes.length;
      const candidate = this.#routes[index]!;
      if (candidate.state === "AVAILABLE" && !candidate.cleanupUncertain) {
        selected = candidate;
        this.#nextRouteIndex = (index + 1) % this.#routes.length;
        break;
      }
    }
    if (selected === undefined) return null;
    const leaseId = requiredId(this.#leaseIdFactory(), "routeLeaseId");
    const owner = {
      ...reservationOwner,
      leaseId,
      phase: reservationOwner.phase ?? "RESERVING",
    } satisfies LiveNetworkRouteOwnerState;
    selected.state = "IN_USE";
    selected.leaseId = leaseId;
    selected.owner = owner;
    try {
      await this.#notifyStateChange(new Map([[selected.route.fingerprint(), owner]]));
    } catch (error) {
      selected.state = "DISABLED";
      selected.leaseId = null;
      if (!selected.cleanupUncertain) selected.owner = null;
      throw error;
    }
    return { leaseId, route: selected.route };
  }

  public async release(
    lease: LiveNetworkRouteLease,
    disposition: LiveNetworkRouteDisposition,
    options: LiveNetworkRouteReleaseOptions = {},
  ): Promise<void> {
    const selected = this.#routes.find(({ route }) => route.id === lease.route.id);
    if (!selected || selected.state !== "IN_USE" || selected.leaseId !== lease.leaseId) {
      throw new Error("STALE_NETWORK_ROUTE_LEASE");
    }
    const owner = selected.owner;
    selected.leaseId = null;
    if (disposition === "PROXY_NO_RESPONSE") {
      // A proven proxy transport failure permanently blacklists this route.
      // This also fails closed for an accidentally misclassified DIRECT
      // route; no Profile deletion is requested by this disposition.
      selected.failureCount += 1;
      selected.state = "DISABLED";
      selected.cooldownUntil = null;
      selected.cleanupUncertain = options.cleanupUncertain === true;
      await this.#notifyReleaseState(selected, owner);
      if (!selected.cleanupUncertain) selected.owner = null;
      return;
    }
    if (disposition === "PROFILE_IN_USE" || disposition === "NO_COOLDOWN") {
      selected.state = "AVAILABLE";
      selected.cooldownUntil = null;
      selected.cleanupUncertain = options.cleanupUncertain === true;
      await this.#notifyReleaseState(selected, owner);
      if (!selected.cleanupUncertain) selected.owner = null;
      return;
    }
    if (disposition !== "SUCCESS" && disposition !== "NO_SLOTS") {
      selected.failureCount += 1;
    }
    selected.state = "COOLDOWN";
    selected.cooldownUntil = this.#now() + this.#cooldownMs;
    selected.cleanupUncertain = options.cleanupUncertain === true;
    await this.#notifyReleaseState(selected, owner);
    if (!selected.cleanupUncertain) selected.owner = null;
  }

  /**
   * Preserve the already-applied business disposition while keeping an
   * unproven browser/Profile owner out of future leases.
   */
  public async markCleanupUncertain(fingerprint: string): Promise<void> {
    const selected = this.#routes.find(({ route }) => route.fingerprint() === fingerprint);
    if (selected === undefined || selected.state === "AVAILABLE") {
      throw new Error("INVALID_CLEANUP_UNCERTAIN_ROUTE");
    }
    selected.cleanupUncertain = true;
    try {
      await this.#notifyStateChange(this.#ownerMap(selected));
    } catch (error) {
      selected.state = "DISABLED";
      selected.cooldownUntil = null;
      throw error;
    }
  }

  /** Clear the fail-closed resource marker after closure is proven. */
  public async clearCleanupUncertain(fingerprint: string): Promise<void> {
    const selected = this.#routes.find(({ route }) => route.fingerprint() === fingerprint);
    if (selected === undefined) throw new Error("UNKNOWN_NETWORK_ROUTE");
    selected.cleanupUncertain = false;
    this.#refresh();
    try {
      await this.#notifyStateChange(this.#ownerMap(selected));
    } catch (error) {
      // A failed clear journal must never make a route rentable. Keep the
      // in-memory marker set while surfacing the persistence failure.
      selected.cleanupUncertain = true;
      throw error;
    }
  }

  public snapshot(): readonly LiveNetworkRouteSnapshot[] {
    this.#refresh();
    return this.#routes.map(({ route, state, cooldownUntil, failureCount, cleanupUncertain }) => ({
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state,
      cooldownUntil:
        cooldownUntil === null ? null : new Date(cooldownUntil).toISOString(),
      failureCount,
      ...(cleanupUncertain ? { cleanupUncertain: true } : {}),
    }));
  }

  public nextCooldownExpiry(): number | null {
    this.#refresh();
    const values = this.#routes
      .filter(({ state, cooldownUntil, cleanupUncertain }) =>
        state === "COOLDOWN" && cooldownUntil !== null && !cleanupUncertain)
      .map(({ cooldownUntil }) => cooldownUntil!);
    return values.length === 0 ? null : Math.min(...values);
  }

  public hasPotentialRoute(): boolean {
    if (this.#persistenceFailed || this.#persistenceSignal?.aborted) return false;
    if (this.#pendingPersistence > 0) return true;
    this.#refresh();
    // IN_USE is a crash-recovery hold, not an available route. Treating it as
    // potential work would make a batch wait forever when no authoritative
    // owner reconciliation is possible.
    return this.#routes.some(({ state, cleanupUncertain }) =>
      !cleanupUncertain && (state === "AVAILABLE" || state === "COOLDOWN"));
  }

  #refresh(): void {
    const now = this.#now();
    for (const route of this.#routes) {
      if (
        route.state === "COOLDOWN" &&
        route.cooldownUntil !== null &&
        !route.cleanupUncertain &&
        route.cooldownUntil <= now
      ) {
        route.state = "AVAILABLE";
        route.cooldownUntil = null;
      }
    }
  }

  async #notifyStateChange(
    owners: ReadonlyMap<string, LiveNetworkRouteOwnerState> = new Map(),
  ): Promise<void> {
    if (this.#onStateChange === undefined) return;
    const snapshots = this.#snapshotWithoutRefresh();
    const capturedOwners = new Map([...owners].map(([key, owner]) => [key, { ...owner }]));
    this.#pendingPersistence += 1;
    // Capture the transition now, then finish all retries before the next
    // snapshot can reach the journal. Never replay the business transition.
    const persist = async (): Promise<void> => {
      let retryCount = 0;
      for (;;) {
        // Shutdown must still journal cleanup once; cancellation only stops
        // recovery retries, and acquisition is independently guarded above.
        if (retryCount > 0) this.#persistenceSignal?.throwIfAborted();
        try {
          await this.#onStateChange!(snapshots, capturedOwners);
          return;
        } catch (error) {
          const code = transientPersistenceCode(error);
          if (code === undefined) throw error;
          retryCount += 1;
          try {
            // Observability must never replace the original write outcome.
            void Promise.resolve(this.#onPersistenceRetry?.({ code, retryCount })).catch(() => undefined);
          } catch { /* A failed observer cannot interrupt persistence recovery. */ }
          await delay(Math.min(250 * 2 ** Math.min(retryCount - 1, 5), 5_000), undefined, {
            signal: this.#persistenceSignal,
          });
        }
      }
    };
    const pending = this.#persistenceTail === undefined ? persist() : this.#persistenceTail.then(persist);
    this.#persistenceTail = pending;
    try {
      await pending;
    } catch (error) {
      // Stop queued snapshots after a terminal failure; they may otherwise
      // overwrite conservative rollback state established by the caller.
      this.#persistenceFailed = true;
      throw error;
    } finally {
      this.#pendingPersistence -= 1;
      if (this.#persistenceTail === pending && !this.#persistenceFailed) this.#persistenceTail = undefined;
    }
  }

  async #notifyReleaseState(
    selected: MutableRoute,
    owner: LiveNetworkRouteOwnerState | null,
  ): Promise<void> {
    try {
      await this.#notifyStateChange(
        owner === null
          ? new Map()
          : new Map([[selected.route.fingerprint(), owner]]),
      );
    } catch (error) {
      // A failed journal write means the route's ownership transition is not
      // durable. Keep it disabled in memory and surface the write failure.
      selected.state = "DISABLED";
      selected.cooldownUntil = null;
      throw error;
    }
  }

  #notifyStateChangeSync(): void {
    const pending = this.#onStateChange?.(this.#snapshotWithoutRefresh(), new Map());
    if (pending !== undefined && typeof (pending as Promise<void>).then === "function") {
      void (pending as Promise<void>).catch(() => undefined);
      throw new Error("ASYNC_ROUTE_STATE_PERSISTENCE_REQUIRES_RESERVATION");
    }
  }

  #ownerMap(
    selected: MutableRoute,
  ): ReadonlyMap<string, LiveNetworkRouteOwnerState> {
    return selected.owner === null
      ? new Map()
      : new Map([[selected.route.fingerprint(), selected.owner]]);
  }

  #snapshotWithoutRefresh(): readonly LiveNetworkRouteSnapshot[] {
    return this.#routes.map(({ route, state, cooldownUntil, failureCount, cleanupUncertain }) => ({
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state,
      cooldownUntil:
        cooldownUntil === null ? null : new Date(cooldownUntil).toISOString(),
      failureCount,
      ...(cleanupUncertain ? { cleanupUncertain: true } : {}),
    }));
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

function transientPersistenceCode(error: unknown): string | undefined {
  const transient = new Set(["EBUSY", "EAGAIN", "EPERM", "EACCES", "EMFILE", "ENFILE", "EIO", "ENOSPC", "ETIMEDOUT"]);
  const seen = new Set<object>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const value = current as { code?: unknown; cause?: unknown };
    if (typeof value.code === "string") return transient.has(value.code) ? value.code : undefined;
    current = value.cause;
  }
  return undefined;
}
