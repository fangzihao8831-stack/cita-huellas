import { describe, expect, it, vi } from "vitest";

import {
  FatalBatchAttemptError,
  LiveBatchCoordinator,
} from "../../src/batch/live-batch-coordinator.js";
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

  it("disables a restart-hydrated PDF-saved applicant without creating work or acquiring a route", async () => {
    const runAttempt = vi.fn(async () => ({ outcome: "OTHER_FAILURE" as const }));
    const disableApplicant = vi.fn(async () => undefined);
    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(0),
      runAttempt,
      disableApplicant,
    }).run([{ id: "A", confirmationPending: true }]);

    expect(runAttempt).not.toHaveBeenCalled();
    expect(disableApplicant).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      confirmedApplicantIds: ["A"],
      remainingApplicantIds: [],
      routesExhausted: false,
    });
  });

  it("waits the global switch delay before another applicant starts on the next route", async () => {
    const controller = new AbortController();
    let now = 0;
    const attemptTimes: number[] = [];
    const routePool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(["http://proxy.test:8080"], { includeDirect: true }),
      {
        clock: () => new Date(now),
        cooldownMs: 300_000,
        leaseIdFactory: (() => {
          let sequence = 0;
          return () => `global-delay-${++sequence}`;
        })(),
      },
    );

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 15_000,
      routePool,
      clock: () => new Date(now),
      idlePollMs: 15_000,
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
      runAttempt: async () => {
        attemptTimes.push(now);
        if (attemptTimes.length === 2) controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }, { id: "B" }], controller.signal);

    expect(attemptTimes).toEqual([0, 15_000]);
  });

  it("staggers browser starts without waiting for active attempts to finish", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const attemptTimes: number[] = [];
    const active = new Set<string>();
    const releases = new Map<string, () => void>();
    const routePool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes([
        "http://proxy-1.test:8080",
        "http://proxy-2.test:8080",
        "http://proxy-3.test:8080",
      ], { includeDirect: true }),
      {
        clock: () => new Date(Date.now()),
        cooldownMs: 300_000,
        leaseIdFactory: (() => {
          let sequence = 0;
          return () => `staggered-${++sequence}`;
        })(),
      },
    );

    const running = new LiveBatchCoordinator({
      threads: 4,
      cycleDelayMs: 15_000,
      routePool,
      clock: () => new Date(Date.now()),
      idlePollMs: 1_000,
      runAttempt: async (applicant) => {
        attemptTimes.push(Date.now());
        active.add(applicant.id);
        await new Promise<void>((resolve) => releases.set(applicant.id, resolve));
        active.delete(applicant.id);
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D" }], controller.signal);

    try {
      await vi.advanceTimersByTimeAsync(45_000);
      expect(attemptTimes.map((value) => value - attemptTimes[0]!)).toEqual([
        0, 15_000, 30_000, 45_000,
      ]);
      expect(active.size).toBe(4);
      controller.abort();
      for (const release of releases.values()) release();
      await running;
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a selected checkpoint stop as healthy and never disables the applicant", async () => {
    const controller = new AbortController();
    let disabled = 0;
    const routePool = pool(1);
    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      runAttempt: async () => {
        controller.abort();
        return { outcome: "STOPPED_AT_CHECKPOINT" };
      },
      disableApplicant: async () => {
        disabled += 1;
      },
    }).run([{ id: "A" }], controller.signal);

    expect(disabled).toBe(0);
    expect(result.remainingApplicantIds).toEqual(["A"]);
    expect(routePool.snapshot()[0]).toMatchObject({
      state: "AVAILABLE",
      failureCount: 0,
    });
  });

  it("requeues ACTION_REQUIRED after the cycle delay instead of stopping the batch", async () => {
    let now = 0;
    const routePool = pool(1, () => new Date(now));
    const attemptTimes: number[] = [];
    const runAttempt = vi.fn(async () => {
      attemptTimes.push(now);
      return {
        outcome: attemptTimes.length === 1
          ? "ACTION_REQUIRED" as const
          : "CONFIRMED" as const,
      };
    });
    const disableApplicant = vi.fn(async () => undefined);
    const sleep = vi.fn(async (milliseconds: number) => {
      now += milliseconds;
    });

    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 1_000,
      routePool,
      runAttempt,
      disableApplicant,
      sleep,
      clock: () => new Date(now),
    }).run([{ id: "A" }]);

    expect(result).toMatchObject({
      stopped: false,
      confirmedApplicantIds: ["A"],
      remainingApplicantIds: [],
    });
    expect(attemptTimes).toEqual([0, 1_000]);
    expect(disableApplicant).toHaveBeenCalledOnce();
    expect(routePool.snapshot()[0]).toMatchObject({
      state: "COOLDOWN",
      failureCount: 0,
    });
  });

  it("lets sibling workers finish when one applicant returns ACTION_REQUIRED", async () => {
    const routePool = pool(2);
    const attempts = new Map<string, number>();
    const disabled: string[] = [];

    const result = await new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 0,
      routePool,
      runAttempt: async ({ id }) => {
        const count = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, count);
        return {
          outcome: id === "A" && count === 1
            ? "ACTION_REQUIRED" as const
            : "CONFIRMED" as const,
        };
      },
      disableApplicant: async ({ id }) => {
        disabled.push(id);
      },
    }).run([{ id: "A" }, { id: "B" }]);

    expect(result).toMatchObject({
      stopped: false,
      confirmedApplicantIds: expect.arrayContaining(["A", "B"]),
      remainingApplicantIds: [],
    });
    expect(attempts.get("A")).toBe(2);
    expect(attempts.get("B")).toBe(1);
    expect(disabled.sort()).toEqual(["A", "B"]);
  });

  it("disables an applicant when an existing appointment is explicitly classified as terminal", async () => {
    const routePool = pool(1, () => new Date(0));
    const runAttempt = vi.fn(async () => ({
      outcome: "EXISTING_APPOINTMENT" as const,
      continueAfterConfirmation: false,
    }));
    const disableApplicant = vi.fn(async () => undefined);

    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      runAttempt,
      disableApplicant,
    }).run([{ id: "A" }]);

    expect(result).toMatchObject({
      stopped: false,
      confirmedApplicantIds: ["A"],
      remainingApplicantIds: [],
    });
    expect(runAttempt).toHaveBeenCalledOnce();
    expect(disableApplicant).toHaveBeenCalledOnce();
    expect(routePool.snapshot()[0]).toMatchObject({
      state: "COOLDOWN",
      failureCount: 0,
    });
  });

  it("pauses an existing-appointment result when authoritative date facts are missing", async () => {
    const routePool = pool(1, () => new Date(0));
    const runAttempt = vi.fn(async () => ({
      outcome: "EXISTING_APPOINTMENT" as const,
    }));
    const disableApplicant = vi.fn(async () => undefined);

    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      runAttempt,
      disableApplicant,
    }).run([{ id: "A" }]);

    expect(result).toMatchObject({
      stopped: false,
      confirmedApplicantIds: [],
      remainingApplicantIds: ["A"],
    });
    expect(runAttempt).toHaveBeenCalledOnce();
    expect(disableApplicant).not.toHaveBeenCalled();
  });

  it("skips the generic confirmed-disable path only for explicit continuation", async () => {
    const controller = new AbortController();
    const disableApplicant = vi.fn(async () => undefined);
    let attempts = 0;
    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      runAttempt: async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            outcome: "CONFIRMED" as const,
            continueAfterConfirmation: true,
          };
        }
        controller.abort();
        return { outcome: "STOPPED_AT_CHECKPOINT" as const };
      },
      disableApplicant,
      idlePollMs: 1,
    }).run([{ id: "A" }], controller.signal);

    expect(disableApplicant).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      confirmedApplicantIds: ["A"],
      remainingApplicantIds: ["A"],
    });
  });

  it("keeps the legacy confirmed-disable path when continuation is explicitly false", async () => {
    const disableApplicant = vi.fn(async () => undefined);
    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      runAttempt: async () => ({
        outcome: "CONFIRMED" as const,
        continueAfterConfirmation: false,
      }),
      disableApplicant,
    }).run([{ id: "A" }]);

    expect(disableApplicant).toHaveBeenCalledOnce();
    expect(result.remainingApplicantIds).toEqual([]);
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

  it("pauses after a failed disable without rerunning the confirmed applicant", async () => {
    const attempts: string[] = [];
    const disabled: string[] = [];
    const checkpoints: Array<{
      applicants: readonly { id: string; confirmationPending?: boolean }[];
    }> = [];
    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      runAttempt: async ({ id }) => {
        attempts.push(id);
        return { outcome: "CONFIRMED" };
      },
      disableApplicant: async ({ id }) => {
        if (id === "A") {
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
    expect(disabled).toEqual(["B"]);
    expect(result.confirmedApplicantIds).toEqual(["A", "B"]);
    expect(result.remainingApplicantIds).toEqual(["A"]);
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

  it("saves the current province target and its cooldown when stopped", async () => {
    const controller = new AbortController();
    const checkpoints: Array<{
      applicants: readonly {
        targetIndex?: number;
        targetEligibleAt?: readonly number[];
        nextEligibleAt: number;
      }[];
    }> = [];
    const applicant = {
      id: "A",
      targetIndex: 0,
      targetEligibleAt: [0, 0],
    };
    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      runAttempt: async (current) => {
        current.targetIndex = 1;
        (current.targetEligibleAt as number[])[1] = 9_000;
        controller.abort();
        return { outcome: "NO_SLOTS", nextEligibleAt: 9_000 };
      },
      disableApplicant: async () => undefined,
      checkpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
    }).run([applicant], controller.signal);

    expect(checkpoints.at(-1)?.applicants[0]).toMatchObject({
      targetIndex: 1,
      targetEligibleAt: [0, 9_000],
      nextEligibleAt: 9_000,
    });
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

  it("cools a completed route and waits the configured switch delay before the next route", async () => {
    const controller = new AbortController();
    let now = 0;
    const routePool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes(["http://proxy-one.test", "http://proxy-two.test"], {
        includeDirect: false,
      }),
      {
        cooldownMs: 120_000,
        clock: () => new Date(now),
        leaseIdFactory: (() => {
          let sequence = 0;
          return () => `lease-${++sequence}`;
        })(),
      },
    );
    const attemptedRoutes: string[] = [];

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 15_000,
      routePool,
      clock: () => new Date(now),
      idlePollMs: 15_000,
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
      runAttempt: async (_applicant, lease) => {
        attemptedRoutes.push(lease.route.id);
        if (attemptedRoutes.length === 1) return { outcome: "PAGE_REJECTED" };
        controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }], controller.signal);

    expect(attemptedRoutes).toEqual(["PROXY_1", "PROXY_2"]);
    expect(now).toBe(15_000);
    expect(routePool.snapshot()[0]).toMatchObject({
      id: "PROXY_1",
      state: "COOLDOWN",
      failureCount: 1,
    });
  });

  it("retries the same applicant after its NIE is shadow banned", async () => {
    let attempts = 0;
    const runAttempt = vi.fn(async () => {
      attempts += 1;
      return attempts === 1
        ? {
          outcome: "SHADOW_BAN" as const,
          shadowBanEvidence: {
            operationCode: "DB409224979CCEB4E5A7524F6AFC3CEFmol1",
            occurredAt: "26/08/2026 22:19:17",
          },
        }
        : { outcome: "CONFIRMED" as const };
    });
    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      runAttempt,
      disableApplicant: vi.fn(async () => undefined),
    }).run([{ id: "A" }]);

    expect(runAttempt).toHaveBeenCalledTimes(2);
    expect(result.confirmedApplicantIds).toEqual(["A"]);
    expect(result.remainingApplicantIds).toEqual([]);
  });

  it("halts an applicant after a shadow ban when atomic identity rotation fails while preserving its evidence event", async () => {
    const controller = new AbortController();
    const events: Array<{ outcome?: string; shadowBanEvidence?: unknown }> = [];
    let attempts = 0;

    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      runAttempt: async () => {
        attempts += 1;
        if (attempts === 2) controller.abort();
        return {
          outcome: "SHADOW_BAN" as const,
          haltApplicant: true,
          shadowBanRotationFailed: true,
          shadowBanEvidence: {
            operationCode: "DB409224979CCEB4E5A7524F6AFC3CEFmol1",
            occurredAt: "26/08/2026 22:19:17",
          },
        };
      },
      disableApplicant: vi.fn(async () => undefined),
      event: (event) => events.push(event),
    }).run([{ id: "A" }], controller.signal);

    expect(attempts).toBe(1);
    expect(result.remainingApplicantIds).toEqual(["A"]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "ATTEMPT_FINISHED",
      outcome: "SHADOW_BAN",
      shadowBanEvidence: {
        operationCode: "DB409224979CCEB4E5A7524F6AFC3CEFmol1",
        occurredAt: "26/08/2026 22:19:17",
      },
      shadowBanRotationFailed: true,
    }));
  });
});

function pool(count: number, clock?: () => Date): LiveNetworkRoutePool {
  const routes = createLiveNetworkRoutes(
    Array.from({ length: Math.max(0, count - 1) }, (_, index) =>
      `http://proxy-${index}.test:8080`
    ),
    { includeDirect: true },
  );
  let lease = 0;
  return new LiveNetworkRoutePool(routes, {
    cooldownMs: 1,
    ...(clock === undefined ? {} : { clock }),
    leaseIdFactory: () => `lease-${++lease}`,
  });
}
