import type {
  AppointmentConfirmation,
  AppointmentIntent,
  ConfirmationSource,
} from "../domain/index.js";
import type { AppointmentCandidate } from "../booking/baseline-guard.js";
import type { FencingToken } from "../lease/index.js";
import type { PersistedCheckpoint } from "../workflow/sqlite-checkpoint-store.js";
import type { ReconciliationDecision } from "../booking/commit-reconciler.js";
import type { BaselineSnapshot } from "../booking/baseline-guard.js";

type SubmitAttemptStatus =
  | "BASELINE_RECORDED"
  | "PERMIT_ISSUED"
  | "SUBMITTING"
  | "RECONCILING_COMMIT"
  | "UNKNOWN_COMMIT_RESULT"
  | "CONFIRMED";

export interface SubmitPermit {
  readonly permitId: string;
  readonly token: string;
  readonly caseId: string;
  readonly runId: string;
  readonly workerId: string;
  readonly leaseVersion: number;
  readonly attemptId: string;
  readonly baselineHash: string;
  readonly reviewSummaryHash: string;
  readonly checkpoint: PersistedCheckpoint;
  readonly issuedAt: string;
}

export interface AuthoritativeEmptyBaselineInput {
  readonly fence: FencingToken;
  readonly attemptId: string;
  readonly operation: AppointmentIntent;
  readonly baseline: BaselineSnapshot;
  readonly now: number;
}

export interface AuthoritativeEmptyBaselineRecord {
  readonly baselineHash: string;
  readonly checkedAt: string;
}

export interface IssueSubmitPermitInput {
  readonly fence: FencingToken;
  readonly attemptId: string;
  readonly baselineHash: string;
  readonly reviewSummaryHash: string;
  readonly reviewSummary: ReviewSummaryObservation;
  readonly checkpoint: PersistedCheckpoint;
  readonly issuedAt: string;
  readonly now: number;
}

export interface ReviewSummaryObservation {
  readonly applicantHash: string;
  readonly procedure: string;
  readonly office: string;
  readonly date: string;
  readonly time: string;
}

export interface VerifiedReviewSummary {
  readonly summary: ReviewSummaryObservation;
  readonly hash: string;
}

export interface ConsumeSubmitPermitInput {
  readonly dispatchedAt: string;
  readonly now: number;
}

export interface DurableConfirmation {
  readonly locator: string;
  readonly procedure: string;
  readonly office: string;
  readonly date: string;
  readonly time: string;
  readonly source: ConfirmationSource;
  readonly confirmedAt: string;
}

export interface ConfirmedCommitProof {
  readonly baselineHash: string;
  readonly decision: Extract<ReconciliationDecision, { readonly kind: "CONFIRMED" }>;
}

export interface CommitConfirmationInput {
  readonly confirmation: DurableConfirmation;
  readonly proof: ConfirmedCommitProof;
}

export interface PersistedBookingAttempt {
  readonly attemptId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly workerId: string;
  readonly leaseVersion: number;
  readonly operation: AppointmentIntent;
  readonly status: SubmitAttemptStatus;
  readonly baselineHash: string;
  readonly reviewSummaryHash: string | null;
  readonly checkpoint: PersistedCheckpoint | null;
  readonly confirmation: DurableConfirmation | null;
}

export type TakeoverDecision =
  | { readonly action: "RECONCILE"; readonly attemptId: string }
  | { readonly action: "RESUME"; readonly attemptId: null };

export interface PrepareTakeoverInput {
  readonly fence: FencingToken;
  readonly previousRunId: string;
  readonly at: string;
  readonly now: number;
}

export interface CommitReconciledConfirmationInput {
  readonly fence: FencingToken;
  readonly previousRunId: string;
  readonly attemptId: string;
  readonly result: CommitConfirmationInput;
  readonly now: number;
}

type RecoverExistingFailureReason =
  | "RECOVERY_LOCATOR_MISSING"
  | "LOCATOR_NOT_FOUND"
  | "LOCATOR_NOT_UNIQUE"
  | "APPLICANT_MISMATCH"
  | "PREFERENCES_MISMATCH";

export interface CommitRecoveredExistingInput {
  readonly fence: FencingToken;
  /** Complete authoritative observation; the durable store re-evaluates it. */
  readonly candidates: readonly AppointmentCandidate[];
  readonly checkedAt: string;
  readonly now: number;
}

export type CommitRecoveredExistingResult =
  | {
      readonly kind: "CONFIRMED";
      readonly confirmation: AppointmentConfirmation;
    }
  | {
      readonly kind: "ACTION_REQUIRED";
      readonly reason: RecoverExistingFailureReason;
    };

export interface SubmitCoordinationStore {
  commitRecoveredExisting(
    input: CommitRecoveredExistingInput,
  ): Promise<CommitRecoveredExistingResult>;
  recordAuthoritativeEmptyBaseline(
    input: AuthoritativeEmptyBaselineInput,
  ): Promise<AuthoritativeEmptyBaselineRecord>;
  issueSubmitPermit(input: IssueSubmitPermitInput): Promise<SubmitPermit>;
  consumeSubmitPermit(
    permit: SubmitPermit,
    input: ConsumeSubmitPermitInput,
  ): Promise<void>;
  markSubmitUncertain(
    permit: SubmitPermit,
    at: string,
    now: number,
  ): Promise<void>;
  commitConfirmation(
    permit: SubmitPermit,
    input: CommitConfirmationInput,
    now: number,
  ): Promise<void>;
  prepareTakeover(input: PrepareTakeoverInput): Promise<TakeoverDecision>;
  commitReconciledConfirmation(
    input: CommitReconciledConfirmationInput,
  ): Promise<void>;
}
