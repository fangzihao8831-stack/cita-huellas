import { describe, expect, it, vi } from "vitest";

import { AppointmentIntent, ConfirmationSource, PageState } from "../../src/domain/index.js";
import type {
  DurableConfirmation,
  SubmitCoordinationStore,
  SubmitPermit,
} from "../../src/orchestration/index.js";
import { ReservedSingleSubmitDispatcher } from "../../src/runtime/index.js";
import { reviewSummaryEvidenceHash } from "../../src/orchestration/index.js";
import { appointmentApplicantHash } from "../../src/booking/index.js";

const permit: SubmitPermit = {
  permitId: "permit-1",
  token: "secret-token-not-persisted",
  caseId: "case-1",
  runId: "run-1",
  workerId: "worker-1",
  leaseVersion: 7,
  attemptId: "attempt-1",
  baselineHash: `sha256:${"a".repeat(64)}`,
  reviewSummaryHash: `sha256:${"b".repeat(64)}`,
  checkpoint: {
    state: PageState.REVIEW,
    handlerId: "toma-de-huellas:review",
    marker: "review-verified",
    fingerprint: `sha256:${"c".repeat(64)}`,
    transition: 9,
  },
  issuedAt: "2026-07-20T10:00:00.000Z",
};

function store(
  overrides: Partial<SubmitCoordinationStore> = {},
): SubmitCoordinationStore {
  return {
    commitRecoveredExisting: vi.fn(async () => ({
      kind: "ACTION_REQUIRED" as const,
      reason: "LOCATOR_NOT_FOUND" as const,
    })),
    recordAuthoritativeEmptyBaseline: vi.fn(async () => ({
      baselineHash: permit.baselineHash,
      checkedAt: "2026-07-20T09:59:00.000Z",
    })),
    issueSubmitPermit: vi.fn(async () => permit),
    consumeSubmitPermit: vi.fn(async () => undefined),
    markSubmitUncertain: vi.fn(async () => undefined),
    commitConfirmation: vi.fn(async () => undefined),
    prepareTakeover: vi.fn(async () => ({ action: "RESUME" as const, attemptId: null })),
    commitReconciledConfirmation: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("ReservedSingleSubmitDispatcher", () => {
  it("prepares a deferred permit only when it binds the observed review", async () => {
    const coordination = store();
    const reviewSummary = {
      applicantHash: appointmentApplicantHash({
        documentType: "NIE",
        documentNumber: "SYNTHETIC",
      }),
      procedure: "TOMA DE HUELLAS",
      office: "TEST OFFICE",
      date: "2026-08-01",
      time: "09:30",
    };
    const reviewSummaryHash = reviewSummaryEvidenceHash(reviewSummary);
    const issued = {
      ...permit,
      reviewSummaryHash,
    };
    const factory = vi.fn(async () => issued);
    const dispatcher = new ReservedSingleSubmitDispatcher({
      coordination,
      binding: { caseId: permit.caseId, runId: permit.runId },
      permitFactory: factory,
      clock: () => ({ epochMs: 1_234, iso: "2026-07-20T10:00:01.000Z" }),
    });
    await expect(
      dispatcher.dispatch({
        bookingCaseId: permit.caseId,
        operation: AppointmentIntent.CREATE_NEW,
        perform: async () => undefined,
      }),
    ).rejects.toHaveProperty("code", "PERMIT_NOT_PREPARED");
    await dispatcher.prepareReview({
      checkpoint: permit.checkpoint,
      reviewSummaryHash,
      reviewSummary,
    });
    await expect(
      dispatcher.dispatch({
        bookingCaseId: permit.caseId,
        operation: AppointmentIntent.CREATE_NEW,
        perform: async () => "ok",
      }),
    ).resolves.toBe("ok");
    expect(factory).toHaveBeenCalledOnce();
  });

  it("consumes a coordinator-issued permit before external submit I/O", async () => {
    const order: string[] = [];
    const coordination = store({
      consumeSubmitPermit: vi.fn(async () => {
        order.push("consume-permit");
      }),
    });
    const dispatcher = new ReservedSingleSubmitDispatcher({
      coordination,
      permit,
      clock: () => ({ epochMs: 1_234, iso: "2026-07-20T10:00:01.000Z" }),
    });

    await expect(
      dispatcher.dispatch({
        bookingCaseId: "case-1",
        operation: AppointmentIntent.CREATE_NEW,
        perform: async () => {
          order.push("external-submit");
          return "ok";
        },
      }),
    ).resolves.toBe("ok");

    expect(order).toEqual(["consume-permit", "external-submit"]);
    expect(coordination.consumeSubmitPermit).toHaveBeenCalledWith(permit, {
      dispatchedAt: "2026-07-20T10:00:01.000Z",
      now: 1_234,
    });
  });

  it("permits only one dispatch even when callers race", async () => {
    const coordination = store();
    const perform = vi.fn(async () => "ok");
    const dispatcher = new ReservedSingleSubmitDispatcher({
      coordination,
      permit,
      clock: () => ({ epochMs: 1_234, iso: "2026-07-20T10:00:01.000Z" }),
    });
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        dispatcher.dispatch({
          bookingCaseId: "case-1",
          operation: AppointmentIntent.CREATE_NEW,
          perform,
        }),
      ),
    );
    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(coordination.consumeSubmitPermit).toHaveBeenCalledTimes(1);
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it("persists an external submit exception as reconciliation-required", async () => {
    const coordination = store();
    const dispatcher = new ReservedSingleSubmitDispatcher({
      coordination,
      permit,
      clock: vi
        .fn()
        .mockReturnValueOnce({ epochMs: 1_234, iso: "2026-07-20T10:00:01.000Z" })
        .mockReturnValueOnce({ epochMs: 1_235, iso: "2026-07-20T10:00:02.000Z" }),
    });

    await expect(
      dispatcher.dispatch({
        bookingCaseId: "case-1",
        operation: AppointmentIntent.CREATE_NEW,
        perform: async () => {
          throw new Error("navigation interrupted after click");
        },
      }),
    ).rejects.toHaveProperty("code", "SUBMIT_RESULT_UNKNOWN");
    expect(coordination.markSubmitUncertain).toHaveBeenCalledWith(
      permit,
      "2026-07-20T10:00:02.000Z",
      1_235,
    );
  });

  it("marks a returned click with failed post-submit validation uncertain once", async () => {
    const coordination = store();
    const dispatcher = new ReservedSingleSubmitDispatcher({
      coordination,
      permit,
      clock: () => ({ epochMs: 1_235, iso: "2026-07-20T10:00:02.000Z" }),
    });
    await dispatcher.dispatch({
      bookingCaseId: permit.caseId,
      operation: AppointmentIntent.CREATE_NEW,
      perform: async () => undefined,
    });
    await dispatcher.markOutcomeUnknown();
    await dispatcher.markOutcomeUnknown();
    expect(coordination.markSubmitUncertain).toHaveBeenCalledTimes(1);
  });

  it("never consumes a permit or submits RECOVER_EXISTING", async () => {
    const coordination = store();
    const dispatcher = new ReservedSingleSubmitDispatcher({
      coordination,
      permit,
      clock: () => ({ epochMs: 1_234, iso: "2026-07-20T10:00:01.000Z" }),
    });
    await expect(
      dispatcher.dispatch({
        bookingCaseId: "case-1",
        operation: AppointmentIntent.RECOVER_EXISTING,
        perform: async () => "unexpected",
      }),
    ).rejects.toHaveProperty("code", "RECOVERY_SUBMIT_FORBIDDEN");
    expect(coordination.consumeSubmitPermit).not.toHaveBeenCalled();
  });

  it("persists a verified complete confirmation through the same permit binding", async () => {
    const coordination = store();
    const dispatcher = new ReservedSingleSubmitDispatcher({
      coordination,
      permit,
      clock: () => ({ epochMs: 1_236, iso: "2026-07-20T10:00:03.000Z" }),
    });
    const confirmation: DurableConfirmation = {
      locator: "TEST-LOCATOR",
      procedure: "TOMA DE HUELLAS",
      office: "TEST OFFICE",
      date: "2026-08-01",
      time: "09:30",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T10:00:03.000Z",
    };
    await dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform: async () => undefined,
    });
    const proof = {
      baselineHash: permit.baselineHash,
      decision: {
        kind: "CONFIRMED" as const,
        locator: confirmation.locator,
        candidate: {
          locator: confirmation.locator,
          documentType: "NIE",
          documentNumber: "SYNTHETIC-DOCUMENT",
          procedure: confirmation.procedure,
          office: confirmation.office,
          date: confirmation.date,
          time: confirmation.time,
        },
        finalSubmitCount: 0 as const,
      },
    };
    await dispatcher.commitConfirmation({ confirmation, proof });
    expect(coordination.commitConfirmation).toHaveBeenCalledWith(
      permit,
      { confirmation, proof },
      1_236,
    );
  });
});
