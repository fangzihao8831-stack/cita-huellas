import { describe, expect, it } from "vitest";

import {
  FatalBatchAttemptError,
  LiveBatchCoordinator,
} from "../../src/batch/index.js";
import { LiveNetworkRoutePool, createLiveNetworkRoutes } from "../../src/network/index.js";

describe("LiveBatchCoordinator", () => {
  it("runs three applicants with two workers without duplicating an applicant", async () => {
    const controller = new AbortController();
    const active = new Set<string>();
    let peak = 0;
    const order: string[] = [];
    const coordinator = new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 0,
      routePool: pool(2),
      runAttempt: async (applicant) => {
        expect(active.has(applicant.id)).toBe(false);
        active.add(applicant.id);
        peak = Math.max(peak, active.size);
        order.push(applicant.id);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active.delete(applicant.id);
        if (order.length >= 3) controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
      idlePollMs: 1,
    });
    await coordinator.run([{ id: "A" }, { id: "B" }, { id: "C" }], controller.signal);
    expect(peak).toBe(2);
    expect(new Set(order.slice(0, 3))).toEqual(new Set(["A", "B", "C"]));
  });

  it("uses only one worker when one applicant is enabled and threads is two", async () => {
    let attempts = 0;
    const result = await new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 0,
      routePool: pool(2),
      runAttempt: async () => {
        attempts += 1;
        return { outcome: "CONFIRMED" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }]);
    expect(attempts).toBe(1);
    expect(result.confirmedApplicantIds).toEqual(["A"]);
  });

  it("disables only the confirmed applicant and continues the remaining queue", async () => {
    const disabled: string[] = [];
    const attempts = new Map<string, number>();
    const controller = new AbortController();
    const coordinator = new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 0,
      routePool: pool(2),
      runAttempt: async ({ id }) => {
        attempts.set(id, (attempts.get(id) ?? 0) + 1);
        if (id === "A") return { outcome: "CONFIRMED" };
        if ((attempts.get("B") ?? 0) >= 2) controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async ({ id }) => { disabled.push(id); },
      idlePollMs: 1,
    });
    const result = await coordinator.run([{ id: "A" }, { id: "B" }], controller.signal);
    expect(disabled).toEqual(["A"]);
    expect(result.remainingApplicantIds).toEqual(["B"]);
  });

  it("retries a failed disable without rerunning the confirmed applicant or blocking others", async () => {
    const attempts: string[] = [];
    const disabled: string[] = [];
    const checkpoints: Array<{
      applicants: readonly { id: string; confirmationPending?: boolean }[];
    }> = [];
    let firstDisable = true;
    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      runAttempt: async ({ id }) => {
        attempts.push(id);
        return { outcome: "CONFIRMED" };
      },
      disableApplicant: async ({ id }) => {
        if (id === "A" && firstDisable) {
          firstDisable = false;
          throw new Error("TEMPORARY_STATUS_WRITE_FAILURE");
        }
        disabled.push(id);
      },
      checkpoint: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      idlePollMs: 1,
    }).run([{ id: "A" }, { id: "B" }]);

    expect(attempts).toEqual(["A", "B"]);
    expect(disabled).toEqual(["B", "A"]);
    expect(result.confirmedApplicantIds).toEqual(["A", "B"]);
    expect(result.remainingApplicantIds).toEqual([]);
    expect(checkpoints.some(({ applicants }) =>
      applicants.some(({ id, confirmationPending }) =>
        id === "A" && confirmationPending === true
      )
    )).toBe(true);
  });

  it("resumes the saved fair queue order after restart", async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const coordinator = new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 300_000,
      routePool: pool(1),
      clock: () => new Date(1_000),
      runAttempt: async ({ id }) => {
        order.push(id);
        controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
      idlePollMs: 1,
    });
    await coordinator.run([
      { id: "A", nextEligibleAt: 1_000, queueSequence: 8 },
      { id: "B", nextEligibleAt: 1_000, queueSequence: 3 },
    ], controller.signal);
    expect(order).toEqual(["B"]);
  });

  it("aborts peer attempts and returns a fatal configuration error", async () => {
    let peerAborted = false;
    const coordinator = new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 0,
      routePool: pool(2),
      runAttempt: async ({ id }, _route, signal) => {
        if (id === "A") {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new FatalBatchAttemptError("BATCH_CONFIGURATION_INVALID");
        }
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            peerAborted = true;
            resolve();
          }, { once: true });
        });
        return { outcome: "OTHER_FAILURE" };
      },
      disableApplicant: async () => undefined,
      idlePollMs: 1,
    });

    await expect(coordinator.run([{ id: "A" }, { id: "B" }]))
      .rejects.toMatchObject({
        name: "FatalBatchAttemptError",
        message: "BATCH_CONFIGURATION_INVALID",
      });
    expect(peerAborted).toBe(true);
  });
});

function pool(count: number): LiveNetworkRoutePool {
  const routes = createLiveNetworkRoutes(
    Array.from({ length: Math.max(0, count - 1) }, (_, index) =>
      `http://proxy-${index}.test:8080`
    ),
    { includeDirect: true },
  );
  let lease = 0;
  return new LiveNetworkRoutePool(routes, {
    random: () => 0,
    leaseIdFactory: () => `lease-${++lease}`,
  });
}
