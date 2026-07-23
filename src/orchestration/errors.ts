export type SubmitPermitErrorCode =
  | "RECOVERY_SUBMIT_FORBIDDEN"
  | "BASELINE_REQUIRED"
  | "CHECKPOINT_MISMATCH"
  | "REVIEW_SUMMARY_REQUIRED"
  | "PERMIT_ALREADY_ISSUED"
  | "PERMIT_INVALID"
  | "PERMIT_ALREADY_CONSUMED"
  | "RUN_NOT_SUBMITTABLE"
  | "CONFIRMATION_INVALID";

export class SubmitPermitError extends Error {
  public constructor(
    readonly code: SubmitPermitErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SubmitPermitError";
  }
}
