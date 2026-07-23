import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  ProductionScheduleWorker,
  type ScheduledProductionCoordinator,
} from "../../src/app/index.js";
import { SqliteScheduleStore, type ScheduledRun } from "../../src/scheduler/index.js";
import { RunOutcome } from "../../src/domain/index.js";

const DUE = "2026-07-20T11:59:00.000Z";
const START = Date.parse("2026-07-20T12:00:00.000Z");

function scheduled(
  runId: string,
  caseId: string,
  target: string,
): ScheduledRun {
  return { runId, caseId, target, nextRunAt: DUE, reason: "NO_SLOTS" };
}

async function stores() {
  const path = join(await mkdtemp(join(tmpdir(), "cita-worker-")), "state.sqlite");
  const encryptionKey = randomBytes(32);
  return {
    first: new SqliteScheduleStore(path, {
      encryptionKey,
      claimIdFactory: () => `claim-first-${crypto.randomUUID()}`,
    }),
    second: new SqliteScheduleStore(path, {
      encryptionKey,
      claimIdFactory: () => `claim-second-${crypto.randomUUID()}`,
    }),
  };
}

describe("ProductionScheduleWorker", () => {
  it("lets only one concurrent worker execute and ack the same due run", async () => {
    const { first, second } = await stores();
    await first.put(scheduled("run-1", "case-1", "target-1"));
    const executed: string[] = [];
    const createCoordinator = vi.fn((claim): ScheduledProductionCoordinator => ({
      run: async () => {
        executed.push(claim.runId);
      },
      close: async () => undefined,
    }));
    const common = {
      claimTtlMs: 1_000,
      limits: { global: 1, perCase: 1, perTarget: 1 },
      maxConcurrency: 1,
      clock: () => new Date(START),
      createCoordinator,
    } as const;
    const workerA = new ProductionScheduleWorker({
      ...common,
      store: first,
      workerId: "worker-a",
    });
    const workerB = new ProductionScheduleWorker({
      ...common,
      store: second,
      workerId: "worker-b",
    });

    const results = await Promise.all([workerA.runOnce(), workerB.runOnce()]);
    expect(results.reduce((sum, result) => sum + result.claimed, 0)).toBe(1);
    expect(results.reduce((sum, result) => sum + result.acked, 0)).toBe(1);
    expect(executed).toEqual(["run-1"]);
    expect(await first.list()).toEqual([]);
    first.close();
    second.close();
  });

  it("does not ack a crashed coordinator and permits takeover only after claim TTL", async () => {
    const { first, second } = await stores();
    await first.put(scheduled("run-crash", "case-crash", "target-crash"));
    let now = START;
    const crashing = new ProductionScheduleWorker({
      store: first,
      workerId: "worker-crash",
      claimTtlMs: 1_000,
      limits: { global: 1, perCase: 1, perTarget: 1 },
      maxConcurrency: 1,
      clock: () => new Date(now),
      createCoordinator: () => ({
        run: async () => {
          throw new Error("simulated crash");
        },
        close: async () => undefined,
      }),
    });
    expect(await crashing.runOnce()).toEqual({ claimed: 1, acked: 0, failed: 1 });

    const recovered: string[] = [];
    const takeover = new ProductionScheduleWorker({
      store: second,
      workerId: "worker-takeover",
      claimTtlMs: 1_000,
      limits: { global: 1, perCase: 1, perTarget: 1 },
      maxConcurrency: 1,
      clock: () => new Date(now),
      createCoordinator: (claim) => ({
        run: async () => {
          recovered.push(claim.runId);
        },
        close: async () => undefined,
      }),
    });
    expect(await takeover.runOnce()).toEqual({ claimed: 0, acked: 0, failed: 0 });
    now += 1_001;
    expect(await takeover.runOnce()).toEqual({ claimed: 1, acked: 1, failed: 0 });
    expect(recovered).toEqual(["run-crash"]);
    first.close();
    second.close();
  });

  it("preserves fair limits and creates a distinct coordinator per claimed run", async () => {
    const { first, second } = await stores();
    await first.put(scheduled("run-a1", "case-a", "target-a"));
    await first.put(scheduled("run-a2", "case-a", "target-b"));
    await first.put(scheduled("run-b1", "case-b", "target-b"));
    await first.put(scheduled("run-c1", "case-c", "target-c"));
    const claims: Array<{ runId: string; caseId: string; target: string }> = [];
    const coordinators = new Set<object>();
    const worker = new ProductionScheduleWorker({
      store: first,
      workerId: "worker-fair",
      claimTtlMs: 1_000,
      limits: { global: 2, perCase: 1, perTarget: 1 },
      maxConcurrency: 2,
      clock: () => new Date(START),
      createCoordinator: (claim) => {
        const coordinator = {
          run: async () => {
            claims.push(claim);
          },
          close: async () => undefined,
        };
        coordinators.add(coordinator);
        return coordinator;
      },
    });

    expect(await worker.runOnce()).toEqual({ claimed: 2, acked: 2, failed: 0 });
    expect(coordinators.size).toBe(2);
    expect(new Set(claims.map((claim) => claim.caseId)).size).toBe(2);
    expect(new Set(claims.map((claim) => claim.target)).size).toBe(2);
    first.close();
    second.close();
  });

  it("does not claim work after the stop signal is already aborted", async () => {
    const claimDueFairly = vi.fn(async () => []);
    const worker = new ProductionScheduleWorker({
      store: { claimDueFairly, ackClaim: vi.fn(async () => undefined) },
      workerId: "worker-stopped",
      claimTtlMs: 1_000,
      limits: { global: 1, perCase: 1, perTarget: 1 },
      maxConcurrency: 1,
      createCoordinator: vi.fn(),
    });
    const controller = new AbortController();
    controller.abort();

    expect(await worker.runOnce(controller.signal)).toEqual({
      claimed: 0,
      acked: 0,
      failed: 0,
    });
    expect(claimDueFairly).not.toHaveBeenCalled();
  });

  it("leaves a resolved FAILED coordinator result unacked for TTL takeover", async () => {
    const claim = {
      ...scheduled("run-failed", "case-failed", "target-failed"),
      claimId: "claim-failed",
      claimVersion: 1,
      claimedBy: "worker-failed",
      claimExpiresAt: new Date(START + 1_000).toISOString(),
    };
    const ackClaim = vi.fn(async () => undefined);
    const worker = new ProductionScheduleWorker({
      store: {
        claimDueFairly: vi.fn(async () => [claim]),
        ackClaim,
      },
      workerId: "worker-failed",
      claimTtlMs: 1_000,
      limits: { global: 1, perCase: 1, perTarget: 1 },
      maxConcurrency: 1,
      clock: () => new Date(START),
      createCoordinator: () => ({
        run: async () => ({ outcome: RunOutcome.FAILED }),
        close: async () => undefined,
      }),
    });

    expect(await worker.runOnce()).toEqual({ claimed: 1, acked: 0, failed: 1 });
    expect(ackClaim).not.toHaveBeenCalled();
  });

  it("rejects coordinator object reuse across claimed runs", async () => {
    const claims = [
      {
        ...scheduled("run-one", "case-one", "target-one"),
        claimId: "claim-one", claimVersion: 1, claimedBy: "worker-reuse",
        claimExpiresAt: new Date(START + 1_000).toISOString(),
      },
      {
        ...scheduled("run-two", "case-two", "target-two"),
        claimId: "claim-two", claimVersion: 1, claimedBy: "worker-reuse",
        claimExpiresAt: new Date(START + 1_000).toISOString(),
      },
    ];
    const ackClaim = vi.fn(async () => undefined);
    const reused: ScheduledProductionCoordinator = {
      run: async () => undefined,
      close: async () => undefined,
    };
    const worker = new ProductionScheduleWorker({
      store: { claimDueFairly: vi.fn(async () => claims), ackClaim },
      workerId: "worker-reuse",
      claimTtlMs: 1_000,
      limits: { global: 2, perCase: 1, perTarget: 1 },
      maxConcurrency: 2,
      clock: () => new Date(START),
      createCoordinator: () => reused,
    });

    expect(await worker.runOnce()).toEqual({ claimed: 2, acked: 1, failed: 1 });
    expect(ackClaim).toHaveBeenCalledTimes(1);
  });
});
