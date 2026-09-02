import type { AppointmentIntent, PageState } from "../domain/index.js";
import type {
  CommitConfirmationInput,
  ReviewSummaryObservation,
} from "../orchestration/types.js";
import type { AppointmentSelectionMetadata } from "./run-browser-context.js";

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

export interface FinalSubmitCommand<T> {
  readonly bookingCaseId: string;
  readonly operation: AppointmentIntent;
  readonly perform: () => Promise<T>;
}

export interface ReviewSubmitContext {
  readonly checkpoint: {
    readonly state: PageState;
    readonly handlerId: string;
    readonly marker: string;
    readonly fingerprint: string;
    readonly transition: number;
  };
  readonly reviewSummaryHash: string;
  readonly reviewSummary: ReviewSummaryObservation;
  readonly appointmentSelection?: AppointmentSelectionMetadata;
}

export interface FinalSubmitDispatcher {
  readonly binding: { readonly caseId: string; readonly runId: string };
  dispatch<T>(command: FinalSubmitCommand<T>): Promise<T>;
  prepareReview?(context: ReviewSubmitContext): Promise<void>;
  commitConfirmation?(input: CommitConfirmationInput): Promise<void>;
  markOutcomeUnknown?(): Promise<void>;
}
