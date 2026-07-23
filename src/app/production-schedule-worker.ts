import { setTimeout as delay } from "node:timers/promises";

import type {
  AckScheduleClaimInput,
  ClaimedScheduledRun,
  ClaimDueInput,
  ConcurrencyLimits,
} from "../scheduler/index.js";

export interface ScheduledProductionCoordinator {
  /** A coordinator created for this claim only; it must create a fresh context. */
  run(signal?: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
}

export interface ProductionScheduleWorkerStore {
  claimDueFairly(input: ClaimDueInput): Promise<readonly ClaimedScheduledRun[]>;
  ackClaim(input: AckScheduleClaimInput): Promise<void>;
}

export interface ProductionScheduleWorkerOptions {
  readonly store: ProductionScheduleWorkerStore;
  readonly workerId: string;
  readonly claimTtlMs: number;
  readonly limits: ConcurrencyLimits;
  readonly maxConcurrency: number;
  readonly createCoordinator: (
    claim: ClaimedScheduledRun,
  ) => ScheduledProductionCoordinator | Promise<ScheduledProductionCoordinator>;
  readonly isSuccessfulResult?: (result: unknown) => boolean;
  readonly clock?: () => Date;
}

export interface ProductionScheduleWorkerResult {
  readonly claimed: number;
  readonly acked: number;
  readonly failed: number;
}

/**
 * Explicitly driven scheduler worker. `runOnce` never installs a background
 * loop, making lifecycle and stop control the caller's responsibility.
 */
export class ProductionScheduleWorker {
  private readonly store: ProductionScheduleWorkerStore;
  private readonly workerId: string;
  private readonly claimTtlMs: number;
  private readonly limits: ConcurrencyLimits;
  private readonly maxConcurrency: number;
  private readonly createCoordinator: ProductionScheduleWorkerOptions["createCoordinator"];
  private readonly clock: () => Date;
  private readonly isSuccessfulResult: (result: unknown) => boolean;
  private readonly usedCoordinators = new WeakSet<object>();

  public constructor(options: ProductionScheduleWorkerOptions) {
    this.store = options.store;
    this.workerId = identity(options.workerId, "workerId");
    this.claimTtlMs = positiveInteger(options.claimTtlMs, "claimTtlMs");
    this.maxConcurrency = positiveInteger(
      options.maxConcurrency,
      "maxConcurrency",
    );
    this.limits = {
      global: positiveInteger(options.limits.global, "limits.global"),
      perCase: positiveInteger(options.limits.perCase, "limits.perCase"),
      perTarget: positiveInteger(options.limits.perTarget, "limits.perTarget"),
    };
    this.createCoordinator = options.createCoordinator;
    this.clock = options.clock ?? (() => new Date());
    this.isSuccessfulResult = options.isSuccessfulResult ?? defaultSuccessfulResult;
  }

  public async runOnce(
    signal?: AbortSignal,
  ): Promise<ProductionScheduleWorkerResult> {
    if (signal?.aborted) return { claimed: 0, acked: 0, failed: 0 };
    const now = clockEpoch(this.clock);
    const claims = await this.store.claimDueFairly({
      workerId: this.workerId,
      now,
      ttlMs: this.claimTtlMs,
      limits: {
        ...this.limits,
        global: Math.min(this.limits.global, this.maxConcurrency),
      },
    });
    if (claims.length > this.maxConcurrency) {
      throw new Error("schedule store exceeded requested worker concurrency");
    }
    const completed = await Promise.all(
      claims.map((claim) => this.executeClaim(claim, signal)),
    );
    const acked = completed.filter(Boolean).length;
    return {
      claimed: claims.length,
      acked,
      failed: claims.length - acked,
    };
  }

  public async runUntilStopped(
    signal: AbortSignal,
    pollIntervalMs = 1_000,
  ): Promise<ProductionScheduleWorkerResult> {
    const interval = positiveInteger(pollIntervalMs, "pollIntervalMs");
    let claimed = 0;
    let acked = 0;
    let failed = 0;
    while (!signal.aborted) {
      const result = await this.runOnce(signal);
      claimed += result.claimed;
      acked += result.acked;
      failed += result.failed;
      if (signal.aborted) break;
      try {
        await delay(interval, undefined, { signal });
      } catch (error) {
        if (!isAbort(error)) throw error;
      }
    }
    return { claimed, acked, failed };
  }

  private async executeClaim(
    claim: ClaimedScheduledRun,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    let coordinator: ScheduledProductionCoordinator | null = null;
    let closed = false;
    try {
      if (signal?.aborted) return false;
      const candidate = await this.createCoordinator(structuredClone(claim));
      if (this.usedCoordinators.has(candidate)) {
        throw new Error("scheduled coordinator instances cannot be reused");
      }
      this.usedCoordinators.add(candidate);
      coordinator = candidate;
      const result = await coordinator.run(signal);
      await coordinator.close();
      closed = true;
      if (!this.isSuccessfulResult(result)) return false;
      await this.store.ackClaim({
        runId: claim.runId,
        workerId: this.workerId,
        claimId: claim.claimId,
        claimVersion: claim.claimVersion,
        now: clockEpoch(this.clock),
      });
      return true;
    } catch {
      return false;
    } finally {
      if (coordinator !== null && !closed) {
        try {
          await coordinator.close();
        } catch {
          // A failed cleanup deliberately leaves the claim for TTL takeover.
        }
      }
    }
  }
}

function defaultSuccessfulResult(result: unknown): boolean {
  if (result === null || typeof result !== "object") return true;
  const record = result as Record<string, unknown>;
  if (record.kind === "RUN_RESULT") {
    return defaultSuccessfulResult(record.result);
  }
  if (record.kind === "GATE_OUTCOME" || record.kind === "DEPENDENCY_MISSING") {
    return false;
  }
  return record.outcome !== "FAILED";
}

function identity(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function clockEpoch(clock: () => Date): number {
  const value = clock();
  const epoch = value.getTime();
  if (!Number.isFinite(epoch)) throw new TypeError("clock returned an invalid Date");
  return epoch;
}

function isAbort(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}
