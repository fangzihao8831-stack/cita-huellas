import { randomUUID } from "node:crypto";
import type { Page } from "playwright";

import type {
  AdapterRunLimits,
  AdapterRunResult,
} from "../adapters/index.js";
import {
  BaselineGuard,
  sanitizeBaseline,
  type AppointmentCandidate,
  type BaselineSnapshot,
} from "../booking/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ErrorKind,
  ReceiptStatus,
  RunOutcome,
  createBookingRun,
  type BookingCase,
  type BookingRun,
} from "../domain/index.js";
import type {
  FencingToken,
  Lease,
} from "../lease/index.js";
import type { InteractionProvider } from "../interaction/index.js";
import type {
  SubmitCoordinationStore,
  TakeoverDecision,
} from "../orchestration/index.js";
import type {
  ReceiptRecoveryInput,
  ReceiptRecoveryTask,
} from "../receipt/index.js";
import {
  FinalSubmitDispatchError,
  ReservedSingleSubmitDispatcher,
  type FinalSubmitCommand,
  type FinalSubmitDispatcher,
  type ReviewSubmitContext,
} from "../runtime/index.js";
import type { ScheduledRun } from "../scheduler/index.js";
import type {
  LiveEnvironment,
  LivePreparation,
} from "../security/live-input-gate.js";

export type ProductionRunReason =
  | "DUPLICATE_EXISTS"
  | "BASELINE_NOT_EMPTY"
  | "RECOVERY_LOCATOR_MISSING"
  | "LOCATOR_NOT_FOUND"
  | "LOCATOR_NOT_UNIQUE"
  | "APPLICANT_MISMATCH"
  | "PREFERENCES_MISMATCH"
  | "NO_SLOTS"
  | "RECONCILIATION_INCONCLUSIVE"
  | "RECONCILIATION_SLOT_LOST"
  | "ADAPTER_ACTION_REQUIRED"
  | "SITE_ACTION_REQUIRED"
  | "VERIFICATION_IMAGE_NOT_FOUND"
  | "VERIFICATION_MODEL_NOT_STARTED"
  | "VERIFICATION_MODEL_REJECTED"
  | "VERIFICATION_RELOAD_FAILED"
  | "VERIFICATION_ADVANCE_FAILED"
  | "VERIFICATION_INPUT_NOT_FOUND"
  | "VERIFICATION_FILL_FAILED"
  | "VERIFICATION_CLEARED_AFTER_FILL"
  | "ADAPTER_FAILED"
  | "CLEANUP_FAILED"
  | "INTERNAL_ERROR"
  | "RECEIPT_RETRY_REQUIRED"
  | null;

export interface ProductionRunCleanup {
  readonly contextClosed: boolean;
  readonly leaseReleased: boolean;
}

export class ProductionSiteActionRequiredError extends Error {
  public constructor(
    readonly browserStarted?: boolean,
    readonly contextClosed?: boolean,
    readonly errorKind: ErrorKind = ErrorKind.PAGE_CHANGED,
  ) {
    super("site flow requires operator action");
    this.name = "ProductionSiteActionRequiredError";
  }
}

function isVerificationReason(
  reason: string | null | undefined,
): reason is Extract<ProductionRunReason, `VERIFICATION_${string}`> {
  return reason === "VERIFICATION_IMAGE_NOT_FOUND" ||
    reason === "VERIFICATION_MODEL_NOT_STARTED" ||
    reason === "VERIFICATION_MODEL_REJECTED" ||
    reason === "VERIFICATION_RELOAD_FAILED" ||
    reason === "VERIFICATION_ADVANCE_FAILED" ||
    reason === "VERIFICATION_INPUT_NOT_FOUND" ||
    reason === "VERIFICATION_FILL_FAILED" ||
    reason === "VERIFICATION_CLEARED_AFTER_FILL";
}

/** A reversible terminal discovered before the adapter can be created. */
export class ProductionNoSlotsError extends Error {
  public constructor(
    readonly browserStarted = false,
    readonly contextClosed = false,
  ) {
    super("no appointment slots are currently available");
    this.name = "ProductionNoSlotsError";
  }
}

/**
 * Deliberately contains no case, applicant, locator, receipt or error text.
 * Opaque run identifiers are generated for orchestration and are safe to log.
 */
export interface ProductionRunResult {
  readonly outcome: RunOutcome;
  readonly reason: ProductionRunReason;
  readonly runId: string | null;
  readonly nextRunId: string | null;
  readonly browserStarted: boolean;
  readonly submitted: boolean;
  readonly finalSubmitCount: 0 | 1;
  readonly cleanup: ProductionRunCleanup;
}

export interface ProductionRunSession {
  readonly binding: {
    readonly caseId: string;
    readonly runId: string;
  };
  page(): Promise<Page>;
  close(): Promise<void>;
}

export interface AuthoritativeLookupResult {
  readonly checkedAt: string;
  readonly candidates: readonly AppointmentCandidate[];
}

export interface ProductionAdapter {
  run(limits: AdapterRunLimits): Promise<AdapterRunResult>;
}

export type ProductionSubmitCoordination = Pick<
  SubmitCoordinationStore,
  | "recordAuthoritativeEmptyBaseline"
  | "issueSubmitPermit"
  | "consumeSubmitPermit"
  | "markSubmitUncertain"
  | "commitConfirmation"
  | "prepareTakeover"
  | "commitRecoveredExisting"
>;

export type PendingCommitReconciliation =
  | {
      readonly kind: "CONFIRMED";
      readonly receipt: ReceiptRecoveryInput;
    }
  | { readonly kind: "UNKNOWN" }
  | { readonly kind: "SLOT_LOST" };

export interface ProductionNoSlotsScheduler {
  /**
   * Atomically persists the fenced BookingCase retry state (`nextRunAt`
   * included) and its queue record, returning the distinct queued run.
   */
  scheduleNoSlots(input: {
    readonly caseId: string;
    readonly target: string;
    readonly consecutiveNoSlots: number;
    readonly currentRunId: string;
    readonly workerId: string;
    readonly fence: FencingToken;
  }): Promise<ScheduledRun>;
}

export interface ProductionRunCoordinatorDependencies {
  readonly liveInputGate: {
    prepare(environment: LiveEnvironment, now: Date): Promise<LivePreparation>;
  };
  readonly interactionProvider: InteractionProvider;
  /**
   * The coordinator always supplies an independent workerId and requires the
   * acquired lease to preserve that exact worker binding.
   */
  readonly leases: {
    acquire(input: {
      readonly bookingCaseId: string;
      readonly runId: string;
      readonly workerId: string;
      readonly now: number;
      readonly ttlMs: number;
    }): Promise<Lease>;
    release(token: FencingToken, now: number): Promise<void>;
  };
  readonly initializeRun: (input: {
    readonly bookingCase: BookingCase;
    readonly run: BookingRun;
    readonly fence: FencingToken;
    readonly workerId: string;
    readonly now: number;
  }) => Promise<void>;
  /** Must call createFreshRunContext (or enforce the same empty-state checks). */
  readonly createFreshContext: (binding: {
    readonly caseId: string;
    readonly runId: string;
  }) => Promise<ProductionRunSession>;
  readonly authoritativeLookup: (input: {
    readonly bookingCase: BookingCase;
    readonly session: ProductionRunSession;
    readonly fence: FencingToken;
    readonly runId: string;
  }) => Promise<AuthoritativeLookupResult>;
  readonly baselineGuard: Pick<BaselineGuard, "evaluate">;
  readonly coordination: ProductionSubmitCoordination;
  readonly createAdapter: (input: {
    readonly session: ProductionRunSession;
    readonly bookingCase: BookingCase;
    readonly finalSubmitDispatcher: FinalSubmitDispatcher;
    readonly fence: FencingToken;
    readonly attemptId: string;
    readonly baseline: BaselineSnapshot;
    /** Durable reference for the exact empty baseline that issued the permit. */
    readonly baselineHash: string;
    readonly interactionProvider: InteractionProvider;
  }) => ProductionAdapter;
  /** Performs authoritative reconciliation and persists its durable decision. */
  readonly reconcilePendingCommit: (input: {
    readonly bookingCase: BookingCase;
    readonly session: ProductionRunSession;
    readonly fence: FencingToken;
    readonly currentRunId: string;
    readonly previousRunId: string;
    readonly attemptId: string;
    readonly now: number;
  }) => Promise<PendingCommitReconciliation>;
  readonly receiptInputFor: (input: {
    readonly bookingCaseId: string;
    readonly fence: FencingToken;
    readonly runId: string;
    /** The current run-owned page may already be on the receipt surface. */
    readonly session: ProductionRunSession;
  }) => Promise<ReceiptRecoveryInput>;
  /** Must be configured with fenced receipt-status persistence for this run. */
  readonly receiptRecoveryTask: Pick<ReceiptRecoveryTask, "run">;
  /**
   * This provider must atomically persist BookingCase.nextRunAt/status and the
   * queue record. A plain non-transactional ScheduleStore is not sufficient.
   */
  readonly retryScheduler: ProductionNoSlotsScheduler;
  readonly runIdFactory: () => string;
  readonly workerIdFactory?: () => string;
  readonly attemptIdFactory: () => string;
  readonly clock: () => Date;
  readonly leaseTtlMs: number;
  readonly adapterLimits: AdapterRunLimits;
  readonly transitionSiteActionRequired?: (input: {
    readonly fence: FencingToken;
    readonly at: string;
    readonly now: number;
    readonly errorKind: ErrorKind;
  }) => Promise<void>;
  readonly retainSiteActionSession?: (
    session: ProductionRunSession,
  ) => Promise<void>;
}

interface ResultDraft {
  readonly outcome: RunOutcome;
  readonly reason: ProductionRunReason;
  readonly nextRunId: string | null;
}

function safeId(factory: () => string, field: string): string {
  const value = factory().trim();
  if (value.length === 0) throw new TypeError(`${field} factory returned an empty value`);
  return value;
}

function readClock(clock: () => Date): { readonly epochMs: number; readonly iso: string } {
  const value = clock();
  const epochMs = value.getTime();
  if (!Number.isFinite(epochMs)) throw new TypeError("clock returned an invalid Date");
  return { epochMs, iso: value.toISOString() };
}

function gateResult(outcome: RunOutcome): ProductionRunResult {
  return {
    outcome,
    reason: null,
    runId: null,
    nextRunId: null,
    browserStarted: false,
    submitted: false,
    finalSubmitCount: 0,
    cleanup: { contextClosed: false, leaseReleased: false },
  };
}

class MeasuredSubmitDispatcher implements FinalSubmitDispatcher {
  public constructor(
    private readonly delegate: ReservedSingleSubmitDispatcher,
    private readonly onExternalSubmit: () => void,
  ) {}

  public get binding(): { readonly caseId: string; readonly runId: string } {
    return this.delegate.binding;
  }

  public prepareReview(context: ReviewSubmitContext): Promise<void> {
    return this.delegate.prepareReview(context);
  }

  public dispatch<T>(command: FinalSubmitCommand<T>): Promise<T> {
    return this.delegate.dispatch({
      ...command,
      perform: async () => {
        this.onExternalSubmit();
        return command.perform();
      },
    });
  }

  public commitConfirmation(
    input: Parameters<ReservedSingleSubmitDispatcher["commitConfirmation"]>[0],
  ): Promise<void> {
    return this.delegate.commitConfirmation(input);
  }

  public markOutcomeUnknown(): Promise<void> {
    return this.delegate.markOutcomeUnknown();
  }
}

/**
 * Top-level live orchestration. All production-specific page extractors,
 * navigation and durable stores remain injected; ordering and irreversible
 * submit invariants are enforced here.
 */
export class ProductionRunCoordinator {
  public constructor(
    private readonly dependencies: ProductionRunCoordinatorDependencies,
  ) {}

  public async run(environment: LiveEnvironment): Promise<ProductionRunResult> {
    let preparation: LivePreparation;
    try {
      const gateClock = readClock(this.dependencies.clock);
      preparation = await this.dependencies.liveInputGate.prepare(
        environment,
        new Date(gateClock.epochMs),
      );
    } catch {
      return {
        outcome: RunOutcome.FAILED,
        reason: "INTERNAL_ERROR",
        runId: null,
        nextRunId: null,
        browserStarted: false,
        submitted: false,
        finalSubmitCount: 0,
        cleanup: { contextClosed: false, leaseReleased: false },
      };
    }
    if (preparation.outcome !== null) return gateResult(preparation.outcome);
    if (this.dependencies.interactionProvider?.kind !== "PRODUCTION") {
      return gateResult(RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING);
    }

    const bookingCase = structuredClone(preparation.bookingCase);
    if (
      bookingCase.status === BookingCaseStatus.CONFIRMED &&
      bookingCase.confirmation !== null
    ) {
      try {
        const receipt = await this.dependencies.receiptRecoveryTask.run({
          caseId: bookingCase.caseId,
          locator: bookingCase.confirmation.confirmationId,
          receiptStatus: bookingCase.receipt.status,
        });
        return {
          outcome: RunOutcome.CONFIRMED,
          reason:
            receipt.status === ReceiptStatus.RETRY_REQUIRED
              ? "RECEIPT_RETRY_REQUIRED"
              : null,
          runId: null,
          nextRunId: null,
          browserStarted: false,
          submitted: false,
          finalSubmitCount: 0,
          cleanup: { contextClosed: false, leaseReleased: false },
        };
      } catch {
        return {
          outcome: RunOutcome.FAILED,
          reason: "INTERNAL_ERROR",
          runId: null,
          nextRunId: null,
          browserStarted: false,
          submitted: false,
          finalSubmitCount: 0,
          cleanup: { contextClosed: false, leaseReleased: false },
        };
      }
    }
    const runId = safeId(this.dependencies.runIdFactory, "runId");
    const workerId = safeId(
      this.dependencies.workerIdFactory ?? randomUUID,
      "workerId",
    );
    let fence: FencingToken | null = null;
    let session: ProductionRunSession | null = null;
    let browserStarted = false;
    let contextClosed = false;
    let leaseReleased = false;
    let cleanupFailed = false;
    let finalSubmitCount: 0 | 1 = 0;
    let draft: ResultDraft = {
      outcome: RunOutcome.FAILED,
      reason: "INTERNAL_ERROR",
      nextRunId: null,
    };

    try {
      const acquiredAt = readClock(this.dependencies.clock);
      const lease = await this.dependencies.leases.acquire({
        bookingCaseId: bookingCase.caseId,
        runId,
        workerId,
        now: acquiredAt.epochMs,
        ttlMs: this.dependencies.leaseTtlMs,
      });
      fence = {
        bookingCaseId: lease.bookingCaseId,
        runId: lease.runId,
        workerId: lease.workerId,
        leaseVersion: lease.leaseVersion,
      };
      if (
        fence.bookingCaseId !== bookingCase.caseId ||
        fence.runId !== runId ||
        fence.workerId !== workerId
      ) {
        throw new Error("lease binding mismatch");
      }
      const initializedAt = readClock(this.dependencies.clock);
      await this.dependencies.initializeRun({
        bookingCase: structuredClone(bookingCase),
        run: createBookingRun(runId, bookingCase.caseId, initializedAt.iso),
        fence,
        workerId,
        now: initializedAt.epochMs,
      });

      session = await this.dependencies.createFreshContext({
        caseId: bookingCase.caseId,
        runId,
      });
      browserStarted = true;
      if (
        session.binding.caseId !== bookingCase.caseId ||
        session.binding.runId !== runId
      ) {
        throw new Error("browser context binding mismatch");
      }

      if (bookingCase.submission.count === 1) {
        draft = await this.reconcileTakeover(
          bookingCase,
          session,
          fence,
          runId,
        );
      } else {
        draft = await this.runFreshAttempt(
          bookingCase,
          session,
          fence,
          runId,
          workerId,
          () => {
            finalSubmitCount = 1;
          },
        );
      }
    } catch (error) {
      if (error instanceof ProductionNoSlotsError && fence !== null) {
        browserStarted = error.browserStarted;
        contextClosed = error.contextClosed;
        if (error.browserStarted && !error.contextClosed) cleanupFailed = true;
        try {
          const scheduled = await this.dependencies.retryScheduler.scheduleNoSlots({
            caseId: bookingCase.caseId,
            target: bookingCase.provincePreference,
            consecutiveNoSlots: 0,
            currentRunId: runId,
            workerId,
            fence,
          });
          this.assertDistinctScheduledRun(scheduled, runId, bookingCase.caseId);
          draft = {
            outcome: RunOutcome.RETRY_SCHEDULED,
            reason: "NO_SLOTS",
            nextRunId: scheduled.runId,
          };
        } catch {
          draft = {
            outcome: RunOutcome.FAILED,
            reason: "INTERNAL_ERROR",
            nextRunId: null,
          };
        }
      } else if (error instanceof ProductionSiteActionRequiredError && fence !== null) {
        if (error.browserStarted !== undefined) {
          browserStarted = error.browserStarted;
        }
        if (error.contextClosed !== undefined) {
          contextClosed = error.contextClosed;
        }
        try {
          const at = readClock(this.dependencies.clock);
          await this.dependencies.transitionSiteActionRequired?.({
            fence,
            at: at.iso,
            now: at.epochMs,
            errorKind: error.errorKind,
          });
          draft = {
            outcome: RunOutcome.ACTION_REQUIRED,
            reason: "SITE_ACTION_REQUIRED",
            nextRunId: null,
          };
        } catch {
          draft = {
            outcome: RunOutcome.FAILED,
            reason: "INTERNAL_ERROR",
            nextRunId: null,
          };
        }
      } else {
        draft = {
          outcome: RunOutcome.FAILED,
          reason: "INTERNAL_ERROR",
          nextRunId: null,
        };
      }
    } finally {
      if (session !== null) {
        let retained = false;
        if (
          draft.outcome === RunOutcome.ACTION_REQUIRED &&
          (
            draft.reason === "SITE_ACTION_REQUIRED" ||
            draft.reason === "ADAPTER_ACTION_REQUIRED" ||
            isVerificationReason(draft.reason)
          ) &&
          this.dependencies.retainSiteActionSession
        ) {
          try {
            await this.dependencies.retainSiteActionSession(session);
            retained = true;
            contextClosed = false;
          } catch {
            cleanupFailed = true;
          }
        }
        if (!retained) {
          try {
            await session.close();
            contextClosed = true;
          } catch {
            cleanupFailed = true;
          }
        }
      }
      if (fence !== null) {
        try {
          await this.dependencies.leases.release(
            fence,
            readClock(this.dependencies.clock).epochMs,
          );
          leaseReleased = true;
        } catch {
          cleanupFailed = true;
        }
      }
    }

    if (cleanupFailed) {
      draft = {
        outcome: RunOutcome.FAILED,
        reason: "CLEANUP_FAILED",
        nextRunId: null,
      };
    }
    return {
      ...draft,
      runId,
      browserStarted,
      submitted: Boolean(finalSubmitCount),
      finalSubmitCount,
      cleanup: { contextClosed, leaseReleased },
    };
  }

  private async runFreshAttempt(
    bookingCase: BookingCase,
    session: ProductionRunSession,
    fence: FencingToken,
    runId: string,
    workerId: string,
    onExternalSubmit: () => void,
  ): Promise<ResultDraft> {
    const lookup = await this.dependencies.authoritativeLookup({
      bookingCase: structuredClone(bookingCase),
      session,
      fence,
      runId,
    });
    if (bookingCase.appointmentIntent === AppointmentIntent.RECOVER_EXISTING) {
      const persistedAt = readClock(this.dependencies.clock);
      const recovery =
        await this.dependencies.coordination.commitRecoveredExisting({
          fence,
          candidates: structuredClone(lookup.candidates),
          checkedAt: lookup.checkedAt,
          now: persistedAt.epochMs,
        });
      if (recovery.kind === "ACTION_REQUIRED") {
        return {
          outcome: RunOutcome.ACTION_REQUIRED,
          reason: recovery.reason,
          nextRunId: null,
        };
      }
      // `commitRecoveredExisting` returns the exact confirmation that it just
      // committed in its fenced transaction. Do not ask a browser-specific
      // receipt provider to rediscover that durable fact.
      const receipt = await this.dependencies.receiptRecoveryTask.run({
        caseId: bookingCase.caseId,
        locator: recovery.confirmation.confirmationId,
        receiptStatus: ReceiptStatus.PENDING,
      });
      return {
        outcome: RunOutcome.CONFIRMED,
        reason:
          receipt.status === ReceiptStatus.RETRY_REQUIRED
            ? "RECEIPT_RETRY_REQUIRED"
            : null,
        nextRunId: null,
      };
    }
    const decision = this.dependencies.baselineGuard.evaluate(
      bookingCase,
      lookup.candidates,
    );
    if (decision.kind === "ACTION_REQUIRED") {
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        reason: decision.reason,
        nextRunId: null,
      };
    }
    if (lookup.candidates.length !== 0) {
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        reason: "BASELINE_NOT_EMPTY",
        nextRunId: null,
      };
    }

    if (bookingCase.appointmentIntent !== AppointmentIntent.CREATE_NEW) {
      throw new Error("only CREATE_NEW may enter the submit path");
    }
    const baseline = sanitizeBaseline([], lookup.checkedAt);
    const attemptId = safeId(this.dependencies.attemptIdFactory, "attemptId");
    const baselineClock = readClock(this.dependencies.clock);
    const baselineRecord =
      await this.dependencies.coordination.recordAuthoritativeEmptyBaseline({
        fence,
        attemptId,
        operation: AppointmentIntent.CREATE_NEW,
        baseline,
        now: baselineClock.epochMs,
      });
    const rawDispatcher = new ReservedSingleSubmitDispatcher({
      coordination: this.dependencies.coordination,
      binding: { caseId: bookingCase.caseId, runId },
      permitFactory: (review) => {
        const issued = readClock(this.dependencies.clock);
        return this.dependencies.coordination.issueSubmitPermit({
          fence,
          attemptId,
          baselineHash: baselineRecord.baselineHash,
          reviewSummaryHash: review.reviewSummaryHash,
          reviewSummary: review.reviewSummary,
          checkpoint: review.checkpoint,
          issuedAt: issued.iso,
          now: issued.epochMs,
        });
      },
      clock: () => readClock(this.dependencies.clock),
    });
    const dispatcher = new MeasuredSubmitDispatcher(
      rawDispatcher,
      onExternalSubmit,
    );
    const adapter = this.dependencies.createAdapter({
      session,
      bookingCase: structuredClone(bookingCase),
      finalSubmitDispatcher: dispatcher,
      fence,
      attemptId,
      baseline,
      baselineHash: baselineRecord.baselineHash,
      interactionProvider: this.dependencies.interactionProvider,
    });
    let result: AdapterRunResult;
    try {
      result = await adapter.run(this.dependencies.adapterLimits);
    } catch (error) {
      if (
        error instanceof FinalSubmitDispatchError &&
        error.code === "SUBMIT_RESULT_UNKNOWN"
      ) {
        return this.reconcileKnownAttempt(
          bookingCase,
          session,
          fence,
          runId,
          runId,
          attemptId,
        );
      }
      throw error;
    }
    if (result.outcome === RunOutcome.RETRY_SCHEDULED) {
      const scheduled = await this.dependencies.retryScheduler.scheduleNoSlots({
        caseId: bookingCase.caseId,
        target: bookingCase.provincePreference,
        consecutiveNoSlots: 0,
        currentRunId: runId,
        workerId,
        fence,
      });
      this.assertDistinctScheduledRun(scheduled, runId, bookingCase.caseId);
      return {
        outcome: RunOutcome.RETRY_SCHEDULED,
        reason: "NO_SLOTS",
        nextRunId: scheduled.runId,
      };
    }
    if (result.outcome === RunOutcome.CONFIRMED) {
      const receiptInput = await this.dependencies.receiptInputFor({
        bookingCaseId: bookingCase.caseId,
        fence,
        runId,
        session,
      });
      const receipt = await this.dependencies.receiptRecoveryTask.run(receiptInput);
      return {
        outcome: RunOutcome.CONFIRMED,
        reason:
          receipt.status === ReceiptStatus.RETRY_REQUIRED
            ? "RECEIPT_RETRY_REQUIRED"
            : null,
        nextRunId: null,
      };
    }
    if (result.outcome === RunOutcome.UNKNOWN_COMMIT_RESULT) {
      return this.reconcileKnownAttempt(
        bookingCase,
        session,
        fence,
        runId,
        runId,
        attemptId,
      );
    }
    if (result.outcome === RunOutcome.ACTION_REQUIRED) {
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        reason: isVerificationReason(result.reason)
          ? result.reason
          : "ADAPTER_ACTION_REQUIRED",
        nextRunId: null,
      };
    }
    return {
      outcome: result.outcome,
      reason: result.outcome === RunOutcome.FAILED ? "ADAPTER_FAILED" : null,
      nextRunId: null,
    };
  }

  private async reconcileTakeover(
    bookingCase: BookingCase,
    session: ProductionRunSession,
    fence: FencingToken,
    runId: string,
  ): Promise<ResultDraft> {
    const previousRunId = bookingCase.submission.dispatchedByRunId;
    if (previousRunId === null) {
      return {
        outcome: RunOutcome.UNKNOWN_COMMIT_RESULT,
        reason: "RECONCILIATION_INCONCLUSIVE",
        nextRunId: null,
      };
    }
    const reading = readClock(this.dependencies.clock);
    const takeover: TakeoverDecision =
      await this.dependencies.coordination.prepareTakeover({
        fence,
        previousRunId,
        at: reading.iso,
        now: reading.epochMs,
      });
    if (takeover.action !== "RECONCILE") {
      return {
        outcome: RunOutcome.UNKNOWN_COMMIT_RESULT,
        reason: "RECONCILIATION_INCONCLUSIVE",
        nextRunId: null,
      };
    }
    return this.reconcileKnownAttempt(
      bookingCase,
      session,
      fence,
      runId,
      previousRunId,
      takeover.attemptId,
    );
  }

  private async reconcileKnownAttempt(
    bookingCase: BookingCase,
    session: ProductionRunSession,
    fence: FencingToken,
    currentRunId: string,
    previousRunId: string,
    attemptId: string,
  ): Promise<ResultDraft> {
    const reconciliation = await this.dependencies.reconcilePendingCommit({
      bookingCase: structuredClone(bookingCase),
      session,
      fence,
      currentRunId,
      previousRunId,
      attemptId,
      now: readClock(this.dependencies.clock).epochMs,
    });
    if (reconciliation.kind === "CONFIRMED") {
      const receiptInput = await this.dependencies.receiptInputFor({
        bookingCaseId: bookingCase.caseId,
        fence,
        runId: currentRunId,
        session,
      });
      const receipt = await this.dependencies.receiptRecoveryTask.run(receiptInput);
      return {
        outcome: RunOutcome.CONFIRMED,
        reason:
          receipt.status === ReceiptStatus.RETRY_REQUIRED
            ? "RECEIPT_RETRY_REQUIRED"
            : null,
        nextRunId: null,
      };
    }
    if (reconciliation.kind === "SLOT_LOST") {
      return {
        outcome: RunOutcome.SLOT_LOST,
        reason: "RECONCILIATION_SLOT_LOST",
        nextRunId: null,
      };
    }
    return {
      outcome: RunOutcome.UNKNOWN_COMMIT_RESULT,
      reason: "RECONCILIATION_INCONCLUSIVE",
      nextRunId: null,
    };
  }

  private assertDistinctScheduledRun(
    scheduled: ScheduledRun,
    currentRunId: string,
    caseId: string,
  ): void {
    if (
      scheduled.runId.trim().length === 0 ||
      scheduled.runId === currentRunId ||
      scheduled.caseId !== caseId ||
      scheduled.reason !== "NO_SLOTS"
    ) {
      throw new Error("invalid NO_SLOTS schedule result");
    }
  }
}
