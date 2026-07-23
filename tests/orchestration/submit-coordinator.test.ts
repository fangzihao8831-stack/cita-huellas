import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  PageState,
  RunStatus,
  createAuthorizationRecord,
  createBookingCase,
  createBookingRun,
} from "../../src/domain/index.js";
import { SqliteLeaseRepository } from "../../src/lease/index.js";
import {
  SubmitCoordinator,
  SubmitPermitError,
  reviewSummaryEvidenceHash,
  type DurableConfirmation,
} from "../../src/orchestration/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../../src/storage/index.js";
import {
  applicantReference,
  intentFingerprint,
} from "../../src/security/index.js";
import { SqliteCheckpointStore } from "../../src/workflow/index.js";
import {
  CommitReconciler,
  appointmentApplicantHash,
  sanitizeBaseline,
  type AppointmentCandidate,
} from "../../src/booking/index.js";

const baselineCheckedAt = "2026-07-20T10:01:00.000Z";
const baseEpoch = Date.parse("2026-07-20T10:00:00.000Z");
const baselineHash = `sha256:${createHash("sha256")
  .update(JSON.stringify({ checkedAt: baselineCheckedAt, appointments: [] }))
  .digest("hex")}`;
const reviewSummary = {
  applicantHash: appointmentApplicantHash({
    documentType: "NIE",
    documentNumber: "SYNTHETIC-DOCUMENT",
  }),
  procedure: "TOMA DE HUELLAS",
  office: "TEST OFFICE",
  date: "2026-08-01",
  time: "09:30",
};
const reviewHash = reviewSummaryEvidenceHash(reviewSummary);
const checkpoint = {
  state: PageState.REVIEW,
  handlerId: "toma-de-huellas:review",
  marker: "review-verified",
  fingerprint: `sha256:${"c".repeat(64)}`,
  transition: 9,
};

function makeCase(caseId: string, intent = AppointmentIntent.CREATE_NEW) {
  const bookingCase = createBookingCase({
    caseId,
    documentType: "NIE",
    documentNumber: "SYNTHETIC-DOCUMENT",
    fullName: "SYNTHETIC PERSON",
    nationality: "TEST",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "TOMA DE HUELLAS",
    acceptableOffices: ["TEST OFFICE"],
    acceptableDates: ["2026-08-01"],
    acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
    appointmentIntent: intent,
    existingAppointmentLocator:
      intent === AppointmentIntent.RECOVER_EXISTING ? "EXISTING" : null,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  });
  bookingCase.authorizationRecord = createAuthorizationRecord({
      schemaVersion: "1",
      authorizationId: `auth-${caseId}`,
      bookingCaseId: caseId,
      applicantRef: applicantReference(bookingCase),
      operation: intent,
      intentFingerprint: intentFingerprint(bookingCase),
      allowWebsiteNavigation: true,
      allowFinalSubmit: intent === AppointmentIntent.CREATE_NEW,
      issuedAt: "2026-07-20T10:00:00.000Z",
      expiresAt: "2026-07-21T10:00:00.000Z",
      revokedAt: null,
    });
  return bookingCase;
}

async function setup(intent = AppointmentIntent.CREATE_NEW) {
  const path = join(await mkdtemp(join(tmpdir(), "cita-submit-coordinator-")), "state.sqlite");
  const key = randomBytes(32);
  const leases = new SqliteLeaseRepository(path);
  const lease = await leases.acquire({
    bookingCaseId: "case-1",
    runId: "run-1",
    workerId: "worker-1",
    now: baseEpoch,
    ttlMs: 600_000,
  });
  const cases = new SqliteBookingCaseRepository(path, key);
  const runs = new SqliteBookingRunRepository(path, key);
  const checkpoints = new SqliteCheckpointStore(path);
  await cases.insert(makeCase("case-1", intent), lease, baseEpoch + 1);
  await runs.insert(
    createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z"),
    lease,
    baseEpoch + 2,
  );
  await checkpoints.save(lease, checkpoint, baseEpoch + 3);
  const coordinator = new SubmitCoordinator(runs);
  return { leases, cases, runs, checkpoints, lease, coordinator };
}

describe("SubmitCoordinator", () => {
  it("rejects a non-empty snapshot instead of trusting a caller supplied hash", async () => {
    const { cases, runs, checkpoints, leases, lease, coordinator } = await setup();
    await expect(
      coordinator.recordAuthoritativeEmptyBaseline({
        fence: lease,
        attemptId: "attempt-non-empty",
        operation: AppointmentIntent.CREATE_NEW,
        baseline: sanitizeBaseline(
          [{
            locator: "EXISTING",
            documentType: "NIE",
            documentNumber: "SYNTHETIC-DOCUMENT",
            procedure: "TOMA DE HUELLAS",
            office: "TEST OFFICE",
            date: "2026-08-01",
            time: "09:30",
          }],
          baselineCheckedAt,
        ),
        now: baseEpoch + 4,
      }),
    ).rejects.toHaveProperty("code", "BASELINE_REQUIRED");
    checkpoints.close(); runs.close(); cases.close(); leases.close();
  });

  it("issues a durable one-time permit bound to baseline, review and checkpoint", async () => {
    const { cases, runs, checkpoints, leases, lease, coordinator } = await setup();
    await coordinator.recordAuthoritativeEmptyBaseline({
      fence: lease,
      attemptId: "attempt-1",
      operation: AppointmentIntent.CREATE_NEW,
      baseline: sanitizeBaseline([], baselineCheckedAt),
      now: baseEpoch + 4,
    });

    const wrongReview = { ...reviewSummary, office: "OTHER OFFICE" };
    await expect(
      coordinator.issueSubmitPermit({
        fence: lease,
        attemptId: "attempt-1",
        baselineHash,
        reviewSummaryHash: reviewSummaryEvidenceHash(wrongReview),
        reviewSummary: wrongReview,
        checkpoint,
        issuedAt: "2026-07-20T10:02:00.000Z",
        now: baseEpoch + 5,
      }),
    ).rejects.toHaveProperty("code", "PERMIT_INVALID");

    const permit = await coordinator.issueSubmitPermit({
      fence: lease,
      attemptId: "attempt-1",
      baselineHash,
      reviewSummaryHash: reviewHash,
      reviewSummary,
      checkpoint,
      issuedAt: "2026-07-20T10:02:00.000Z",
      now: baseEpoch + 5,
    });

    expect(permit).toMatchObject({
      caseId: "case-1",
      runId: "run-1",
      workerId: lease.workerId,
      leaseVersion: lease.leaseVersion,
      attemptId: "attempt-1",
      baselineHash,
      reviewSummaryHash: reviewHash,
      checkpoint,
    });
    expect(permit.token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    await expect(
      coordinator.consumeSubmitPermit(
        { ...permit, workerId: "worker-forged" },
        {
          dispatchedAt: "2026-07-20T10:02:00.500Z",
          now: baseEpoch + 5,
        },
      ),
    ).rejects.toHaveProperty("code", "PERMIT_INVALID");
    await expect(
      coordinator.issueSubmitPermit({
        fence: lease,
        attemptId: "attempt-1",
        baselineHash,
        reviewSummaryHash: reviewHash,
        reviewSummary,
        checkpoint,
        issuedAt: "2026-07-20T10:02:01.000Z",
        now: baseEpoch + 6,
      }),
    ).rejects.toBeInstanceOf(SubmitPermitError);
    checkpoints.close(); runs.close(); cases.close(); leases.close();
  });

  it("never creates a submit permit for recovery intent", async () => {
    const { cases, runs, checkpoints, leases, lease, coordinator } = await setup(
      AppointmentIntent.RECOVER_EXISTING,
    );
    await expect(
      coordinator.recordAuthoritativeEmptyBaseline({
        fence: lease,
        attemptId: "attempt-recover",
        operation: AppointmentIntent.RECOVER_EXISTING,
        baseline: sanitizeBaseline([], baselineCheckedAt),
        now: baseEpoch + 4,
      }),
    ).rejects.toHaveProperty("code", "RECOVERY_SUBMIT_FORBIDDEN");
    checkpoints.close(); runs.close(); cases.close(); leases.close();
  });

  it("routes a takeover of SUBMITTING to reconciliation without issuing another permit", async () => {
    const { cases, runs, checkpoints, leases, lease, coordinator } = await setup();
    await coordinator.recordAuthoritativeEmptyBaseline({
      fence: lease,
      attemptId: "attempt-1",
      operation: AppointmentIntent.CREATE_NEW,
      baseline: sanitizeBaseline([], baselineCheckedAt),
      now: baseEpoch + 4,
    });
    const permit = await coordinator.issueSubmitPermit({
      fence: lease,
      attemptId: "attempt-1",
      baselineHash,
      reviewSummaryHash: reviewHash,
      reviewSummary,
      checkpoint,
      issuedAt: "2026-07-20T10:02:00.000Z",
      now: baseEpoch + 5,
    });
    await coordinator.consumeSubmitPermit(permit, {
      dispatchedAt: "2026-07-20T10:02:01.000Z",
      now: baseEpoch + 6,
    });

    const takeover = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-2",
      workerId: "worker-2",
      now: baseEpoch + 600_001,
      ttlMs: 600_000,
    });
    const decision = await coordinator.prepareTakeover({
      fence: takeover,
      previousRunId: "run-1",
      at: "2026-07-20T10:03:00.000Z",
      now: baseEpoch + 600_002,
    });
    expect(decision).toEqual({ action: "RECONCILE", attemptId: "attempt-1" });
    expect(await runs.get("run-1")).toMatchObject({
      status: RunStatus.RECONCILING_COMMIT,
      submitCount: 1,
    });
    expect(await cases.get("case-1")).toMatchObject({
      status: BookingCaseStatus.RECONCILIATION_REQUIRED,
      submission: { count: 1 },
    });
    const candidate: AppointmentCandidate = {
      locator: "TAKEOVER-LOCATOR",
      documentType: "NIE",
      documentNumber: "SYNTHETIC-DOCUMENT",
      procedure: reviewSummary.procedure,
      office: reviewSummary.office,
      date: reviewSummary.date,
      time: reviewSummary.time,
    };
    const proof = new CommitReconciler().reconcile({
      bookingCase: (await cases.get("case-1"))!,
      baseline: sanitizeBaseline([], baselineCheckedAt),
      current: [candidate],
      queryAuthoritative: true,
      originalSlotStillValid: false,
    });
    if (proof.kind !== "CONFIRMED") throw new Error("expected takeover proof");
    await coordinator.commitReconciledConfirmation({
      fence: takeover,
      previousRunId: "run-1",
      attemptId: "attempt-1",
      result: {
        confirmation: {
          locator: candidate.locator,
          procedure: candidate.procedure,
          office: candidate.office,
          date: candidate.date,
          time: candidate.time,
          source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
          confirmedAt: "2026-07-20T10:03:00.000Z",
        },
        proof: { baselineHash, decision: proof },
      },
      now: baseEpoch + 600_100,
    });
    expect(await cases.get("case-1")).toMatchObject({
      status: BookingCaseStatus.CONFIRMED,
      receipt: { status: "PENDING" },
    });
    checkpoints.close(); runs.close(); cases.close(); leases.close();
  });

  it("atomically persists the complete confirmation, confirmed case and pending receipt", async () => {
    const { cases, runs, checkpoints, leases, lease, coordinator } = await setup();
    await coordinator.recordAuthoritativeEmptyBaseline({
      fence: lease,
      attemptId: "attempt-1",
      operation: AppointmentIntent.CREATE_NEW,
      baseline: sanitizeBaseline([], baselineCheckedAt),
      now: baseEpoch + 4,
    });
    const permit = await coordinator.issueSubmitPermit({
      fence: lease,
      attemptId: "attempt-1",
      baselineHash,
      reviewSummaryHash: reviewHash,
      reviewSummary,
      checkpoint,
      issuedAt: "2026-07-20T10:02:00.000Z",
      now: baseEpoch + 5,
    });
    await coordinator.consumeSubmitPermit(permit, {
      dispatchedAt: "2026-07-20T10:02:01.000Z",
      now: baseEpoch + 6,
    });
    const confirmation: DurableConfirmation = {
      locator: "TEST-LOCATOR",
      procedure: "TOMA DE HUELLAS",
      office: "TEST OFFICE",
      date: "2026-08-01",
      time: "09:30",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T10:02:03.000Z",
    };
    const candidate: AppointmentCandidate = {
      locator: confirmation.locator,
      documentType: "NIE",
      documentNumber: "SYNTHETIC-DOCUMENT",
      procedure: confirmation.procedure,
      office: confirmation.office,
      date: confirmation.date,
      time: confirmation.time,
    };
    const decision = new CommitReconciler().reconcile({
      bookingCase: (await cases.get("case-1"))!,
      baseline: sanitizeBaseline([], "2026-07-20T10:01:00.000Z"),
      current: [candidate],
      queryAuthoritative: true,
      originalSlotStillValid: false,
    });
    if (decision.kind !== "CONFIRMED") throw new Error("expected confirmed proof");
    await expect(
      coordinator.commitConfirmation(
        permit,
        {
          confirmation: {
            ...confirmation,
            source: ConfirmationSource.POST_SUBMIT_LOOKUP,
          },
          proof: { baselineHash, decision },
        },
        Date.parse("2026-07-20T10:02:04.000Z"),
      ),
    ).rejects.toHaveProperty("code", "CONFIRMATION_INVALID");
    await expect(
      coordinator.commitConfirmation(
        permit,
        {
          confirmation: {
            ...confirmation,
            confirmedAt: "2026-07-20T10:02:00.000Z",
          },
          proof: { baselineHash, decision },
        },
        Date.parse("2026-07-20T10:02:04.000Z"),
      ),
    ).rejects.toHaveProperty("code", "CONFIRMATION_INVALID");
    await expect(
      coordinator.commitConfirmation(
        permit,
        {
          confirmation: { ...confirmation, office: "UNPROVEN OFFICE" },
          proof: { baselineHash, decision },
        },
        Date.parse("2026-07-20T10:02:04.000Z"),
      ),
    ).rejects.toHaveProperty("code", "CONFIRMATION_INVALID");
    expect(await cases.get("case-1")).toMatchObject({
      status: BookingCaseStatus.IN_PROGRESS,
      confirmation: null,
    });
    await coordinator.commitConfirmation(
      permit,
      { confirmation, proof: { baselineHash, decision } },
      Date.parse("2026-07-20T10:02:04.000Z"),
    );

    expect(await cases.get("case-1")).toMatchObject({
      status: BookingCaseStatus.CONFIRMED,
      confirmation: {
        confirmationId: "TEST-LOCATOR",
        source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      },
      receipt: { status: "PENDING" },
    });
    expect(await runs.get("run-1")).toMatchObject({
      status: RunStatus.FINISHED,
      confirmation: { confirmationId: "TEST-LOCATOR" },
      receiptStatus: "PENDING",
    });
    expect(await runs.getAttempt("attempt-1")).toMatchObject({
      status: "CONFIRMED",
      confirmation,
    });
    checkpoints.close(); runs.close(); cases.close(); leases.close();
  });
});
