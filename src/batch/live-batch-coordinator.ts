import type {
  LiveNetworkRouteDisposition,
  LiveNetworkRouteLease,
  LiveNetworkRouteReservationOwner,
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
  /** The business outcome is known, but browser/Profile cleanup is unproven. */
  readonly cleanupUncertain?: boolean;
  /** Sanitized secondary cleanup failure reason for batch observability. */
  readonly cleanupFailure?: string;
  /** The browser owner remains retained, so its route must stay in-use. */
  readonly holdRouteLease?: boolean;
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
    /** One worker is quarantined while its browser/Profile cleanup retries. */
    | "WORKER_CLEANUP_RETRY"
    /** The quarantined worker proved cleanup and may receive work again. */
    | "WORKER_CLEANUP_RECOVERED"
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
  readonly cleanupUncertain?: boolean;
  readonly cleanupFailure?: string;
}

export interface WorkerCleanupRetryContext {
  readonly workerId: number;
  /** The route that remains exclusively bound until cleanup is proven. */
  readonly routeLease: LiveNetworkRouteLease;
  /** The already-recorded business result; retry must never replace it. */
  readonly result: BatchAttemptResult;
  readonly signal: AbortSignal;
}

export interface LiveBatchCoordinatorOptions<TApplicant extends BatchApplicant> {
  readonly threads: number;
  readonly cycleDelayMs: number;
  /** Delay before the same applicant may retry after a NO_SLOTS result. */
  readonly noSlotsRetrySeconds?: number;
  readonly routePool: LiveNetworkRoutePool;
  /** Build the process/worker owner committed with every route reservation. */
  readonly routeReservationOwner?: (
    workerId: number,
  ) => LiveNetworkRouteReservationOwner;
  readonly runAttempt: (
    applicant: TApplicant,
    routeLease: LiveNetworkRouteLease,
    signal: AbortSignal,
    context: Readonly<{ readonly workerId: number }>,
  ) => Promise<BatchAttemptResult>;
  readonly disableApplicant: (applicant: TApplicant) => Promise<void>;
  /** Close a resident browser slot before its held route is released. */
  readonly beforeRouteRelease?: (
    workerId: number,
    routeLease: LiveNetworkRouteLease,
  ) => Promise<void>;
  /**
   * Retry physical browser/Profile cleanup for one quarantined worker. The
   * coordinator clears the durable route uncertainty only after this resolves.
   */
  readonly retryWorkerCleanup?: (
    context: WorkerCleanupRetryContext,
  ) => Promise<void>;
  /** First retry delay; exponential backoff is capped internally. */
  readonly cleanupRetryDelayMs?: number;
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
  activeLeases: number;
  nextEligibleAt: number;
  sequence: number;
  confirmationPending: boolean;
  paused: boolean;
}

export class LiveBatchCoordinator<TApplicant extends BatchApplicant> {
  readonly #threads: number;
  readonly #cycleDelayMs: number;
  readonly #noSlotsRetryMs: number;
  readonly #routePool: LiveNetworkRoutePool;
  readonly #routeReservationOwner:
    LiveBatchCoordinatorOptions<TApplicant>["routeReservationOwner"];
  readonly #runAttempt: LiveBatchCoordinatorOptions<TApplicant>["runAttempt"];
  readonly #disableApplicant: LiveBatchCoordinatorOptions<TApplicant>["disableApplicant"];
  readonly #beforeRouteRelease:
    LiveBatchCoordinatorOptions<TApplicant>["beforeRouteRelease"];
  readonly #retryWorkerCleanup:
    LiveBatchCoordinatorOptions<TApplicant>["retryWorkerCleanup"];
  readonly #cleanupRetryDelayMs: number;
  readonly #clock: () => Date;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #event: (event: LiveBatchEvent) => void;
  readonly #idlePollMs: number;
  readonly #checkpoint: (snapshot: LiveBatchCheckpoint) => Promise<void>;
  #eventWarningReported = false;
  #sequence = 0;
  #nextAttemptStartAt = 0;
  #attemptStartTail: Promise<void> = Promise.resolve();

  public constructor(options: LiveBatchCoordinatorOptions<TApplicant>) {
    this.#threads = positiveInteger(options.threads, "threads");
    this.#cycleDelayMs = nonNegativeInteger(options.cycleDelayMs, "cycleDelayMs");
    this.#noSlotsRetryMs = positiveInteger(
      options.noSlotsRetrySeconds ?? 60,
      "noSlotsRetrySeconds",
    ) * 1_000;
    this.#routePool = options.routePool;
    this.#routeReservationOwner = options.routeReservationOwner;
    this.#runAttempt = options.runAttempt;
    this.#disableApplicant = options.disableApplicant;
    this.#beforeRouteRelease = options.beforeRouteRelease;
    this.#retryWorkerCleanup = options.retryWorkerCleanup;
    this.#cleanupRetryDelayMs = positiveInteger(
      options.cleanupRetryDelayMs ?? 1_000,
      "cleanupRetryDelayMs",
    );
    this.#clock = options.clock ?? (() => new Date());
    this.#sleep = options.sleep ?? delay;
    this.#event = (event) => {
      try {
        // Reporting is observational. A synchronous throw or async rejection
        // must never interrupt lease bookkeeping or abort another worker.
        const pending = options.event?.(event) as unknown;
        if (pending !== undefined) {
          void Promise.resolve(pending).catch(() => this.#reportEventFailure());
        }
      } catch {
        this.#reportEventFailure();
      }
    };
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
      activeLeases: 0,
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
    const workerCount = states.length === 0 ? 0 : this.#threads;
    const stop = new AbortController();
    const forwardAbort = () => stop.abort(signal?.reason);
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    let settled: PromiseSettledResult<void>[];
    let firstFatalError: unknown;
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
            if (isFatalBatchAttemptError(error) && firstFatalError === undefined) {
              firstFatalError = error;
            }
            stop.abort(error);
            this.#routePool.stopPersistenceRetries(error);
            throw error;
          })
        ),
      );
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
    }
    if (firstFatalError !== undefined) throw firstFatalError;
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
    let heldRouteLease: LiveNetworkRouteLease | null = null;
    let primaryError: unknown;
    let primaryErrorObserved = false;
    try {
      while (!signal?.aborted) {
      if (!states.some(({ enabled, paused }) => enabled && !paused)) return;
      const state = this.#takeApplicant(states);
      if (!state) {
        await this.#sleep(this.#nextWait(states));
        continue;
      }
      if (state.confirmationPending) {
        if (heldRouteLease !== null) {
          const lease = heldRouteLease;
          await this.#releaseRouteAfterSlotClose(workerId, lease, signal);
          heldRouteLease = null;
        }
        await this.#completeDisable(workerId, state, states);
        continue;
      }
      const routeLease: LiveNetworkRouteLease | null = heldRouteLease ??
        await this.#routePool.acquire(
          this.#routeReservationOwner?.(workerId) ?? { workerId },
        );
      if (!routeLease) {
        this.#releaseApplicantLease(state);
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

      // A worker that still owns a healthy route is also holding its resident
      // browser slot. Rotating a due applicant through that slot must not pay
      // the global new-browser start delay again; that gate only serializes
      // starts that need a fresh route/browser slot.
      let attemptTurnAcquired: boolean;
      try {
        attemptTurnAcquired = heldRouteLease !== null
          ? !signal.aborted
          : await this.#acquireAttemptTurn(signal);
      } catch (error) {
        if (heldRouteLease === null) {
          await this.#releaseFreshRouteAfterStartFailure(workerId, routeLease, error);
        }
        throw error;
      }
      if (!attemptTurnAcquired) {
        if (heldRouteLease === null) {
          await this.#releaseRouteAfterSlotClose(workerId, routeLease, signal);
        }
        this.#releaseApplicantLease(state);
        return;
      }

      try {
        this.#event({
          type: "ATTEMPT_STARTED",
          workerId,
          applicantId: state.applicant.id,
          routeId: routeLease.route.id,
        });
      } catch (error) {
        if (heldRouteLease === null) {
          await this.#releaseFreshRouteAfterStartFailure(workerId, routeLease, error);
        }
        throw error;
      }
      let result: BatchAttemptResult;
      let cleanupFailure: BatchAttemptCleanupFailure | null = null;
      try {
        result = await this.#runAttempt(
          state.applicant,
          routeLease,
          signal,
          Object.freeze({ workerId }),
        );
      } catch (error) {
        if (error instanceof BatchAttemptCleanupFailure &&
            isBatchAttemptResult(error.result)) {
          result = error.result;
          cleanupFailure = error;
        } else if (isFatalBatchAttemptError(error)) {
          // AdsPower capacity is a local resource limit, not proxy evidence;
          // leave the route immediately available only after its resident
          // browser (if any) has closed, and do not increment its failure
          // count while the batch aborts.
          heldRouteLease ??= routeLease;
          this.#releaseApplicantLease(state);
          // A checkpoint failure must never replace the fatal reason that
          // caused the batch to stop.
          await this.#saveCheckpoint(states).catch(() => undefined);
          throw error;
        } else {
          result = { outcome: "OTHER_FAILURE" };
        }
      }
       const routeCleanupUncertain = cleanupFailure === null
         ? result.cleanupUncertain === true
         : cleanupFailure.routeCleanupUncertain;
       // A healthy NO_SLOTS result intentionally keeps the resident browser
       // and its route. Once cleanup is unproven, that same route must first
       // receive its business disposition and become non-rentable; the worker
       // itself is then quarantined until physical cleanup succeeds.
       if (holdsRouteForHealthyRetry(result) && !routeCleanupUncertain) {
         heldRouteLease = routeLease;
       } else {
         await this.#routePool.release(
           routeLease,
           routeDispositionAfterCleanup(result.outcome, routeCleanupUncertain),
           {
             cleanupUncertain: routeCleanupUncertain,
           },
         );
         heldRouteLease = null;
       }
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
         ...(routeCleanupUncertain
             ? { cleanupUncertain: true }
             : {}),
        ...(result.cleanupFailure === undefined
          ? {}
         : { cleanupFailure: result.cleanupFailure }),
       });
       const recoverWorkerCleanup = async (): Promise<void> => {
         if (!routeCleanupUncertain || signal.aborted) return;
         await this.#recoverWorkerCleanup({
           workerId,
           routeLease,
           result,
           signal,
         });
       };

      // Another resident worker may finish the same applicant after a terminal
      // result has already been checkpointed. It owns only its own lease: it
      // must neither reorder the applicant nor run the terminal persistence a
      // second time.
       if (!state.enabled || state.confirmationPending) {
         this.#releaseApplicantLease(state);
         await this.#saveCheckpoint(states);
         await recoverWorkerCleanup();
         if (result.outcome === "NO_SLOTS" && !signal.aborted) {
           await this.#waitForWorkerCooldown(this.#noSlotsRetryMs, signal);
        }
        continue;
      }

      if (signal.aborted) {
        if (result.haltApplicant) {
          this.#releaseApplicantLease(state);
          state.paused = true;
        } else if (result.outcome === "CONFIRMED") {
          confirmed.add(state.applicant.id);
          if (result.continueAfterConfirmation === true) {
            state.confirmationPending = false;
            this.#scheduleNextAttempt(state, result);
          } else {
            state.confirmationPending = true;
            this.#releaseApplicantLease(state);
          }
        } else if (result.outcome === "EXISTING_APPOINTMENT") {
          if (result.continueAfterConfirmation === true) {
            this.#scheduleNextAttempt(state, result);
          } else {
            this.#releaseApplicantLease(state);
            state.paused = true;
          }
        } else if (result.outcome === "STOPPED_AT_CHECKPOINT") {
          this.#releaseApplicantLease(state);
        } else {
          this.#scheduleNextAttempt(state, result);
        }
        await this.#saveCheckpoint(states);
        return;
      }

       if (result.haltApplicant) {
         this.#releaseApplicantLease(state);
         state.paused = true;
         await this.#saveCheckpoint(states);
         await recoverWorkerCleanup();
         continue;
      }

      if (result.outcome === "CONFIRMED") {
        confirmed.add(state.applicant.id);
         if (result.continueAfterConfirmation === true) {
           state.confirmationPending = false;
           this.#scheduleNextAttempt(state, result);
           await this.#saveCheckpoint(states);
           await recoverWorkerCleanup();
           continue;
         }
         state.confirmationPending = true;
         await this.#saveCheckpoint(states);
         await this.#completeDisable(workerId, state, states);
         await recoverWorkerCleanup();
         continue;
      }

      if (result.outcome === "EXISTING_APPOINTMENT") {
         if (result.continueAfterConfirmation === true) {
           confirmed.add(state.applicant.id);
           state.confirmationPending = false;
           this.#scheduleNextAttempt(state, result);
           await this.#saveCheckpoint(states);
           await recoverWorkerCleanup();
           continue;
        }
         if (result.continueAfterConfirmation !== false) {
          // An existing-appointment signal without authoritative date facts
          // is not a terminal confirmation. Pause for recovery; never disable.
          this.#releaseApplicantLease(state);
           state.paused = true;
           await this.#saveCheckpoint(states);
           await recoverWorkerCleanup();
           continue;
        }
        confirmed.add(state.applicant.id);
         state.confirmationPending = true;
         await this.#saveCheckpoint(states);
         await this.#completeDisable(workerId, state, states);
         await recoverWorkerCleanup();
         continue;
      }

       this.#scheduleNextAttempt(state, result);
       await this.#saveCheckpoint(states);
       await recoverWorkerCleanup();
       if (result.outcome === "NO_SLOTS" && !signal.aborted) {
        await this.#waitForWorkerCooldown(this.#noSlotsRetryMs, signal);
      }
      }
    } catch (error) {
      primaryError = error;
      primaryErrorObserved = true;
      // Do this before final route cleanup, which can itself be queued behind
      // a peer's journal retry. Waiting for the outer worker catch deadlocks.
      this.#routePool.stopPersistenceRetries(error);
      throw error;
    } finally {
      if (heldRouteLease !== null) {
        const lease = heldRouteLease;
        try {
          await this.#releaseRouteAfterSlotClose(
            workerId,
            lease,
            signal,
            !isFatalBatchAttemptError(primaryError),
          );
        } catch (cleanupError) {
          // A held route must remain IN_USE when its browser owner cannot be
          // proven closed. If the attempt already failed, keep that failure as
          // the thrown value and expose cleanup as a secondary cause instead
          // of masking the first error.
          if (primaryErrorObserved) {
            attachCleanupCause(primaryError, cleanupError);
          } else {
            throw cleanupError;
          }
        }
        heldRouteLease = null;
      }
    }
  }

  #reportEventFailure(): void {
    if (this.#eventWarningReported) return;
    this.#eventWarningReported = true;
    try {
      process.stderr.write('{"phase":"BATCH_RUN","event":"EVENT_LOGGING_FAILED","continuing":true}\n');
    } catch {
      // Even the fallback output may be unavailable; the worker must continue.
    }
  }

  async #releaseRouteAfterSlotClose(
    workerId: number,
    routeLease: LiveNetworkRouteLease,
    signal: AbortSignal,
    retryCleanup = true,
  ): Promise<void> {
    try {
      await this.#beforeRouteRelease?.(workerId, routeLease);
    } catch (cleanupError) {
      // This route is still IN_USE, so record the uncertainty before retrying.
      // A state-journal failure remains a genuine fatal state failure; a
      // browser/API close failure is strictly local to this worker.
      await this.#routePool.markCleanupUncertain(routeLease.route.fingerprint());
      if (!retryCleanup) throw cleanupError;
      if (signal.aborted) return;
      await this.#recoverWorkerCleanup({
        workerId,
        routeLease,
        result: { outcome: "OTHER_FAILURE", cleanupUncertain: true },
        signal,
      });
      if (signal.aborted) return;
    }
    await this.#routePool.release(routeLease, "NO_COOLDOWN");
  }

  async #recoverWorkerCleanup(
    context: WorkerCleanupRetryContext,
  ): Promise<void> {
    const retry = this.#retryWorkerCleanup ?? (this.#beforeRouteRelease === undefined
      ? undefined
      : async (value: WorkerCleanupRetryContext) =>
        this.#beforeRouteRelease!(value.workerId, value.routeLease));
    if (retry === undefined) {
      // There is no safe generic way to prove remote browser closure. This is
      // an invalid coordinator configuration rather than a worker business
      // result, and must stay fail-closed.
      throw new FatalBatchAttemptError("WORKER_CLEANUP_RECOVERY_UNAVAILABLE");
    }
    let delayMs = this.#cleanupRetryDelayMs;
    while (!context.signal.aborted) {
      try {
        await retry(context);
      } catch (error) {
        if (isFatalBatchAttemptError(error) || this.#routePool.persistenceFailed ||
            isRouteStateIntegrityError(error)) throw error;
        this.#event({
          type: "WORKER_CLEANUP_RETRY",
          workerId: context.workerId,
          routeId: context.routeLease.route.id,
          outcome: context.result.outcome,
          cleanupUncertain: true,
          cleanupFailure: cleanupFailureCode(error),
        });
        await this.#waitForWorkerCooldown(delayMs, context.signal);
        delayMs = Math.min(delayMs * 2, 30_000);
        continue;
      }
      // The pool retries transient journal writes itself. Integrity errors
      // here must surface, rather than looping forever on a failed journal.
      await this.#routePool.clearCleanupUncertain(
        context.routeLease.route.fingerprint(),
      );
      this.#event({
        type: "WORKER_CLEANUP_RECOVERED",
        workerId: context.workerId,
        routeId: context.routeLease.route.id,
        outcome: context.result.outcome,
      });
      return;
    }
  }

  /**
   * A fresh lease has no resident browser yet. If start-gate or the initial
   * ATTEMPT_STARTED notification fails, always retire its reservation before
   * propagating the original error. Cleanup is secondary to that primary
   * failure, but a failed cleanup is still attached for diagnosis.
   */
  async #releaseFreshRouteAfterStartFailure(
    workerId: number,
    routeLease: LiveNetworkRouteLease,
    primary: unknown,
  ): Promise<void> {
    let cleanupFailure: unknown;
    try {
      await this.#beforeRouteRelease?.(workerId, routeLease);
    } catch (error) {
      cleanupFailure = error;
    }
    try {
      await this.#routePool.release(routeLease, "NO_COOLDOWN", {
        cleanupUncertain: cleanupFailure !== undefined,
      });
    } catch (error) {
      cleanupFailure ??= error;
    }
    if (cleanupFailure !== undefined) attachCleanupCause(primary, cleanupFailure);
  }

  #scheduleNextAttempt(
    state: ApplicantState<TApplicant>,
    result: BatchAttemptResult,
  ): void {
    this.#releaseApplicantLease(state);
    if (result.outcome !== "NO_SLOTS") {
      state.nextEligibleAt = result.nextEligibleAt ?? this.#now() + this.#cycleDelayMs;
    }
  }

  #takeApplicant(
    states: ApplicantState<TApplicant>[],
  ): ApplicantState<TApplicant> | null {
    const now = this.#now();
    const enabled = states.filter(({ enabled, paused }) =>
      enabled && !paused
    );
    const candidates = enabled.filter(({ confirmationPending, activeLeases }) =>
      !confirmationPending || activeLeases === 0
    );
    const next = candidates
      .filter(({ enabled, paused, nextEligibleAt }) =>
        enabled && !paused && nextEligibleAt <= now
      )
      .sort((left, right) =>
        left.sequence - right.sequence
      )[0];
    if (!next) return null;
    next.activeLeases += 1;
    next.sequence = this.#sequence++;
    return next;
  }

  #nextWait(states: ApplicantState<TApplicant>[]): number {
    const now = this.#now();
    const enabled = states.filter(({ enabled, paused }) =>
      enabled && !paused
    );
    const candidates = enabled.filter(({ confirmationPending, activeLeases }) =>
      !confirmationPending || activeLeases === 0
    );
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

  async #waitForWorkerCooldown(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    let resolveAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });
    const onAbort = () => resolveAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([this.#sleep(milliseconds), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  #releaseApplicantLease(state: ApplicantState<TApplicant>): void {
    state.activeLeases = Math.max(0, state.activeLeases - 1);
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
        activeLeases,
        nextEligibleAt,
        sequence,
        confirmationPending,
      }) => ({
        id: applicant.id,
        binding: applicant.checkpointBinding ?? applicant.id,
        enabled,
        leased: activeLeases > 0,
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
      this.#releaseApplicantLease(state);
      state.confirmationPending = false;
      this.#event({
        type: "APPLICANT_DISABLED",
        workerId,
        applicantId: state.applicant.id,
      });
    } catch {
      this.#releaseApplicantLease(state);
      state.paused = true;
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
    outcome === "ACTION_REQUIRED" ||
    outcome === "EXISTING_APPOINTMENT"
  ) return "SUCCESS";
  if (outcome === "SHADOW_BAN") return "SHADOW_BAN";
  if (outcome === "STOPPED_AT_CHECKPOINT") return "NO_COOLDOWN";
  if (outcome === "PROFILE_IN_USE") return "PROFILE_IN_USE";
  return outcome;
}

/**
 * NO_SLOTS normally keeps a healthy resident browser and its lease. If that
 * browser cannot be proven closed, the route must be released after recovery
 * without pretending that the proxy itself was rejected or cooling it down.
 */
function routeDispositionAfterCleanup(
  outcome: BatchAttemptOutcome,
  cleanupUncertain: boolean,
): LiveNetworkRouteDisposition {
  return cleanupUncertain && outcome === "NO_SLOTS"
    ? "NO_COOLDOWN"
    : routeDisposition(outcome);
}

function cleanupFailureCode(error: unknown): string {
  if (!(error instanceof Error)) return "WORKER_CLEANUP_FAILED";
  return /^[A-Z0-9_]+$/.test(error.message)
    ? error.message
    : "WORKER_CLEANUP_FAILED";
}

function isBatchAttemptResult(value: unknown): value is BatchAttemptResult {
  return typeof value === "object" && value !== null &&
    typeof (value as { readonly outcome?: unknown }).outcome === "string";
}

/**
 * Carries a known attempt result past terminal browser cleanup. The business
 * disposition must still be applied, while the coordinator keeps the route
 * marked cleanup-uncertain so it cannot be rented to another owner.
 */
export class BatchAttemptCleanupFailure extends Error {
  public readonly result: unknown;
  public readonly cleanupCause: unknown;
  /** Whether the failed cleanup can leave a browser/Profile route owner live. */
  public readonly routeCleanupUncertain: boolean;

  public constructor(
    result: unknown,
    cleanupCause: unknown,
    options: { readonly routeCleanupUncertain?: boolean } = {},
  ) {
    super("BATCH_ATTEMPT_CLEANUP_UNCERTAIN", { cause: cleanupCause });
    this.name = "BatchAttemptCleanupFailure";
    this.result = result;
    this.cleanupCause = cleanupCause;
    this.routeCleanupUncertain = options.routeCleanupUncertain ?? true;
  }
}

function holdsRouteForHealthyRetry(result: BatchAttemptResult): boolean {
  return result.outcome === "NO_SLOTS" || result.holdRouteLease === true;
}

function isFatalBatchAttemptError(error: unknown): boolean {
  if (error instanceof FatalBatchAttemptError) return true;
  if (!(error instanceof Error)) return false;
  const candidate = error as Error & { readonly code?: unknown; readonly fatal?: unknown };
  return candidate.message === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED" ||
    candidate.code === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED" ||
    candidate.fatal === true && candidate.code === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED";
}

function isRouteStateIntegrityError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    if (/^(?:LIVE_NETWORK_ROUTE_|STALE_NETWORK_ROUTE_LEASE$|UNKNOWN_NETWORK_ROUTE$|INVALID_CLEANUP_UNCERTAIN_ROUTE$)/.test(current.message)) return true;
    pending.push(current.cause, (current as Error & { cleanupCause?: unknown }).cleanupCause);
  }
  return false;
}

function attachCleanupCause(primary: unknown, cleanup: unknown): void {
  if (!(primary instanceof Error)) return;
  const target = primary as Error & { readonly cleanupCause?: unknown };
  if (target.cleanupCause !== undefined) return;
  try {
    Object.defineProperty(primary, "cleanupCause", {
      value: cleanup,
      configurable: true,
    });
  } catch {
    // A sealed error still remains the primary failure; route release stays
    // blocked because the cleanup exception was not swallowed elsewhere.
  }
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
