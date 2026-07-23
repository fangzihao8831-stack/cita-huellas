import { describe, expect, it } from "vitest";

import {
  InMemoryLeaseRepository,
  LeaseConflictError,
  LeaseLostError,
} from "../../src/lease/index.js";

describe("InMemoryLeaseRepository", () => {
  it("acquires a new lease atomically and makes same-run acquisition idempotent", async () => {
    const repository = new InMemoryLeaseRepository();
    const first = await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });
    const duplicate = await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 2_000,
      ttlMs: 5_000,
    });

    expect(first).toEqual({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      leaseVersion: 1,
      acquiredAt: 1_000,
      heartbeatAt: 1_000,
      expiresAt: 6_000,
    });
    expect(duplicate).toEqual(first);
  });

  it("allows exactly one winner among concurrent acquisitions", async () => {
    const repository = new InMemoryLeaseRepository();
    const attempts = await Promise.allSettled(
      Array.from({ length: 100 }, (_, index) =>
        repository.acquire({
          bookingCaseId: "case-race",
          runId: `run-${index}`,
          workerId: `worker-${index}`,
          now: 1_000,
          ttlMs: 5_000,
        }),
      ),
    );

    const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
    const losers = attempts.filter((attempt) => attempt.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(99);
    for (const loser of losers) {
      expect((loser as PromiseRejectedResult).reason).toBeInstanceOf(LeaseConflictError);
    }
  });

  it("rejects a competing run before expiry", async () => {
    const repository = new InMemoryLeaseRepository();
    await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });

    await expect(
      repository.acquire({
        bookingCaseId: "case-1",
        runId: "run-b",
        workerId: "worker-b",
        now: 5_999,
        ttlMs: 5_000,
      }),
    ).rejects.toBeInstanceOf(LeaseConflictError);
  });

  it("takes over at expiry and increments the fencing version", async () => {
    const repository = new InMemoryLeaseRepository();
    await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });

    const takeover = await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-b",
      workerId: "worker-b",
      now: 6_000,
      ttlMs: 10_000,
    });

    expect(takeover).toMatchObject({
      runId: "run-b",
      workerId: "worker-b",
      leaseVersion: 2,
      acquiredAt: 6_000,
      heartbeatAt: 6_000,
      expiresAt: 16_000,
    });
  });

  it("heartbeats only an unexpired exact runId + leaseVersion token", async () => {
    const repository = new InMemoryLeaseRepository();
    const lease = await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });

    const renewed = await repository.heartbeat({
      bookingCaseId: "case-1",
      runId: lease.runId,
      workerId: lease.workerId,
      leaseVersion: lease.leaseVersion,
      now: 5_999,
      ttlMs: 5_000,
    });
    expect(renewed.heartbeatAt).toBe(5_999);
    expect(renewed.expiresAt).toBe(10_999);

    await expect(
      repository.heartbeat({
        bookingCaseId: "case-1",
        runId: "wrong-run",
        workerId: lease.workerId,
        leaseVersion: lease.leaseVersion,
        now: 6_000,
        ttlMs: 5_000,
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);

    await expect(
      repository.heartbeat({
        bookingCaseId: "case-1",
        runId: lease.runId,
        workerId: "wrong-worker",
        leaseVersion: lease.leaseVersion,
        now: 6_000,
        ttlMs: 5_000,
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);

    await expect(
      repository.heartbeat({
        bookingCaseId: "case-1",
        runId: lease.runId,
        workerId: lease.workerId,
        leaseVersion: 999,
        now: 6_000,
        ttlMs: 5_000,
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it("does not let the former owner heartbeat after expiry or takeover", async () => {
    const repository = new InMemoryLeaseRepository();
    const oldLease = await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });

    await expect(
      repository.heartbeat({
        ...oldLease,
        now: 6_000,
        ttlMs: 5_000,
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);

    await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-b",
      workerId: "worker-b",
      now: 6_000,
      ttlMs: 5_000,
    });
    await expect(
      repository.assertFence(
        {
          bookingCaseId: "case-1",
          runId: oldLease.runId,
          workerId: oldLease.workerId,
          leaseVersion: oldLease.leaseVersion,
        },
        6_001,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it("treats the same run id from a different worker as a competing lease", async () => {
    const repository = new InMemoryLeaseRepository();
    await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });

    await expect(
      repository.acquire({
        bookingCaseId: "case-1",
        runId: "run-a",
        workerId: "worker-b",
        now: 2_000,
        ttlMs: 5_000,
      }),
    ).rejects.toBeInstanceOf(LeaseConflictError);
  });

  it.each([
    [{ bookingCaseId: "", runId: "run", workerId: "worker", now: 1, ttlMs: 1 }, "bookingCaseId"],
    [{ bookingCaseId: "case", runId: "", workerId: "worker", now: 1, ttlMs: 1 }, "runId"],
    [{ bookingCaseId: "case", runId: "run", workerId: "", now: 1, ttlMs: 1 }, "workerId"],
    [{ bookingCaseId: "case", runId: "run", workerId: "worker", now: 1, ttlMs: 0 }, "ttlMs"],
    [{ bookingCaseId: "case", runId: "run", workerId: "worker", now: Number.NaN, ttlMs: 1 }, "now"],
  ])("rejects malformed acquisition input %#", async (input, message) => {
    const repository = new InMemoryLeaseRepository();
    await expect(repository.acquire(input)).rejects.toThrow(message);
  });
});
