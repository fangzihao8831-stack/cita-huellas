import {
  BookingCaseStatus,
  ErrorKind,
  RunOutcome,
  RunStatus,
} from "../domain/index.js";

export type SubmissionPhase = "BEFORE_SUBMIT" | "AFTER_SUBMIT_DISPATCH";

export interface ErrorTransition {
  readonly runStatus: RunStatus;
  readonly runOutcome: RunOutcome;
  readonly bookingCaseStatus: BookingCaseStatus;
  readonly mayChangeProxyNextRun: boolean;
}

export function errorTransition(
  kind: ErrorKind,
  phase: SubmissionPhase,
): ErrorTransition {
  if (phase === "AFTER_SUBMIT_DISPATCH") {
    return {
      runStatus: RunStatus.RECONCILING_COMMIT,
      runOutcome: RunOutcome.UNKNOWN_COMMIT_RESULT,
      bookingCaseStatus: BookingCaseStatus.RECONCILIATION_REQUIRED,
      mayChangeProxyNextRun: false,
    };
  }
  if (kind === ErrorKind.BLOCKED) {
    return {
      runStatus: RunStatus.TERMINATED,
      runOutcome: RunOutcome.BLOCKED,
      bookingCaseStatus: BookingCaseStatus.PAUSED_BLOCKED,
      mayChangeProxyNextRun: false,
    };
  }
  if (kind === ErrorKind.VALIDATION_ERROR) {
    return {
      runStatus: RunStatus.TERMINATED,
      runOutcome: RunOutcome.VALIDATION_ERROR,
      bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
      mayChangeProxyNextRun: false,
    };
  }
  return {
    runStatus: RunStatus.RETRY_SCHEDULED,
    runOutcome: RunOutcome.RETRY_SCHEDULED,
    bookingCaseStatus: BookingCaseStatus.WAITING_RETRY,
    mayChangeProxyNextRun: kind === ErrorKind.PROXY_TRANSPORT_ERROR,
  };
}
