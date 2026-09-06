import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

import { acquireFileLease } from "../browser/persistence/persistent-profile-lease.js";
import type { LiveNetworkRoute } from "./live-network-route.js";
import type { LiveNetworkRouteSnapshot } from "./live-network-route-pool.js";

/** Stable installation-independent key material for the route-state lease. */
export const LIVE_NETWORK_ROUTE_STATE_LEASE_SECRET = new TextEncoder().encode(
  "cita-huellas-route-state-lock-v1",
);

export type LiveNetworkRouteOwnerVerification = "CLOSED" | "ACTIVE" | "UNKNOWN";

export interface LiveNetworkRouteOwnerState {
  readonly workerId: number;
  readonly leaseId: string;
  readonly adsPowerProfileId?: string;
  /** Process that reserved the route before a browser Profile was bound. */
  readonly processId?: number;
  /** RESERVING closes the acquire/bind crash window; BOUND has a Profile ID. */
  readonly phase?: "RESERVING" | "BOUND";
  readonly cleanupUncertain?: boolean;
}

export interface LiveNetworkRouteRestoreOptions {
  /** Test/host override for checking a reservation process after restart. */
  readonly processOwnerAlive?: (processId: number) => boolean;
}

export interface PersistedLiveNetworkRouteState extends LiveNetworkRouteSnapshot {
  readonly owner?: LiveNetworkRouteOwnerState;
  readonly cleanupUncertain?: boolean;
}

interface LiveNetworkRouteStateDocument {
  readonly schemaVersion: 1;
  readonly routes: readonly PersistedLiveNetworkRouteState[];
}

interface RestoreDecision {
  readonly route: LiveNetworkRoute;
  readonly original: PersistedLiveNetworkRouteState;
  readonly state: LiveNetworkRouteState;
  readonly owner: LiveNetworkRouteOwnerState | undefined;
  readonly cleanupUncertain: boolean;
}

type LiveNetworkRouteState = LiveNetworkRouteSnapshot["state"];

/**
 * Crash journal for route ownership. It stores route fingerprints and owner
 * identifiers only; proxy URLs and credentials are deliberately excluded.
 * Every operation is serialized by the OS-backed FileLease. There is no
 * directory lock, PID stale timeout, or filesystem reclamation path.
 */
export class LiveNetworkRouteStateStore {
  readonly #path: string;

  public constructor(path: string) {
    this.#path = resolve(path);
  }

  public async load(): Promise<readonly PersistedLiveNetworkRouteState[]> {
    return this.#withFileLease(() => this.#loadUnlocked());
  }

  #loadUnlocked(): readonly PersistedLiveNetworkRouteState[] {
    let content: string;
    try {
      content = readFileSync(this.#path, "utf8");
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return [];
      throw new Error("LIVE_NETWORK_ROUTE_STATE_UNREADABLE", { cause: error });
    }
    let value: unknown;
    try {
      value = JSON.parse(content) as unknown;
    } catch (error) {
      throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID", { cause: error });
    }
    return sanitizeDocument(value).routes;
  }

  /** Persist a complete pool snapshot before a lease transition is exposed. */
  public async save(
    snapshots: readonly LiveNetworkRouteSnapshot[],
    owners: ReadonlyMap<string, LiveNetworkRouteOwnerState> = new Map(),
  ): Promise<void> {
    await this.#withFileLease(async () => {
      const previous = new Map(this.#loadUnlocked().map((record) =>
        [record.fingerprint, record] as const));
      const currentRoutes = snapshots.map((snapshot) => {
        const normalized = sanitizeSnapshot(snapshot);
        return mergeSavedRecord(
          previous.get(normalized.fingerprint),
          normalized,
          owners.get(normalized.fingerprint),
        );
      });
      const currentFingerprints = new Set(currentRoutes.map((record) => record.fingerprint));
      const routes = [
        ...currentRoutes,
        ...[...previous.values()].filter((record) => !currentFingerprints.has(record.fingerprint)),
      ];
      this.#write({ schemaVersion: 1, routes });
    });
  }

  /** Associate a started AdsPower profile with its already-journaled route. */
  public async bindOwner(
    fingerprint: string,
    owner: LiveNetworkRouteOwnerState,
  ): Promise<void> {
    await this.#withFileLease(async () => {
      const document = this.#documentUnlocked();
      const normalizedOwner = sanitizeOwner(owner);
      let found = false;
      const routes = document.routes.map((record) => {
        if (record.fingerprint !== fingerprint) return record;
        found = true;
        if (record.state === "DISABLED") return record;
        if (record.state !== "IN_USE") {
          throw new Error("LIVE_NETWORK_ROUTE_OWNER_NOT_IN_USE");
        }
        assertOwner(record, normalizedOwner.leaseId);
        return {
          ...record,
          owner: normalizedOwner,
          ...(record.cleanupUncertain === true ? { cleanupUncertain: true } : {}),
        };
      });
      if (!found) throw new Error("UNKNOWN_NETWORK_ROUTE");
      this.#write({ schemaVersion: 1, routes });
    });
  }

  /** Mark a held route as uncertain without ever making it available. */
  public async markCleanupUncertain(
    fingerprint: string,
    ownerLeaseId?: string,
  ): Promise<void> {
    await this.#withFileLease(async () => {
      const document = this.#documentUnlocked();
      let found = false;
      const routes = document.routes.map((record) => {
        if (record.fingerprint !== fingerprint) return record;
        found = true;
        if (record.state === "AVAILABLE") {
          throw new Error("INVALID_CLEANUP_UNCERTAIN_ROUTE");
        }
        assertOwner(record, ownerLeaseId);
        return { ...record, cleanupUncertain: true };
      });
      if (!found) throw new Error("UNKNOWN_NETWORK_ROUTE");
      this.#write({ schemaVersion: 1, routes });
    });
  }

  /** Clear the cleanup marker and stale owner after closure is proven. */
  public async clearCleanupUncertain(
    fingerprint: string,
    ownerLeaseId?: string,
  ): Promise<void> {
    await this.#withFileLease(async () => {
      const document = this.#documentUnlocked();
      let found = false;
      const routes = document.routes.map((record) => {
        if (record.fingerprint !== fingerprint) return record;
        found = true;
        assertOwner(record, ownerLeaseId);
        const { owner: _owner, cleanupUncertain: _cleanupUncertain, ...rest } = record;
        return rest;
      });
      if (!found) throw new Error("UNKNOWN_NETWORK_ROUTE");
      this.#write({ schemaVersion: 1, routes });
    });
  }

  /**
   * Restore state for the current route catalog. IN_USE records are returned
   * as IN_USE unless AdsPower proves their recorded owner inactive. Cooldowns
   * and failed-proxy exclusions belong to one run and reset on restart once
   * there is no unresolved browser owner.
   *
   * The lease deliberately spans owner verification. The latest document is
   * still read before the atomic write and any record that changed underneath
   * the verification decision wins, so an external writer cannot be degraded
   * by an old verification result.
   */
  public async restore(
    routes: readonly LiveNetworkRoute[],
    verifyOwner?: (
      adsPowerProfileId: string,
    ) => Promise<LiveNetworkRouteOwnerVerification>,
    options: LiveNetworkRouteRestoreOptions = {},
  ): Promise<readonly LiveNetworkRouteSnapshot[]> {
    return this.#withFileLease(async () => {
      const persisted = this.#loadUnlocked();
      const byFingerprint = new Map(persisted.map((record) =>
        [record.fingerprint, record] as const));
      const decisions: RestoreDecision[] = [];
      for (const route of routes) {
        const fingerprint = route.fingerprint();
        const record = byFingerprint.get(fingerprint);
        if (record === undefined) continue;
        let state = record.state;
        let owner: LiveNetworkRouteOwnerState | undefined = record.owner;
        let cleanupUncertain = record.cleanupUncertain === true;
        if (state === "IN_USE" || cleanupUncertain) {
          let verification: LiveNetworkRouteOwnerVerification = "UNKNOWN";
          const profileId = owner?.adsPowerProfileId;
          if (profileId !== undefined && verifyOwner !== undefined) {
            try {
              verification = await verifyOwner(profileId);
            } catch {
              verification = "UNKNOWN";
            }
          }
          // A reservation with no Profile ID means the process had not yet
          // acquired/started a browser. If that reserving process is gone, the
          // startup reconcile can safely reclaim the route; a BOUND owner with
          // an unknown Profile remains fail-closed.
          if (profileId === undefined && owner?.phase === "RESERVING" &&
              owner.processId !== undefined) {
            const alive = processOwnerStatus(
              owner.processId,
              options.processOwnerAlive ?? isProcessAlive,
            );
            if (alive === "CLOSED") verification = "CLOSED";
          }
          if (verification === "CLOSED") {
            state = "AVAILABLE";
            owner = undefined;
            cleanupUncertain = false;
          }
        } else {
          state = "AVAILABLE";
          owner = undefined;
        }
        decisions.push({
          route,
          original: record,
          state,
          owner,
          cleanupUncertain,
        });
      }

      const latest = new Map(this.#loadUnlocked().map((record) =>
        [record.fingerprint, record] as const));
      const merged = decisions.map((decision) => {
        const current = latest.get(decision.original.fingerprint);
        return mergeRestoreDecision(decision, current);
      });
      const currentFingerprints = new Set(merged.map((record) => record.fingerprint));
      const routesToWrite = [
        ...merged,
        ...[...latest.values()].filter((record) => !currentFingerprints.has(record.fingerprint)),
      ];
      const changed = !sameDocumentRoutes(latest, routesToWrite);
      if (changed) this.#write({ schemaVersion: 1, routes: routesToWrite });

      return decisions.map((decision) => {
        const record = latest.get(decision.original.fingerprint);
        const mergedRecord = merged.find(({ fingerprint }) =>
          fingerprint === decision.original.fingerprint,
        )!;
        // A changed latest record is the authoritative result returned to the
        // pool too; otherwise restore's own decision is the result.
        const authoritative = record !== undefined &&
            !samePersistedRecord(record, decision.original)
          ? record
          : mergedRecord;
        return {
          id: decision.route.id,
          fingerprint: decision.route.fingerprint(),
          kind: decision.route.kind,
          state: authoritative.state,
          cooldownUntil: authoritative.state === "DISABLED"
            ? null
            : authoritative.cooldownUntil,
          failureCount: authoritative.failureCount,
          ...(authoritative.cleanupUncertain === true
            ? { cleanupUncertain: true }
            : {}),
        } satisfies LiveNetworkRouteSnapshot;
      });
    });
  }

  #documentUnlocked(): LiveNetworkRouteStateDocument {
    return {
      schemaVersion: 1,
      routes: this.#loadUnlocked(),
    };
  }

  #write(document: LiveNetworkRouteStateDocument): void {
    const parent = dirname(this.#path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodBestEffort(parent, 0o700);
    const temporary = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
    const serialized = `${JSON.stringify(document, null, 2)}\n`;
    writeFileSync(temporary, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodBestEffort(temporary, 0o600);
    try {
      try {
        renameSync(temporary, this.#path);
      } catch (error) {
        if (!isNodeError(error, "EEXIST") && !isNodeError(error, "EPERM")) throw error;
        // Windows can reject rename-over-existing. Never remove the target:
        // that creates a visible missing-file window for another process. The
        // fallback overwrites the existing inode while the state-file lease
        // is held, so cooperating readers still see a complete document.
        copyFileSync(temporary, this.#path);
      }
      chmodBestEffort(this.#path, 0o600);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  /**
   * OS-backed cross-process lease for every route-state transaction. The
   * kernel releases the endpoint when this process exits; no stale owner
   * directory can be removed by a contender and a lease can only release its
   * own endpoint through the FileLease handle.
   */
  async #withFileLease<T>(task: () => Promise<T> | T): Promise<T> {
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    chmodBestEffort(dirname(this.#path), 0o700);
    const lease = await acquireFileLease(this.#path, {
      busyError: "LIVE_NETWORK_ROUTE_STATE_LOCK_BUSY",
      endpointSecret: LIVE_NETWORK_ROUTE_STATE_LEASE_SECRET,
      waitMilliseconds: 60_000,
    });
    try {
      return await task();
    } finally {
      await lease.release();
    }
  }
}

function mergeSavedRecord(
  previous: PersistedLiveNetworkRouteState | undefined,
  snapshot: LiveNetworkRouteSnapshot,
  incomingOwner: LiveNetworkRouteOwnerState | undefined,
): PersistedLiveNetworkRouteState {
  const ownerlessNoop = previous !== undefined && incomingOwner === undefined &&
    sameRouteState(previous, snapshot);
  if (previous?.owner !== undefined && !sameOwnerLease(previous.owner, incomingOwner) &&
      !ownerlessNoop) {
    throw new Error("LIVE_NETWORK_ROUTE_OWNER_MISMATCH");
  }

  // Within a run a stale pool snapshot must not re-enable a failed proxy.
  // Only startup restore resets these exclusions after checking ownership.
  if (previous?.state === "DISABLED" && snapshot.state !== "DISABLED") {
    throw new Error("LIVE_NETWORK_ROUTE_DISABLED");
  }

  const owner = snapshot.cleanupUncertain === true
    ? previous?.owner ?? sanitizeOptionalOwner(incomingOwner)
    : snapshot.state === "IN_USE"
      ? ownerForHeldRecord(previous?.owner, incomingOwner)
      : undefined;
  // The pool sends a complete snapshot for each transition. Once the same
  // durable owner proves cleanup, the omitted marker is the clear operation;
  // an unrelated writer cannot clear it because the owner check above fails.
  const cleanupUncertain = snapshot.cleanupUncertain === true;
  const failureCount = Math.max(previous?.failureCount ?? 0, snapshot.failureCount);
  return {
    ...snapshot,
    failureCount,
    ...(owner === undefined ? {} : { owner }),
    ...(cleanupUncertain ? { cleanupUncertain: true } : {}),
  };
}

function ownerForHeldRecord(
  previous: LiveNetworkRouteOwnerState | undefined,
  incoming: LiveNetworkRouteOwnerState | undefined,
): LiveNetworkRouteOwnerState | undefined {
  if (previous !== undefined && incoming !== undefined &&
      previous.leaseId === incoming.leaseId &&
      previous.adsPowerProfileId !== undefined && incoming.adsPowerProfileId === undefined) {
    return previous;
  }
  return sanitizeOptionalOwner(incoming) ?? previous;
}

function mergeRestoreDecision(
  decision: RestoreDecision,
  latest: PersistedLiveNetworkRouteState | undefined,
): PersistedLiveNetworkRouteState {
  if (latest !== undefined && !samePersistedRecord(latest, decision.original)) {
    // Any newer record wins. In particular this preserves DISABLED,
    // cleanupUncertain, and a replacement owner while old async verification
    // is still in flight.
    return latest;
  }
  return {
    id: decision.route.id,
    fingerprint: decision.route.fingerprint(),
    kind: decision.route.kind,
    state: decision.state,
    cooldownUntil: decision.state === "AVAILABLE" || decision.state === "DISABLED"
      ? null : decision.original.cooldownUntil,
    failureCount: decision.state === "AVAILABLE" ? 0 : decision.original.failureCount,
    ...(decision.owner === undefined ? {} : { owner: decision.owner }),
    ...(decision.cleanupUncertain ? { cleanupUncertain: true } : {}),
  };
}

function sameDocumentRoutes(
  latest: ReadonlyMap<string, PersistedLiveNetworkRouteState>,
  routes: readonly PersistedLiveNetworkRouteState[],
): boolean {
  if (latest.size !== routes.length) return false;
  return routes.every((record) => {
    const current = latest.get(record.fingerprint);
    return current !== undefined && samePersistedRecord(current, record);
  });
}

function samePersistedRecord(
  left: PersistedLiveNetworkRouteState,
  right: PersistedLiveNetworkRouteState,
): boolean {
  return left.id === right.id &&
    left.fingerprint === right.fingerprint &&
    left.kind === right.kind &&
    left.state === right.state &&
    left.cooldownUntil === right.cooldownUntil &&
    left.failureCount === right.failureCount &&
    left.cleanupUncertain === right.cleanupUncertain &&
    sameOptionalOwner(left.owner, right.owner);
}

function sameRouteState(
  left: PersistedLiveNetworkRouteState,
  right: LiveNetworkRouteSnapshot,
): boolean {
  return left.id === right.id &&
    left.fingerprint === right.fingerprint &&
    left.kind === right.kind &&
    left.state === right.state &&
    left.cooldownUntil === right.cooldownUntil &&
    left.failureCount === right.failureCount &&
    left.cleanupUncertain === right.cleanupUncertain;
}

function sameOptionalOwner(
  left: LiveNetworkRouteOwnerState | undefined,
  right: LiveNetworkRouteOwnerState | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.workerId === right.workerId &&
    left.leaseId === right.leaseId &&
    left.adsPowerProfileId === right.adsPowerProfileId &&
    left.processId === right.processId &&
    left.phase === right.phase &&
    left.cleanupUncertain === right.cleanupUncertain;
}

function sameOwnerLease(
  left: LiveNetworkRouteOwnerState | undefined,
  right: LiveNetworkRouteOwnerState | undefined,
): boolean {
  return left !== undefined && right !== undefined && left.leaseId === right.leaseId;
}

function sanitizeOptionalOwner(
  owner: LiveNetworkRouteOwnerState | undefined,
): LiveNetworkRouteOwnerState | undefined {
  return owner === undefined ? undefined : sanitizeOwner(owner);
}

function assertOwner(
  record: PersistedLiveNetworkRouteState,
  ownerLeaseId: string | undefined,
): void {
  if (record.owner !== undefined && record.owner.leaseId !== ownerLeaseId) {
    throw new Error("LIVE_NETWORK_ROUTE_OWNER_MISMATCH");
  }
}

function sanitizeDocument(value: unknown): LiveNetworkRouteStateDocument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID");
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== 1 || !Array.isArray(candidate.routes)) {
    throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID");
  }
  return {
    schemaVersion: 1,
    routes: candidate.routes.map((record) => sanitizeRecord(record)),
  };
}

function sanitizeRecord(value: unknown): PersistedLiveNetworkRouteState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID");
  }
  const candidate = value as Record<string, unknown>;
  const snapshot = sanitizeSnapshot(candidate);
  const owner = candidate.owner === undefined ? undefined : sanitizeOwner(candidate.owner);
  if (candidate.cleanupUncertain !== undefined && typeof candidate.cleanupUncertain !== "boolean") {
    throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID");
  }
  return {
    ...snapshot,
    ...(owner === undefined ? {} : { owner }),
    ...(candidate.cleanupUncertain === true ? { cleanupUncertain: true } : {}),
  };
}

function sanitizeSnapshot(value: unknown): LiveNetworkRouteSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID");
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== "string" || candidate.id.trim() === "" ||
    typeof candidate.fingerprint !== "string" || candidate.fingerprint.trim() === "" ||
    (candidate.kind !== "DIRECT" && candidate.kind !== "PROXY") ||
    !( ["AVAILABLE", "IN_USE", "COOLDOWN", "DISABLED"] as const).includes(
      candidate.state as LiveNetworkRouteSnapshot["state"],
    ) ||
    (candidate.cooldownUntil !== null && typeof candidate.cooldownUntil !== "string") ||
    !Number.isSafeInteger(candidate.failureCount) || (candidate.failureCount as number) < 0 ||
    (candidate.cleanupUncertain !== undefined && typeof candidate.cleanupUncertain !== "boolean")) {
    throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID");
  }
  return {
    id: candidate.id,
    fingerprint: candidate.fingerprint,
    kind: candidate.kind,
    state: candidate.state,
    cooldownUntil: candidate.cooldownUntil,
    failureCount: candidate.failureCount,
    ...(candidate.cleanupUncertain === true ? { cleanupUncertain: true } : {}),
  } as LiveNetworkRouteSnapshot;
}

function sanitizeOwner(value: unknown): LiveNetworkRouteOwnerState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID");
  }
  const candidate = value as Record<string, unknown>;
  if (!Number.isSafeInteger(candidate.workerId) || (candidate.workerId as number) < 1 ||
    typeof candidate.leaseId !== "string" || candidate.leaseId.trim() === "" ||
    (candidate.adsPowerProfileId !== undefined &&
      (typeof candidate.adsPowerProfileId !== "string" || candidate.adsPowerProfileId.trim() === "")) ||
    (candidate.cleanupUncertain !== undefined && typeof candidate.cleanupUncertain !== "boolean") ||
    (candidate.processId !== undefined &&
      (!Number.isSafeInteger(candidate.processId) || (candidate.processId as number) < 1)) ||
    (candidate.phase !== undefined && candidate.phase !== "RESERVING" && candidate.phase !== "BOUND")) {
    throw new Error("LIVE_NETWORK_ROUTE_STATE_INVALID");
  }
  return {
    workerId: candidate.workerId as number,
    leaseId: candidate.leaseId,
    ...(candidate.adsPowerProfileId === undefined ? {} : {
      adsPowerProfileId: candidate.adsPowerProfileId,
    }),
    ...(candidate.cleanupUncertain === true ? { cleanupUncertain: true } : {}),
    ...(candidate.processId === undefined ? {} : { processId: candidate.processId as number }),
    ...(candidate.phase === undefined ? {} : { phase: candidate.phase }),
  };
}

function chmodBestEffort(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Windows ACLs, rather than POSIX mode bits, are authoritative.
  }
}

function isNodeError(value: unknown, code: string): value is NodeJS.ErrnoException {
  return value instanceof Error && (value as NodeJS.ErrnoException).code === code;
}

function processOwnerStatus(
  processId: number,
  processOwnerAlive: (processId: number) => boolean,
): "ALIVE" | "CLOSED" | "UNKNOWN" {
  try {
    const alive = processOwnerAlive(processId);
    return alive === true ? "ALIVE" : alive === false ? "CLOSED" : "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

function isProcessAlive(processId: number): boolean {
  if (processId === process.pid) return true;
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    if (isNodeError(error, "ESRCH")) return false;
    if (isNodeError(error, "EPERM")) return true;
    throw error;
  }
}
