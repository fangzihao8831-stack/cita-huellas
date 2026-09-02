import type {
  LiveNetworkRouteDisposition,
  LiveNetworkRouteLease,
  LiveNetworkRoutePool,
} from "../network/index.js";
import type { DurableConfirmation } from "../orchestration/types.js";

export interface BatchApplicant {
  readonly id: string;
  /** Stable prepared-case identity used to reject checkpoint state from another case. */
  readonly checkpointBinding?: string;
  readonly nextEligibleAt?: number;
  readonly queueSequence?: number;
  readonly confirmationPending?: boolean;
  /** Ordered province target currently being attempted. */
  targetIndex?: number;
  /** Per-target retry times; empty only for legacy single-target applicants. */
  readonly targetEligibleAt?: readonly number[];
}

export type BatchAttemptOutcome =
  | "CONFIRMED"
  | "NO_SLOTS"
  | "SHADOW_BAN"
  | "PROXY_NO_RESPONSE"
  | "PAGE_REJECTED"
  | "RATE_LIMITED"
  | "TARGET_TIMEOUT"
  | "ACTION_REQUIRED"
  | "EXISTING_APPOINTMENT"
  | "STOPPED_AT_CHECKPOINT"
  | "PROFILE_IN_USE"
  | "OTHER_FAILURE";

export interface BatchAttemptResult {
  readonly outcome: BatchAttemptOutcome;
  /** Confirmation facts read back from the authoritative website. */
  readonly authoritativeConfirmation?: DurableConfirmation;
  /** A confirmed outside-window appointment leaves this applicant enabled. */
  readonly continueAfterConfirmation?: boolean;
  /** Preference facts recomputed from the authoritative confirmation. */
  readonly authoritativePreference?: {
    readonly date: string;
    readonly time: string;
    readonly preferenceTier: string;
    readonly idealDate: boolean;
    readonly idealTime: boolean;
  };
  readonly authoritativePreferenceTier?: string;
  readonly authoritativeIdealDate?: boolean;
  readonly authoritativeIdealTime?: boolean;
  readonly nextEligibleAt?: number;
  /** Stop this applicant without retrying when its identity cannot rotate safely. */
  readonly haltApplicant?: boolean;
  /** The Shadow Ban was verified but paired identity generation failed atomically. */
  readonly shadowBanRotationFailed?: boolean;
  readonly shadowBanEvidence?: {
    readonly operationCode: string;
    readonly occurredAt: string;
  };
}

export interface LiveBatchEvent {
  readonly type:
    | "ATTEMPT_STARTED"
    | "ATTEMPT_FINISHED"
    | "APPLICANT_DISABLED"
    | "APPLICANT_DISABLE_FAILED"
    | "WAITING_FOR_ROUTE"
    | "STOPPED";
  readonly workerId: number;
  readonly applicantId?: string;
  readonly routeId?: string;
  readonly outcome?: BatchAttemptOutcome;
  readonly continueAfterConfirmation?: boolean;
  readonly authoritativePreference?: BatchAttemptResult["authoritativePreference"];
  readonly authoritativePreferenceTier?: string;
  readonly authoritativeIdealDate?: boolean;
  readonly authoritativeIdealTime?: boolean;
  readonly shadowBanEvidence?: BatchAttemptResult["shadowBanEvidence"];
  readonly shadowBanRotationFailed?: boolean;
}

export interface LiveBatchCoordinatorOptions<TApplicant extends BatchApplicant> {
  readonly threads: number;
  readonly cycleDelayMs: number;
  readonly routePool: LiveNetworkRoutePool;
  readonly runAttempt: (
    applicant: TApplicant,
    routeLease: LiveNetworkRouteLease,
    signal: AbortSignal,
  ) => Promise<BatchAttemptResult>;
  readonly disableApplicant: (applicant: TApplicant) => Promise<void>;
  readonly clock?: () => Date;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly event?: (event: LiveBatchEvent) => void;
  readonly idlePollMs?: number;
  readonly checkpoint?: (snapshot: LiveBatchCheckpoint) => Promise<void>;
}

export interface LiveBatchCheckpoint {
  readonly applicants: readonly {
    readonly id: string;
    /** Missing only in legacy checkpoints, which callers must not restore by id alone. */
    readonly binding?: string;
    readonly enabled: boolean;
    readonly leased: boolean;
    readonly nextEligibleAt: number;
    readonly sequence: number;
    readonly confirmationPending?: boolean;
    readonly targetIndex?: number;
    readonly targetEligibleAt?: readonly number[];
  }[];
  readonly routes: ReturnType<LiveNetworkRoutePool["snapshot"]>;
}

export interface LiveBatchRunResult {
  readonly stopped: boolean;
  readonly confirmedApplicantIds: readonly string[];
  readonly remainingApplicantIds: readonly string[];
  readonly routesExhausted: boolean;
}

export class FatalBatchAttemptError extends Error {
  public constructor(code: string) {
    super(code);
    this.name = "FatalBatchAttemptError";
  }
}

interface ApplicantState<TApplicant> {
  readonly applicant: TApplicant;
  enabled: boolean;
  leased: boolean;
  nextEligibleAt: number;
  sequence: number;
  confirmationPending: boolean;
  paused: boolean;
}

export class LiveBatchCoordinator<TApplicant extends BatchApplicant> {
  readonly #threads: number;
  readonly #cycleDelayMs: number;
  readonly #routePool: LiveNetworkRoutePool;
  readonly #runAttempt: LiveBatchCoordinatorOptions<TApplicant>["runAttempt"];
  readonly #disableApplicant: LiveBatchCoordinatorOptions<TApplicant>["disableApplicant"];
  readonly #clock: () => Date;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #event: (event: LiveBatchEvent) => void;
  readonly #idlePollMs: number;
  readonly #checkpoint: (snapshot: LiveBatchCheckpoint) => Promise<void>;
  #sequence = 0;
  #nextAttemptStartAt = 0;
  #attemptStartTail: Promise<void> = Promise.resolve();

  public constructor(options: LiveBatchCoordinatorOptions<TApplicant>) {
    this.#threads = positiveInteger(options.threads, "threads");
    this.#cycleDelayMs = nonNegativeInteger(options.cycleDelayMs, "cycleDelayMs");
    this.#routePool = options.routePool;
    this.#runAttempt = options.runAttempt;
    this.#disableApplicant = options.disableApplicant;
    this.#clock = options.clock ?? (() => new Date());
    this.#sleep = options.sleep ?? delay;
    this.#event = options.event ?? (() => undefined);
    this.#idlePollMs = positiveInteger(options.idlePollMs ?? 250, "idlePollMs");
    this.#checkpoint = options.checkpoint ?? (() => Promise.resolve());
  }

  public async run(
    applicants: readonly TApplicant[],
    signal?: AbortSignal,
  ): Promise<LiveBatchRunResult> {
    if (new Set(applicants.map(({ id }) => id)).size !== applicants.length) {
      throw new Error("DUPLICATE_BATCH_APPLICANT");
    }
    const states = applicants.map((applicant, index): ApplicantState<TApplicant> => ({
      applicant,
      enabled: true,
      leased: false,
      nextEligibleAt: 0,
      ...(applicant.nextEligibleAt === undefined
        ? {}
        : { nextEligibleAt: applicant.nextEligibleAt }),
      sequence: applicant.queueSequence ?? index,
      confirmationPending: applicant.confirmationPending ?? false,
      paused: false,
    }));
    this.#sequence = Math.max(states.length, ...states.map(({ sequence }) => sequence + 1));
    const confirmed = new Set(
      states
        .filter(({ confirmationPending }) => confirmationPending)
        .map(({ applicant }) => applicant.id),
    );
    const workerCount = Math.min(this.#threads, states.length);
    const stop = new AbortController();
    const forwardAbort = () => stop.abort(signal?.reason);
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    let settled: PromiseSettledResult<void>[];
    try {
      await this.#saveCheckpoint(states);
      settled = await Promise.allSettled(
        Array.from({ length: workerCount }, (_, index) =>
          this.#worker(
            index + 1,
            states,
            confirmed,
            stop.signal,
          ).catch((error) => {
              stop.abort(error);
              throw error;
            })
        ),
      );
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
    }
    const rejected = settled.find(
      (item): item is PromiseRejectedResult => item.status === "rejected",
    );
    if (rejected !== undefined) throw rejected.reason;
    return {
      stopped: signal?.aborted ?? false,
      confirmedApplicantIds: [...confirmed],
      remainingApplicantIds: states
        .filter(({ enabled }) => enabled)
        .map(({ applicant }) => applicant.id),
      routesExhausted:
        states.some(({ enabled }) => enabled) && !this.#routePool.hasPotentialRoute(),
    };
  }

  async #worker(
    workerId: number,
    states: ApplicantState<TApplicant>[],
    confirmed: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    while (!signal?.aborted) {
      if (!states.some(({ enabled, paused }) => enabled && !paused)) return;
      const state = this.#takeApplicant(states);
      if (!state) {
        await this.#sleep(this.#nextWait(states));
        continue;
      }
      if (state.confirmationPending) {
        await this.#completeDisable(workerId, state, states);
        continue;
      }
      const routeLease = this.#routePool.acquire();
      if (!routeLease) {
        state.leased = false;
        if (
          !this.#routePool.hasPotentialRoute() &&
          !states.some(({ enabled, confirmationPending }) =>
            enabled && confirmationPending
          )
        ) {
          this.#event({ type: "STOPPED", workerId });
          return;
        }
        this.#event({ type: "WAITING_FOR_ROUTE", workerId });
        await this.#sleep(this.#routeWait());
        continue;
      }

      const attemptTurnAcquired = await this.#acquireAttemptTurn(signal);
      if (!attemptTurnAcquired) {
        this.#routePool.release(routeLease, "NO_COOLDOWN");
        state.leased = false;
        return;
      }

      this.#event({
        type: "ATTEMPT_STARTED",
        workerId,
        applicantId: state.applicant.id,
        routeId: routeLease.route.id,
      });
      let result: BatchAttemptResult;
      try {
        result = await this.#runAttempt(state.applicant, routeLease, signal);
      } catch (error) {
        if (error instanceof FatalBatchAttemptError) {
          this.#routePool.release(routeLease, "OTHER_FAILURE");
          state.leased = false;
          await this.#saveCheckpoint(states);
          throw error;
        }
        result = { outcome: "OTHER_FAILURE" };
      }
      this.#routePool.release(routeLease, routeDisposition(result.outcome));
      this.#event({
        type: "ATTEMPT_FINISHED",
        workerId,
        applicantId: state.applicant.id,
        routeId: routeLease.route.id,
        outcome: result.outcome,
        ...(result.continueAfterConfirmation === undefined
          ? {}
          : { continueAfterConfirmation: result.continueAfterConfirmation }),
        ...(result.authoritativePreference === undefined
          ? {}
          : { authoritativePreference: result.authoritativePreference }),
        ...(result.authoritativePreferenceTier === undefined
          ? {}
          : { authoritativePreferenceTier: result.authoritativePreferenceTier }),
        ...(result.authoritativeIdealDate === undefined
          ? {}
          : { authoritativeIdealDate: result.authoritativeIdealDate }),
        ...(result.authoritativeIdealTime === undefined
          ? {}
          : { authoritativeIdealTime: result.authoritativeIdealTime }),
        ...(result.shadowBanEvidence === undefined
          ? {}
          : { shadowBanEvidence: result.shadowBanEvidence }),
        ...(result.shadowBanRotationFailed === true
          ? { shadowBanRotationFailed: true }
          : {}),
      });

      if (signal.aborted) {
        if (result.haltApplicant) {
          state.leased = false;
          state.paused = true;
        } else if (result.outcome === "CONFIRMED") {
          confirmed.add(state.applicant.id);
          if (result.continueAfterConfirmation === true) {
            state.confirmationPending = false;
            this.#scheduleNextAttempt(state, result);
          } else {
            state.confirmationPending = true;
            state.leased = false;
          }
        } else if (result.outcome === "EXISTING_APPOINTMENT") {
          if (result.continueAfterConfirmation === true) {
            this.#scheduleNextAttempt(state, result);
          } else {
            state.leased = false;
            state.paused = true;
          }
        } else if (result.outcome === "STOPPED_AT_CHECKPOINT") {
          state.leased = false;
        } else {
          this.#scheduleNextAttempt(state, result);
        }
        await this.#saveCheckpoint(states);
        return;
      }

      if (result.haltApplicant) {
        state.leased = false;
        state.paused = true;
        await this.#saveCheckpoint(states);
        continue;
      }

      if (result.outcome === "CONFIRMED") {
        confirmed.add(state.applicant.id);
        if (result.continueAfterConfirmation === true) {
          state.confirmationPending = false;
          this.#scheduleNextAttempt(state, result);
          await this.#saveCheckpoint(states);
          continue;
        }
        state.confirmationPending = true;
        await this.#saveCheckpoint(states);
        await this.#completeDisable(workerId, state, states);
        continue;
      }

      if (result.outcome === "EXISTING_APPOINTMENT") {
        if (result.continueAfterConfirmation === true) {
          confirmed.add(state.applicant.id);
          state.confirmationPending = false;
          this.#scheduleNextAttempt(state, result);
          await this.#saveCheckpoint(states);
          continue;
        }
        if (result.continueAfterConfirmation !== false) {
          // An existing-appointment signal without authoritative date facts
          // is not a terminal confirmation. Pause for recovery; never disable.
          state.leased = false;
          state.paused = true;
          await this.#saveCheckpoint(states);
          continue;
        }
        confirmed.add(state.applicant.id);
        state.confirmationPending = true;
        await this.#saveCheckpoint(states);
        await this.#completeDisable(workerId, state, states);
        continue;
      }

      this.#scheduleNextAttempt(state, result);
      await this.#saveCheckpoint(states);
    }
  }

  #scheduleNextAttempt(
    state: ApplicantState<TApplicant>,
    result: BatchAttemptResult,
  ): void {
    state.leased = false;
    state.sequence = this.#sequence++;
    state.nextEligibleAt = result.nextEligibleAt ??
      this.#now() + this.#cycleDelayMs;
  }

  #takeApplicant(
    states: ApplicantState<TApplicant>[],
  ): ApplicantState<TApplicant> | null {
    const now = this.#now();
    const enabled = states.filter(({ enabled, leased, paused }) =>
      enabled && !leased && !paused
    );
    const candidates =
      !this.#routePool.hasPotentialRoute() &&
        enabled.some(({ confirmationPending }) => confirmationPending)
        ? enabled.filter(({ confirmationPending }) => confirmationPending)
        : enabled;
    const next = candidates
      .filter(({ enabled, leased, nextEligibleAt }) =>
        enabled && !leased && nextEligibleAt <= now
      )
      .sort((left, right) =>
        left.nextEligibleAt - right.nextEligibleAt ||
        left.sequence - right.sequence
      )[0];
    if (!next) return null;
    next.leased = true;
    return next;
  }

  #nextWait(states: ApplicantState<TApplicant>[]): number {
    const now = this.#now();
    const enabled = states.filter(({ enabled, leased, paused }) =>
      enabled && !leased && !paused
    );
    const candidates =
      !this.#routePool.hasPotentialRoute() &&
        enabled.some(({ confirmationPending }) => confirmationPending)
        ? enabled.filter(({ confirmationPending }) => confirmationPending)
        : enabled;
    const nextApplicant = candidates
      .map(({ nextEligibleAt }) => nextEligibleAt)
      .sort((left, right) => left - right)[0];
    if (nextApplicant === undefined) return this.#idlePollMs;
    return Math.max(1, Math.min(this.#idlePollMs, nextApplicant - now));
  }

  #routeWait(): number {
    const next = this.#routePool.nextCooldownExpiry();
    if (next === null) return this.#idlePollMs;
    return Math.max(1, Math.min(this.#idlePollMs, next - this.#now()));
  }

  async #acquireAttemptTurn(signal: AbortSignal): Promise<boolean> {
    if (this.#cycleDelayMs === 0) return !signal.aborted;
    let releaseTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const previous = this.#attemptStartTail;
    this.#attemptStartTail = previous.then(() => turn);
    await previous;
    try {
      while (!signal.aborted) {
        const wait = this.#nextAttemptStartAt - this.#now();
        if (wait <= 0) {
          this.#nextAttemptStartAt = this.#now() + this.#cycleDelayMs;
          // The serialized gate protects only reservation of a start timestamp.
          // Release it before runAttempt so already-started browsers may overlap.
          releaseTurn();
          return true;
        }
        await this.#sleep(Math.max(1, Math.min(this.#idlePollMs, wait)));
      }
    } catch (error) {
      releaseTurn();
      throw error;
    }
    releaseTurn();
    return false;
  }

  #now(): number {
    const value = this.#clock();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new Error("INVALID_BATCH_CLOCK");
    }
    return value.getTime();
  }

  async #saveCheckpoint(states: ApplicantState<TApplicant>[]): Promise<void> {
    await this.#checkpoint({
      applicants: states.map(({
        applicant,
        enabled,
        leased,
        nextEligibleAt,
        sequence,
        confirmationPending,
      }) => ({
        id: applicant.id,
        binding: applicant.checkpointBinding ?? applicant.id,
        enabled,
        leased,
        nextEligibleAt,
        sequence,
        confirmationPending,
        ...(applicant.targetIndex === undefined
          ? {}
          : { targetIndex: applicant.targetIndex }),
        ...(applicant.targetEligibleAt === undefined
          ? {}
          : { targetEligibleAt: [...applicant.targetEligibleAt] }),
      })),
      routes: this.#routePool.snapshot(),
    });
  }

  async #completeDisable(
    workerId: number,
    state: ApplicantState<TApplicant>,
    states: ApplicantState<TApplicant>[],
  ): Promise<void> {
    try {
      await this.#disableApplicant(state.applicant);
      state.enabled = false;
      state.leased = false;
      state.confirmationPending = false;
      this.#event({
        type: "APPLICANT_DISABLED",
        workerId,
        applicantId: state.applicant.id,
      });
    } catch {
      state.leased = false;
      state.paused = true;
      state.sequence = this.#sequence++;
      state.nextEligibleAt = this.#now() + this.#cycleDelayMs;
      this.#event({
        type: "APPLICANT_DISABLE_FAILED",
        workerId,
        applicantId: state.applicant.id,
      });
    }
    await this.#saveCheckpoint(states);
  }
}

function routeDisposition(outcome: BatchAttemptOutcome): LiveNetworkRouteDisposition {
  if (
    outcome === "CONFIRMED" ||
    outcome === "SHADOW_BAN" ||
    outcome === "ACTION_REQUIRED" ||
    outcome === "EXISTING_APPOINTMENT"
  ) return "SUCCESS";
  if (outcome === "STOPPED_AT_CHECKPOINT") return "NO_COOLDOWN";
  if (outcome === "PROFILE_IN_USE") return "PROFILE_IN_USE";
  return outcome;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`INVALID_${field.toUpperCase()}`);
  }
  return value;
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`INVALID_${field.toUpperCase()}`);
  }
  return value;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}
