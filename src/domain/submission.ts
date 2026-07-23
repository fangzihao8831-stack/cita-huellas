import type { BaselineDecision } from "./baseline.js";
import type { AppointmentConfirmation } from "./entities.js";
import { normalizeConfirmation } from "./entities.js";
import {
  BaselineAction,
  ErrorKind,
  ReceiptStatus,
  RunOutcome,
  RunStatus,
  SubmissionResultKind,
} from "./enums.js";
import { requireIsoTimestamp, requireNonEmptyString } from "./validation.js";

export interface BookingRun {
  id: string;
  bookingCaseId: string;
  status: RunStatus;
  outcome: RunOutcome | null;
  errorKind: ErrorKind | null;
  submitCount: 0 | 1;
  submitStartedAt: string | null;
  submitDispatchedAt: string | null;
  confirmation: AppointmentConfirmation | null;
  receiptStatus: ReceiptStatus;
  startedAt: string;
  updatedAt: string;
  revision: number;
}

export class DuplicateSubmitError extends Error {
  public constructor(message = "final submit has already been dispatched for this run") {
    super(message);
    this.name = "DuplicateSubmitError";
  }
}

export type SubmissionResult =
  | {
      kind: SubmissionResultKind.CONFIRMED;
      at: string;
      confirmation: AppointmentConfirmation;
    }
  | {
      kind: SubmissionResultKind.UNKNOWN;
      at: string;
    }
  | {
      kind: SubmissionResultKind.RECONCILED_CONFIRMED;
      at: string;
      confirmation: AppointmentConfirmation;
    };

export function createBookingRun(
  id: string,
  bookingCaseId: string,
  now: string,
): BookingRun {
  const startedAt = requireIsoTimestamp(now, "now");
  return {
    id: requireNonEmptyString(id, "run id"),
    bookingCaseId: requireNonEmptyString(bookingCaseId, "bookingCaseId"),
    status: RunStatus.RUNNING,
    outcome: null,
    errorKind: null,
    submitCount: 0,
    submitStartedAt: null,
    submitDispatchedAt: null,
    confirmation: null,
    receiptStatus: ReceiptStatus.NOT_REQUESTED,
    startedAt,
    updatedAt: startedAt,
    revision: 0,
  };
}

export function shouldInvokeSubmit(
  run: BookingRun,
  baseline: BaselineDecision,
): boolean {
  return (
    baseline.action === BaselineAction.CREATE_NEW &&
    run.status === RunStatus.RUNNING &&
    run.submitCount === 0 &&
    run.submitDispatchedAt === null &&
    run.confirmation === null
  );
}

export function beginSubmit(run: BookingRun, at: string): BookingRun {
  if (
    run.submitCount !== 0 ||
    run.submitDispatchedAt !== null ||
    run.status !== RunStatus.RUNNING
  ) {
    throw new DuplicateSubmitError();
  }
  const submitDispatchedAt = requireIsoTimestamp(at, "submitDispatchedAt");
  return {
    ...structuredClone(run),
    status: RunStatus.SUBMITTING,
    submitCount: 1,
    submitStartedAt: submitDispatchedAt,
    submitDispatchedAt,
    updatedAt: submitDispatchedAt,
  };
}

export function completeWithoutSubmit(
  run: BookingRun,
  baseline: BaselineDecision,
  at: string,
): BookingRun {
  if (
    baseline.action !== BaselineAction.RECOVER_EXISTING ||
    run.submitCount !== 0 ||
    run.submitDispatchedAt !== null
  ) {
    throw new Error("only RECOVER_EXISTING can complete without submit");
  }
  const updatedAt = requireIsoTimestamp(at, "at");
  return {
    ...structuredClone(run),
    status: RunStatus.SUCCEEDED,
    outcome: RunOutcome.CONFIRMED,
    errorKind: null,
    confirmation: structuredClone(baseline.confirmation),
    receiptStatus: ReceiptStatus.PENDING,
    updatedAt,
  };
}

export function markSubmitResult(
  run: BookingRun,
  result: SubmissionResult,
): BookingRun {
  const at = requireIsoTimestamp(result.at, "result at");

  if (result.kind === SubmissionResultKind.UNKNOWN) {
    if (run.status !== RunStatus.SUBMITTING) {
      throw new Error("UNKNOWN submit result requires SUBMITTING status");
    }
    return {
      ...structuredClone(run),
      status: RunStatus.RECONCILING_COMMIT,
      outcome: RunOutcome.UNKNOWN_COMMIT_RESULT,
      errorKind: ErrorKind.UNKNOWN_COMMIT_RESULT,
      updatedAt: at,
    };
  }

  const expectedStatus =
    result.kind === SubmissionResultKind.CONFIRMED
      ? RunStatus.SUBMITTING
      : [RunStatus.RECONCILING_COMMIT, RunStatus.UNKNOWN_COMMIT_RESULT];
  const statusMatches = Array.isArray(expectedStatus)
    ? expectedStatus.includes(run.status)
    : run.status === expectedStatus;
  if (!statusMatches) {
    throw new Error(`${result.kind} result is invalid unless the run is SUBMITTING/reconciling`);
  }

  return {
    ...structuredClone(run),
    status: RunStatus.SUCCEEDED,
    outcome: RunOutcome.CONFIRMED,
    errorKind: null,
    confirmation: normalizeConfirmation(result.confirmation),
    receiptStatus: ReceiptStatus.PENDING,
    updatedAt: at,
  };
}

export function finishReconciliationUnknown(run: BookingRun, at: string): BookingRun {
  if (run.status !== RunStatus.RECONCILING_COMMIT) {
    throw new Error("only RECONCILING_COMMIT can become UNKNOWN_COMMIT_RESULT");
  }
  const updatedAt = requireIsoTimestamp(at, "at");
  return {
    ...structuredClone(run),
    status: RunStatus.UNKNOWN_COMMIT_RESULT,
    outcome: RunOutcome.UNKNOWN_COMMIT_RESULT,
    errorKind: ErrorKind.UNKNOWN_COMMIT_RESULT,
    updatedAt,
  };
}
