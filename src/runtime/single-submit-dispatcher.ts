import { AppointmentIntent } from "../domain/index.js";
import type {
  CommitConfirmationInput,
  ReviewSummaryObservation,
  SubmitCoordinationStore,
  SubmitPermit,
} from "../orchestration/index.js";
import { reviewSummaryEvidenceHash } from "../orchestration/index.js";
import type { PersistedCheckpoint } from "../workflow/index.js";

export type FinalSubmitDispatchErrorCode =
  | "BINDING_MISMATCH"
  | "DUPLICATE_DISPATCH"
  | "RECOVERY_SUBMIT_FORBIDDEN"
  | "SUBMIT_RESULT_UNKNOWN"
  | "CONFIRMATION_BEFORE_SUBMIT"
  | "PERMIT_NOT_PREPARED";

export class FinalSubmitDispatchError extends Error {
  public constructor(
    readonly code: FinalSubmitDispatchErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "FinalSubmitDispatchError";
  }
}

export interface SubmitClockReading {
  readonly epochMs: number;
  readonly iso: string;
}

export interface FinalSubmitCommand<T> {
  readonly bookingCaseId: string;
  readonly operation: AppointmentIntent;
  readonly perform: () => Promise<T>;
}

export interface ReviewSubmitContext {
  readonly checkpoint: PersistedCheckpoint;
  readonly reviewSummaryHash: string;
  readonly reviewSummary: ReviewSummaryObservation;
}

export interface FinalSubmitDispatcher {
  readonly binding: { readonly caseId: string; readonly runId: string };
  dispatch<T>(command: FinalSubmitCommand<T>): Promise<T>;
  prepareReview?(context: ReviewSubmitContext): Promise<void>;
  commitConfirmation?(input: CommitConfirmationInput): Promise<void>;
  markOutcomeUnknown?(): Promise<void>;
}

export interface ReservedSingleSubmitDispatcherOptions {
  readonly coordination: Pick<
    SubmitCoordinationStore,
    "consumeSubmitPermit" | "markSubmitUncertain" | "commitConfirmation"
  >;
  readonly permit?: SubmitPermit;
  readonly binding?: { readonly caseId: string; readonly runId: string };
  readonly permitFactory?: (context: ReviewSubmitContext) => Promise<SubmitPermit>;
  readonly clock?: () => SubmitClockReading;
}

function systemClock(): SubmitClockReading {
  const epochMs = Date.now();
  return { epochMs, iso: new Date(epochMs).toISOString() };
}

/** Permit-only, one-shot gateway to the external final-submit call. */
export class ReservedSingleSubmitDispatcher implements FinalSubmitDispatcher {
  readonly #coordination: ReservedSingleSubmitDispatcherOptions["coordination"];
  readonly #binding: { readonly caseId: string; readonly runId: string };
  readonly #permitFactory: ((context: ReviewSubmitContext) => Promise<SubmitPermit>) | null;
  readonly #clock: () => SubmitClockReading;
  #permit: SubmitPermit | null;
  #claimed = false;
  #externalCallReturned = false;
  #uncertainMarked = false;

  public constructor(options: ReservedSingleSubmitDispatcherOptions) {
    if (options.permit && options.permit.token.trim() === "") {
      throw new TypeError("submit permit token must not be empty");
    }
    if (!options.permit && (!options.binding || !options.permitFactory)) {
      throw new TypeError(
        "either a coordinator permit or a bound review-time permit factory is required",
      );
    }
    this.#coordination = options.coordination;
    this.#permit = options.permit ? structuredClone(options.permit) : null;
    this.#binding = options.permit
      ? { caseId: options.permit.caseId, runId: options.permit.runId }
      : { ...options.binding! };
    this.#permitFactory = options.permitFactory ?? null;
    this.#clock = options.clock ?? systemClock;
  }

  public get binding(): { readonly caseId: string; readonly runId: string } {
    return { ...this.#binding };
  }

  public async prepareReview(context: ReviewSubmitContext): Promise<void> {
    if (this.#permit !== null) {
      this.assertReviewBinding(this.#permit, context);
      return;
    }
    if (!this.#permitFactory) {
      throw new FinalSubmitDispatchError(
        "PERMIT_NOT_PREPARED",
        "review-time permit factory is not configured",
      );
    }
    const permit = await this.#permitFactory(structuredClone(context));
    if (
      permit.caseId !== this.#binding.caseId ||
      permit.runId !== this.#binding.runId
    ) {
      throw new FinalSubmitDispatchError(
        "BINDING_MISMATCH",
        "issued permit belongs to another case or run",
      );
    }
    this.assertReviewBinding(permit, context);
    this.#permit = structuredClone(permit);
  }

  public async dispatch<T>(command: FinalSubmitCommand<T>): Promise<T> {
    if (command.bookingCaseId !== this.#binding.caseId) {
      throw new FinalSubmitDispatchError(
        "BINDING_MISMATCH",
        "final submit command does not belong to the permitted booking case",
      );
    }
    if (command.operation === AppointmentIntent.RECOVER_EXISTING) {
      throw new FinalSubmitDispatchError(
        "RECOVERY_SUBMIT_FORBIDDEN",
        "RECOVER_EXISTING must never consume a final-submit permit",
      );
    }
    if (this.#claimed) {
      throw new FinalSubmitDispatchError(
        "DUPLICATE_DISPATCH",
        "final submit dispatcher has already been claimed",
      );
    }
    const permit = this.#permit;
    if (!permit) {
      throw new FinalSubmitDispatchError(
        "PERMIT_NOT_PREPARED",
        "final submit requires a permit issued for the observed review page",
      );
    }

    this.#claimed = true;
    const dispatched = this.#clock();
    await this.#coordination.consumeSubmitPermit(permit, {
      dispatchedAt: dispatched.iso,
      now: dispatched.epochMs,
    });
    try {
      const result = await command.perform();
      this.#externalCallReturned = true;
      return result;
    } catch (cause) {
      const uncertain = this.#clock();
      try {
        await this.#coordination.markSubmitUncertain(
          permit,
          uncertain.iso,
          uncertain.epochMs,
        );
      } catch (persistenceCause) {
        throw new FinalSubmitDispatchError(
          "SUBMIT_RESULT_UNKNOWN",
          "external submit failed and reconciliation persistence also failed",
          { cause: new AggregateError([cause, persistenceCause]) },
        );
      }
      throw new FinalSubmitDispatchError(
        "SUBMIT_RESULT_UNKNOWN",
        "external submit result is unknown; reconciliation is required",
        { cause },
      );
    }
  }

  public async commitConfirmation(input: CommitConfirmationInput): Promise<void> {
    if (!this.#claimed || !this.#externalCallReturned) {
      throw new FinalSubmitDispatchError(
        "CONFIRMATION_BEFORE_SUBMIT",
        "confirmation cannot be persisted before the permitted submit call returns",
      );
    }
    const permit = this.#permit;
    if (!permit) {
      throw new FinalSubmitDispatchError(
        "PERMIT_NOT_PREPARED",
        "confirmation has no durable submit permit binding",
      );
    }
    const reading = this.#clock();
    await this.#coordination.commitConfirmation(permit, input, reading.epochMs);
  }

  public async markOutcomeUnknown(): Promise<void> {
    if (!this.#claimed || !this.#externalCallReturned || this.#uncertainMarked) return;
    const permit = this.#permit;
    if (!permit) return;
    const reading = this.#clock();
    await this.#coordination.markSubmitUncertain(
      permit,
      reading.iso,
      reading.epochMs,
    );
    this.#uncertainMarked = true;
  }

  private assertReviewBinding(
    permit: SubmitPermit,
    context: ReviewSubmitContext,
  ): void {
    if (
      reviewSummaryEvidenceHash(context.reviewSummary) !== context.reviewSummaryHash ||
      permit.reviewSummaryHash !== context.reviewSummaryHash ||
      JSON.stringify(permit.checkpoint) !== JSON.stringify(context.checkpoint)
    ) {
      throw new FinalSubmitDispatchError(
        "BINDING_MISMATCH",
        "submit permit does not bind the observed review checkpoint and summary",
      );
    }
  }
}
