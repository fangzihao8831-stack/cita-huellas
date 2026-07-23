import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  createAuthorizationRecord,
  createBookingCase,
} from "../../src/domain/index.js";
import { InMemoryLeaseRepository, LeaseLostError } from "../../src/lease/index.js";
import {
  BookingCaseAlreadyExistsError,
  BookingCaseNotFoundError,
  InMemoryBookingCaseRepository,
  RevisionConflictError,
  SubmissionInvariantError,
} from "../../src/storage/index.js";

function makeCase(id = "case-1") {
  return createBookingCase({
    caseId: id,
    documentType: "NIE",
    documentNumber: `X-${id}`,
    fullName: "Test Applicant",
    nationality: "ES",
    phone: "+34000000000",
    email: `${id}@example.invalid`,
    provincePreference: "BARCELONA",
    procedure: "TOMA DE HUELLAS",
    acceptableOffices: [],
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord: createAuthorizationRecord({
      schemaVersion: "1",
      authorizationId: `auth-${id}`,
      bookingCaseId: id,
      applicantRef: `vault://applicants/${id}`,
      operation: AppointmentIntent.CREATE_NEW,
      intentFingerprint:
        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      allowWebsiteNavigation: true,
      allowFinalSubmit: true,
      issuedAt: "2026-07-20T10:00:00.000Z",
      expiresAt: "2026-07-21T10:00:00.000Z",
      revokedAt: null,
    }),
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  });
}

describe("InMemoryBookingCaseRepository", () => {
  it("requires a live runId + leaseVersion fence for every insert", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const lease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });

    await repository.insert(makeCase(), lease, 1_001);
    expect(await repository.get("case-1")).toEqual(makeCase());

    await expect(repository.insert(makeCase(), lease, 1_002)).rejects.toBeInstanceOf(
      BookingCaseAlreadyExistsError,
    );
  });

  it("returns defensive copies instead of writable storage references", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const lease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });
    await repository.insert(makeCase(), lease, 1_001);

    const read = await repository.get("case-1");
    if (!read) throw new Error("test setup failed");
    read.status = BookingCaseStatus.FAILED;

    expect((await repository.get("case-1"))?.status).toBe(BookingCaseStatus.READY);
  });

  it("fences stale writers after an expiry takeover", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const oldLease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-old",
      workerId: "worker-old",
      now: 1_000,
      ttlMs: 1_000,
    });
    await repository.insert(makeCase(), oldLease, 1_001);

    const newLease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-new",
      workerId: "worker-new",
      now: 2_000,
      ttlMs: 5_000,
    });
    const current = await repository.get("case-1");
    if (!current) throw new Error("test setup failed");

    await expect(
      repository.save(
        { ...current, status: BookingCaseStatus.FAILED },
        current.revision,
        oldLease,
        2_001,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);

    const saved = await repository.save(
      { ...current, status: BookingCaseStatus.IN_PROGRESS },
      current.revision,
      newLease,
      2_001,
    );
    expect(saved.revision).toBe(1);
    expect(saved.status).toBe(BookingCaseStatus.IN_PROGRESS);
  });

  it("prevents lost updates with aggregate revisions", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const lease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });
    await repository.insert(makeCase(), lease, 1_001);
    const firstRead = await repository.get("case-1");
    const secondRead = await repository.get("case-1");
    if (!firstRead || !secondRead) throw new Error("test setup failed");

    await repository.save(
      { ...firstRead, status: BookingCaseStatus.IN_PROGRESS },
      0,
      lease,
      1_002,
    );
    await expect(
      repository.save(
        { ...secondRead, status: BookingCaseStatus.FAILED },
        0,
        lease,
        1_003,
      ),
    ).rejects.toBeInstanceOf(RevisionConflictError);
  });

  it("atomically reserves final submit only once, even after lease takeover", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const firstLease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 1_000,
    });
    await repository.insert(makeCase(), firstLease, 1_001);

    const attempts = await Promise.allSettled(
      Array.from({ length: 100 }, () =>
        repository.reserveFinalSubmit(
          "case-1",
          firstLease,
          "2026-07-20T10:01:00.000Z",
          1_002,
        ),
      ),
    );
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(99);

    const takeover = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-b",
      workerId: "worker-b",
      now: 2_000,
      ttlMs: 5_000,
    });
    await expect(
      repository.reserveFinalSubmit(
        "case-1",
        takeover,
        "2026-07-20T10:02:00.000Z",
        2_001,
      ),
    ).rejects.toThrow("already been dispatched");
    expect((await repository.get("case-1"))?.submission.count).toBe(1);
  });

  it("does not let generic save erase or forge the permanent submit fence", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const lease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });
    await repository.insert(makeCase(), lease, 1_001);

    const pristine = await repository.get("case-1");
    if (!pristine) throw new Error("test setup failed");
    await expect(
      repository.save(
        {
          ...pristine,
          submission: {
            count: 1,
            dispatchedAt: "2026-07-20T10:01:00.000Z",
            dispatchedByRunId: "run-a",
          },
        },
        0,
        lease,
        1_002,
      ),
    ).rejects.toBeInstanceOf(SubmissionInvariantError);

    const reserved = await repository.reserveFinalSubmit(
      "case-1",
      lease,
      "2026-07-20T10:01:00.000Z",
      1_002,
    );
    await expect(
      repository.save(
        {
          ...reserved,
          submission: {
            count: 0,
            dispatchedAt: null,
            dispatchedByRunId: null,
          },
        },
        reserved.revision,
        lease,
        1_003,
      ),
    ).rejects.toBeInstanceOf(SubmissionInvariantError);
  });

  it("checks that fence and aggregate refer to the same case", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const wrongLease = await leases.acquire({
      bookingCaseId: "case-other",
      runId: "run-a",
      workerId: "worker-other",
      now: 1_000,
      ttlMs: 5_000,
    });

    await expect(repository.insert(makeCase(), wrongLease, 1_001)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
  });

  it("reports missing cases explicitly", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const lease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });

    await expect(repository.save(makeCase(), 0, lease, 1_001)).rejects.toBeInstanceOf(
      BookingCaseNotFoundError,
    );
  });

  it("handles 10,000 independent cases without cross-case leakage", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingCaseRepository(leases);
    const cases = Array.from({ length: 10_000 }, (_, index) => makeCase(`case-${index}`));

    for (const [index, bookingCase] of cases.entries()) {
      const lease = await leases.acquire({
        bookingCaseId: bookingCase.caseId,
        runId: `run-${index}`,
        workerId: `worker-${index}`,
        now: 1_000,
        ttlMs: 5_000,
      });
      await repository.insert(bookingCase, lease, 1_001);
    }

    expect(await repository.count()).toBe(10_000);
    expect((await repository.get("case-9999"))?.caseId).toBe("case-9999");
  });
});
