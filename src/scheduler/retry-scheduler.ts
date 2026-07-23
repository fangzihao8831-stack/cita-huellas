import { randomUUID } from "node:crypto";

export interface BackoffOptions {
  readonly minimumDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
  readonly random?: () => number;
}

export class BackoffPolicy {
  private readonly minimumDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;

  constructor(options: BackoffOptions = {}) {
    this.minimumDelayMs = options.minimumDelayMs ?? 300_000;
    this.maxDelayMs = options.maxDelayMs ?? 7_200_000;
    this.jitterRatio = options.jitterRatio ?? 0.1;
    this.random = options.random ?? Math.random;
    if (this.minimumDelayMs < 300_000) {
      throw new Error("minimum retry interval must be at least five minutes");
    }
    if (this.maxDelayMs < this.minimumDelayMs) {
      throw new Error("maximum retry interval must not be below minimum");
    }
  }

  delayMs(consecutiveNoSlots: number, serverDelayMs?: number): number {
    const exponent = Math.max(0, Math.min(20, consecutiveNoSlots));
    const exponential = Math.min(
      this.maxDelayMs,
      this.minimumDelayMs * 2 ** exponent,
    );
    const jitter = exponential * this.jitterRatio * (this.random() * 2 - 1);
    const calculated = Math.round(exponential + jitter);
    return Math.min(
      this.maxDelayMs,
      Math.max(this.minimumDelayMs, serverDelayMs ?? 0, calculated),
    );
  }
}

export interface ScheduledRun {
  readonly caseId: string;
  readonly target: string;
  readonly runId: string;
  readonly nextRunAt: string;
  readonly reason: "NO_SLOTS" | "RATE_LIMITED" | "ORIGIN_ERROR" | "NETWORK";
}

export interface ScheduleStore {
  put(run: ScheduledRun): Promise<void>;
  list(): Promise<readonly ScheduledRun[]>;
}

export class InMemoryScheduleStore implements ScheduleStore {
  private readonly scheduled: ScheduledRun[] = [];

  async put(run: ScheduledRun): Promise<void> {
    this.scheduled.push(structuredClone(run));
  }

  async list(): Promise<readonly ScheduledRun[]> {
    return structuredClone(this.scheduled);
  }
}

export interface ScheduleNoSlotsInput {
  readonly caseId: string;
  readonly target: string;
  readonly consecutiveNoSlots: number;
}

export interface RetrySchedulerOptions {
  readonly clock?: () => Date;
  readonly idFactory?: () => string;
  readonly backoff?: BackoffPolicy;
}

export class RetryScheduler {
  private readonly clock: () => Date;
  private readonly idFactory: () => string;
  private readonly backoff: BackoffPolicy;

  constructor(
    private readonly store: ScheduleStore,
    options: RetrySchedulerOptions = {},
  ) {
    this.clock = options.clock ?? (() => new Date());
    this.idFactory = options.idFactory ?? randomUUID;
    this.backoff = options.backoff ?? new BackoffPolicy();
  }

  async scheduleNoSlots(input: ScheduleNoSlotsInput): Promise<ScheduledRun> {
    const delay = this.backoff.delayMs(input.consecutiveNoSlots);
    const run: ScheduledRun = {
      caseId: input.caseId,
      target: input.target,
      runId: this.idFactory(),
      nextRunAt: new Date(this.clock().getTime() + delay).toISOString(),
      reason: "NO_SLOTS",
    };
    await this.store.put(run);
    return run;
  }
}
