import { describe, expect, it } from "vitest";

import {
  DuplicateSubmitError,
  RunStatus,
  createBookingRun,
} from "../../src/domain/index.js";
import { InMemoryLeaseRepository, LeaseLostError } from "../../src/lease/index.js";
import {
  InMemoryBookingRunRepository,
  RevisionConflictError,
  SubmissionInvariantError,
} from "../../src/storage/index.js";

describe("InMemoryBookingRunRepository", () => {
  it("persists every run write behind its exact lease fence", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingRunRepository(leases);
    const lease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-1",
      workerId: "worker-1",
      now: 1_000,
      ttlMs: 5_000,
    });
    const run = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");

    await repository.insert(run, lease, 1_001);
    expect(await repository.get("run-1")).toMatchObject({
      id: "run-1",
      bookingCaseId: "case-1",
      revision: 0,
    });

    await expect(
      repository.save(
        { ...run, status: RunStatus.TERMINATED },
        0,
        { ...lease, runId: "wrong" },
        1_002,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it("atomically persists submitDispatchedAt before external I/O exactly once", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingRunRepository(leases);
    const lease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-1",
      workerId: "worker-1",
      now: 1_000,
      ttlMs: 5_000,
    });
    await repository.insert(
      createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z"),
      lease,
      1_001,
    );

    const attempts = await Promise.allSettled(
      Array.from({ length: 100 }, () =>
        repository.reserveSubmit(
          "run-1",
          lease,
          "2026-07-20T10:01:00.000Z",
          1_002,
        ),
      ),
    );

    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const failures = attempts.filter(
      (attempt): attempt is PromiseRejectedResult => attempt.status === "rejected",
    );
    expect(failures).toHaveLength(99);
    expect(failures.every((failure) => failure.reason instanceof DuplicateSubmitError)).toBe(
      true,
    );
    expect(await repository.get("run-1")).toMatchObject({
      status: RunStatus.SUBMITTING,
      submitCount: 1,
      submitDispatchedAt: "2026-07-20T10:01:00.000Z",
      revision: 1,
    });
  });

  it("rejects a stale revision and a stale lease after takeover", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingRunRepository(leases);
    const oldLease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-1",
      workerId: "worker-old",
      now: 1_000,
      ttlMs: 1_000,
    });
    const run = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");
    await repository.insert(run, oldLease, 1_001);
    await repository.save({ ...run, status: RunStatus.RUNNING }, 0, oldLease, 1_002);

    await expect(
      repository.save({ ...run, status: RunStatus.TERMINATED }, 0, oldLease, 1_003),
    ).rejects.toBeInstanceOf(RevisionConflictError);

    await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-new",
      workerId: "worker-new",
      now: 2_000,
      ttlMs: 5_000,
    });
    await expect(
      repository.save({ ...run, status: RunStatus.TERMINATED }, 1, oldLease, 2_001),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it("requires reserveSubmit for the irreversible zero-to-one transition", async () => {
    const leases = new InMemoryLeaseRepository();
    const repository = new InMemoryBookingRunRepository(leases);
    const lease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-1",
      workerId: "worker-1",
      now: 1_000,
      ttlMs: 5_000,
    });
    const run = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");
    await repository.insert(run, lease, 1_001);

    await expect(
      repository.save(
        {
          ...run,
          submitCount: 1,
          submitStartedAt: "2026-07-20T10:01:00.000Z",
          submitDispatchedAt: "2026-07-20T10:01:00.000Z",
        },
        0,
        lease,
        1_002,
      ),
    ).rejects.toBeInstanceOf(SubmissionInvariantError);

    const reserved = await repository.reserveSubmit(
      "run-1",
      lease,
      "2026-07-20T10:01:00.000Z",
      1_002,
    );
    await expect(
      repository.save(
        {
          ...reserved,
          submitCount: 0,
          submitStartedAt: null,
          submitDispatchedAt: null,
        },
        reserved.revision,
        lease,
        1_003,
      ),
    ).rejects.toBeInstanceOf(SubmissionInvariantError);
  });
});
