import type { ConfirmationSource } from "../domain/index.js";
import type { ReconciliationDecision } from "../booking/commit-reconciler.js";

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
