import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  LeaseConflictError,
  LeaseLostError,
  SqliteLeaseRepository,
} from "../../src/lease/index.js";

async function databasePath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "cita-lease-")), "leases.sqlite");
}

describe("SqliteLeaseRepository", () => {
  it("allows exactly one winner across separate database connections", async () => {
    const path = await databasePath();
    const first = new SqliteLeaseRepository(path);
    const second = new SqliteLeaseRepository(path);
    const attempts = await Promise.allSettled([
      first.acquire({ bookingCaseId: "case-1", runId: "run-a", workerId: "worker-a", now: 1_000, ttlMs: 5_000 }),
      second.acquire({ bookingCaseId: "case-1", runId: "run-b", workerId: "worker-b", now: 1_000, ttlMs: 5_000 }),
    ]);
    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(({ status }) => status === "rejected")).toHaveLength(1);
    expect((attempts.find(({ status }) => status === "rejected") as PromiseRejectedResult).reason)
      .toBeInstanceOf(LeaseConflictError);
    first.close();
    second.close();
  });

  it("persists version fencing across process restart and expiry takeover", async () => {
    const path = await databasePath();
    const first = new SqliteLeaseRepository(path);
    const oldLease = await first.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });
    first.close();

    const restarted = new SqliteLeaseRepository(path);
    const takeover = await restarted.acquire({
      bookingCaseId: "case-1",
      runId: "run-b",
      workerId: "worker-b",
      now: 6_000,
      ttlMs: 5_000,
    });
    expect(takeover).toMatchObject({
      workerId: "worker-b",
      runId: "run-b",
      leaseVersion: 2,
    });
    await expect(restarted.assertFence(oldLease, 6_001)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    restarted.close();
  });

  it("heartbeats and releases only an exact live fence", async () => {
    const repository = new SqliteLeaseRepository(await databasePath());
    const lease = await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });
    const renewed = await repository.heartbeat({ ...lease, now: 2_000, ttlMs: 5_000 });
    expect(renewed.expiresAt).toBe(7_000);
    await repository.release(renewed, 2_001);
    await expect(repository.assertFence(renewed, 2_002)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    repository.close();
  });

  it("does not treat the same run id from a different worker as idempotent", async () => {
    const repository = new SqliteLeaseRepository(await databasePath());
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
    repository.close();
  });

  it("rejects heartbeat, assertion and release from the wrong worker", async () => {
    const repository = new SqliteLeaseRepository(await databasePath());
    const lease = await repository.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });
    const wrongWorker = { ...lease, workerId: "worker-b" };
    await expect(
      repository.heartbeat({ ...wrongWorker, now: 2_000, ttlMs: 5_000 }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await expect(repository.assertFence(wrongWorker, 2_000)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    await expect(repository.release(wrongWorker, 2_000)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    repository.close();
  });
});
