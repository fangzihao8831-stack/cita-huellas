import { describe, expect, it, vi } from "vitest";

import {
  AppointmentLookupStatus,
  ConfirmationSource,
  DuplicateSubmitError,
  ErrorKind,
  ReceiptStatus,
  RunOutcome,
  RunStatus,
  SubmissionResultKind,
  beginSubmit,
  completeWithoutSubmit,
  createBookingRun,
  decideBaseline,
  finishReconciliationUnknown,
  markSubmitResult,
  shouldInvokeSubmit,
} from "../../src/domain/index.js";

describe("the five submit-count rules", () => {
  const createNew = decideBaseline({
    lookupStatus: AppointmentLookupStatus.NOT_FOUND,
    checkedAt: "2026-07-20T10:00:00.000Z",
    confirmation: null,
  });
  const recoverExisting = decideBaseline({
    lookupStatus: AppointmentLookupStatus.CONFIRMED,
    checkedAt: "2026-07-20T10:00:00.000Z",
    confirmation: {
      confirmationId: "existing-1",
      source: ConfirmationSource.BASELINE_LOOKUP,
      confirmedAt: "2026-07-20T09:00:00.000Z",
      appointmentAt: "2026-08-04T09:30:00.000Z",
    },
  });

  it("rule 1: CREATE_NEW invokes submit exactly once", () => {
    const submit = vi.fn();
    let run = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");

    expect(shouldInvokeSubmit(run, createNew)).toBe(true);
    run = beginSubmit(run, "2026-07-20T10:01:00.000Z");
    submit();
    run = markSubmitResult(run, {
      kind: SubmissionResultKind.CONFIRMED,
      at: "2026-07-20T10:01:01.000Z",
      confirmation: {
        confirmationId: "new-1",
        source: ConfirmationSource.SUBMIT_RESPONSE,
        confirmedAt: "2026-07-20T10:01:01.000Z",
        appointmentAt: "2026-08-04T09:30:00.000Z",
      },
    });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(run.submitCount).toBe(1);
    expect(run.status).toBe(RunStatus.SUCCEEDED);
    expect(run.outcome).toBe(RunOutcome.CONFIRMED);
    expect(run.receiptStatus).toBe(ReceiptStatus.PENDING);
  });

  it("rule 2: RECOVER_EXISTING invokes submit zero times", () => {
    const submit = vi.fn();
    const initial = createBookingRun("run-2", "case-1", "2026-07-20T10:00:00.000Z");

    expect(shouldInvokeSubmit(initial, recoverExisting)).toBe(false);
    const run = completeWithoutSubmit(
      initial,
      recoverExisting,
      "2026-07-20T10:01:00.000Z",
    );

    expect(submit).toHaveBeenCalledTimes(0);
    expect(run.submitCount).toBe(0);
    expect(run.outcome).toBe(RunOutcome.CONFIRMED);
    expect(run.receiptStatus).toBe(ReceiptStatus.PENDING);
  });

  it("rule 3: failures before SUBMITTING permit a later run; each run still submits at most once", () => {
    const submit = vi.fn();
    const failedBeforeSubmit = createBookingRun(
      "run-before-submit-failed",
      "case-1",
      "2026-07-20T10:00:00.000Z",
    );
    expect(failedBeforeSubmit.submitCount).toBe(0);

    let retryRun = createBookingRun(
      "run-retry",
      "case-1",
      "2026-07-20T10:01:00.000Z",
    );
    retryRun = beginSubmit(retryRun, "2026-07-20T10:02:00.000Z");
    submit();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(retryRun.submitCount).toBe(1);
    expect(() => beginSubmit(retryRun, "2026-07-20T10:02:01.000Z")).toThrow(
      DuplicateSubmitError,
    );
  });

  it("rule 4: an unknown commit result never invokes submit again", () => {
    const submit = vi.fn();
    let run = createBookingRun("run-4", "case-1", "2026-07-20T10:00:00.000Z");
    run = beginSubmit(run, "2026-07-20T10:01:00.000Z");
    submit();
    run = markSubmitResult(run, {
      kind: SubmissionResultKind.UNKNOWN,
      at: "2026-07-20T10:01:30.000Z",
    });

    expect(run.status).toBe(RunStatus.RECONCILING_COMMIT);
    expect(run.outcome).toBe(RunOutcome.UNKNOWN_COMMIT_RESULT);
    expect(run.errorKind).toBe(ErrorKind.UNKNOWN_COMMIT_RESULT);
    expect(shouldInvokeSubmit(run, createNew)).toBe(false);
    expect(() => beginSubmit(run, "2026-07-20T10:02:00.000Z")).toThrow(
      DuplicateSubmitError,
    );
    run = finishReconciliationUnknown(run, "2026-07-20T10:03:00.000Z");
    expect(run.status).toBe(RunStatus.UNKNOWN_COMMIT_RESULT);
    expect(shouldInvokeSubmit(run, createNew)).toBe(false);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("rule 5: a confirmed appointment with a missing receipt only recovers the receipt", () => {
    const submit = vi.fn();
    const initial = createBookingRun("run-5", "case-1", "2026-07-20T10:00:00.000Z");
    const run = completeWithoutSubmit(
      initial,
      recoverExisting,
      "2026-07-20T10:01:00.000Z",
    );

    expect(run.receiptStatus).toBe(ReceiptStatus.PENDING);
    expect(shouldInvokeSubmit(run, recoverExisting)).toBe(false);
    expect(submit).toHaveBeenCalledTimes(0);
    expect(run.submitCount).toBe(0);
  });
});

describe("SUBMITTING transition rules", () => {
  it("persists SUBMITTING and increments the counter before external I/O", () => {
    const initial = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");
    const armed = beginSubmit(initial, "2026-07-20T10:01:00.000Z");

    expect(armed.status).toBe(RunStatus.SUBMITTING);
    expect(armed.submitCount).toBe(1);
    expect(armed.submitStartedAt).toBe("2026-07-20T10:01:00.000Z");
    expect(armed.submitDispatchedAt).toBe("2026-07-20T10:01:00.000Z");
  });

  it("only accepts submit results from SUBMITTING", () => {
    const initial = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");
    expect(() =>
      markSubmitResult(initial, {
        kind: SubmissionResultKind.UNKNOWN,
        at: "2026-07-20T10:01:30.000Z",
      }),
    ).toThrow("SUBMITTING");
  });

  it("can reconcile UNKNOWN only from an authoritative lookup, without a second submit", () => {
    let run = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");
    run = beginSubmit(run, "2026-07-20T10:01:00.000Z");
    run = markSubmitResult(run, {
      kind: SubmissionResultKind.UNKNOWN,
      at: "2026-07-20T10:01:30.000Z",
    });
    run = markSubmitResult(run, {
      kind: SubmissionResultKind.RECONCILED_CONFIRMED,
      at: "2026-07-20T10:02:30.000Z",
      confirmation: {
        confirmationId: "looked-up-1",
        source: ConfirmationSource.POST_SUBMIT_LOOKUP,
        confirmedAt: "2026-07-20T10:02:30.000Z",
        appointmentAt: null,
      },
    });

    expect(run.status).toBe(RunStatus.SUCCEEDED);
    expect(run.outcome).toBe(RunOutcome.CONFIRMED);
    expect(run.submitCount).toBe(1);
  });
});
