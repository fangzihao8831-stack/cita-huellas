import { describe, expect, it, vi } from "vitest";

import {
  BatchAttemptCleanupFailure,
  FatalBatchAttemptError,
  LiveBatchCoordinator,
} from "../../src/batch/live-batch-coordinator.js";
import { AdsPowerProfileCapacityError } from "../../src/browser/persistence/persistent-profile-registry.js";
import { LiveNetworkRoutePool, createLiveNetworkRoutes } from "../../src/network/index.js";

describe("LiveBatchCoordinator", () => {
  it.each([false, true])("both workers finish when reporting fails (async=%s)", async (asyncFailure) => {
    const workers = new Set<number>();
    const disabled = vi.fn(async () => undefined);
    const result = await new LiveBatchCoordinator({
      threads: 2, cycleDelayMs: 0, routePool: pool(2),
      event: () => {
        if (asyncFailure) return Promise.reject(new Error("OUTPUT_CLOSED"));
        throw new Error("OUTPUT_CLOSED");
      },
      runAttempt: async (_applicant, _route, _signal, { workerId }) => {
        workers.add(workerId);
        return { outcome: "CONFIRMED" };
      },
      disableApplicant: disabled,
    }).run([{ id: "A" }, { id: "B" }]);
    expect(workers).toEqual(new Set([1, 2]));
    expect(disabled).toHaveBeenCalledTimes(2);
    expect(result.confirmedApplicantIds).toHaveLength(2);
  });
  it("cancels a peer's journal retry when confirmation persistence is fatal", async () => {
    const controller = new AbortController();
    const fatal = new FatalBatchAttemptError("CONFIRMATION_STATUS_PERSIST_FAILED");
    let peerReady!: () => void;
    const peerStarted = new Promise<void>((resolve) => { peerReady = resolve; });
    let writeRetry!: () => void;
    const retryStarted = new Promise<void>((resolve) => { writeRetry = resolve; });
    const routes = new LiveNetworkRoutePool(createLiveNetworkRoutes(["http://peer.test:8080"]), {
      persistenceSignal: controller.signal,
      onStateChange: (snapshots) => {
        if (snapshots.some(({ failureCount }) => failureCount > 0)) {
          throw Object.assign(new Error("locked"), { code: "EBUSY" });
        }
      },
      onPersistenceRetry: () => writeRetry(),
    });
    try {
      await expect(new LiveBatchCoordinator({
        threads: 2, cycleDelayMs: 0, idlePollMs: 1, routePool: routes,
        runAttempt: async (_applicant, _route, _signal, { workerId }) => {
          if (workerId === 1) {
            await peerStarted;
            return { outcome: "OTHER_FAILURE" };
          }
          peerReady();
          await retryStarted;
          throw fatal;
        },
        disableApplicant: async () => undefined,
      }).run([{ id: "A" }], controller.signal)).rejects.toBe(fatal);
    } finally {
      controller.abort();
    }
  });

  it("surfaces terminal journal errors after physical cleanup instead of looping", async () => {
    const failure = new Error("LIVE_NETWORK_ROUTE_OWNER_MISMATCH");
    const routes = new LiveNetworkRoutePool(createLiveNetworkRoutes([]), {
      onStateChange: (snapshots) => {
        if (snapshots.some((route) => route.failureCount > 0 && !route.cleanupUncertain)) throw failure;
      },
    });
    const cleanup = vi.fn(async () => undefined);
    await expect(new LiveBatchCoordinator({
      threads: 1, cycleDelayMs: 0, routePool: routes,
      runAttempt: async () => { throw new BatchAttemptCleanupFailure({ outcome: "OTHER_FAILURE" }, new Error("CLOSE_BUSY")); },
      retryWorkerCleanup: cleanup,
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }])).rejects.toBe(failure);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(routes.snapshot()[0]?.cleanupUncertain).toBe(true);
  });
  it("keeps one route lease while rotating NO_SLOTS applicants through one worker", async () => {
    const leaseIds = ["lease-a", "lease-b"];
    const order: string[] = [];
    const routePool = pool(1, undefined, () => leaseIds.shift() ?? "lease-last");
    const controller = new AbortController();
    const observedLeaseIds: string[] = [];

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      sleep: async () => undefined,
      runAttempt: async ({ id }, lease) => {
        order.push(id);
        observedLeaseIds.push(lease.leaseId);
        if (id === "B") controller.abort();
        return { outcome: id === "A" ? "NO_SLOTS" : "CONFIRMED" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }, { id: "B" }], controller.signal);

    expect(order).toEqual(["A", "B"]);
    expect(observedLeaseIds).toEqual(["lease-a", "lease-a"]);
    expect(routePool.snapshot()[0]).toMatchObject({ failureCount: 0 });
  });

  it("fairly reaches later applicants when earlier applicants repeatedly have no slots", async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const coordinator = new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      sleep: async () => undefined,
      runAttempt: async ({ id }) => {
        order.push(id);
        if (id === "C") controller.abort();
        return { outcome: id === "C" ? "CONFIRMED" : "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    });

    await coordinator.run([{ id: "A" }, { id: "B" }, { id: "C" }], controller.signal);

    expect(order).toEqual(["A", "B", "C"]);
  });

  it("provides the stable worker id to each browser attempt", async () => {
    const contexts: unknown[] = [];
    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool: pool(1),
      runAttempt: async (_applicant, _route, _signal, context) => {
        contexts.push(context);
        return { outcome: "CONFIRMED" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }]);

    expect(contexts).toEqual([{ workerId: 1 }]);
  });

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
      sleep: async () => undefined,
    });
    await coordinator.run([{ id: "A" }, { id: "B" }, { id: "C" }], controller.signal);
    expect(peak).toBe(2);
    expect(new Set(order.slice(0, 3))).toEqual(new Set(["A", "B", "C"]));
  });

  it("assigns distinct stable worker IDs when three workers start together", async () => {
    const controller = new AbortController();
    const workerIds: number[] = [];
    await new LiveBatchCoordinator({
      threads: 3,
      cycleDelayMs: 0,
      routePool: pool(3),
      runAttempt: async (_applicant, _route, _signal, context) => {
        workerIds.push(context.workerId);
        if (workerIds.length === 3) controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
      idlePollMs: 1,
      sleep: async () => undefined,
    }).run([{ id: "A" }, { id: "B" }, { id: "C" }], controller.signal);

    expect(workerIds.sort()).toEqual([1, 2, 3]);
  });

  it("runs all five workers for one enabled applicant", async () => {
    const controller = new AbortController();
    const workers = new Set<number>();

    await new LiveBatchCoordinator({
      threads: 5,
      cycleDelayMs: 0,
      routePool: pool(5),
      runAttempt: async ({ id }, _route, _signal, { workerId }) => {
        expect(id).toBe("A");
        workers.add(workerId);
        if (workers.size === 5) controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }], controller.signal);

    expect([...workers].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("advances one global round-robin cursor across five workers", async () => {
    const controller = new AbortController();
    const assigned: string[] = [];

    await new LiveBatchCoordinator({
      threads: 5,
      cycleDelayMs: 0,
      routePool: pool(5),
      runAttempt: async ({ id }) => {
        assigned.push(id);
        if (assigned.length === 5) controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }, { id: "B" }, { id: "C" }], controller.signal);

    expect(assigned).toEqual(["A", "B", "C", "A", "B"]);
  });

  it("does not reassign or disable an applicant again while its first confirmation is pending", async () => {
    const controller = new AbortController();
    let attempts = 0;
    let disableCalls = 0;
    let checkpointCalls = 0;
    let releaseSecondAttempt!: () => void;
    let releaseDisable!: () => void;
    let markDisableStarted!: () => void;
    let markPeerCheckpointed!: () => void;
    const secondAttempt = new Promise<void>((resolve) => { releaseSecondAttempt = resolve; });
    const disableStarted = new Promise<void>((resolve) => { markDisableStarted = resolve; });
    const peerCheckpointed = new Promise<void>((resolve) => { markPeerCheckpointed = resolve; });

    const running = new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 0,
      routePool: pool(2),
      idlePollMs: 1,
      sleep: async () => new Promise<void>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
      }),
      runAttempt: async () => {
        attempts += 1;
        if (attempts === 2) await secondAttempt;
        return { outcome: "CONFIRMED" };
      },
      disableApplicant: async () => {
        disableCalls += 1;
        markDisableStarted();
        await new Promise<void>((resolve) => { releaseDisable = resolve; });
      },
      checkpoint: async () => {
        checkpointCalls += 1;
        if (checkpointCalls === 3) markPeerCheckpointed();
      },
    }).run([{ id: "A" }], controller.signal);

    await disableStarted;
    releaseSecondAttempt();
    await peerCheckpointed;

    expect(attempts).toBe(2);
    expect(disableCalls).toBe(1);

    releaseDisable();
    controller.abort();
    await running;
  });

  it("cools a stale NO_SLOTS peer before it starts another applicant", async () => {
    const controller = new AbortController();
    let now = 0;
    const starts: Array<readonly [number, string, number]> = [];
    const releasedRoutes: string[] = [];
    let releaseStaleAttempt!: () => void;
    let releaseCooldown!: () => void;
    let markDisabled!: () => void;
    let markCooldownStarted!: () => void;
    const staleAttempt = new Promise<void>((resolve) => { releaseStaleAttempt = resolve; });
    const disabled = new Promise<void>((resolve) => { markDisabled = resolve; });
    const cooldownStarted = new Promise<void>((resolve) => { markCooldownStarted = resolve; });
    const routePool = pool(3, () => new Date(now));

    const running = new LiveBatchCoordinator({
      threads: 3,
      cycleDelayMs: 0,
      noSlotsRetrySeconds: 60,
      routePool,
      clock: () => new Date(now),
      sleep: async (milliseconds) => {
        if (milliseconds !== 60_000) return;
        markCooldownStarted();
        await new Promise<void>((resolve) => { releaseCooldown = resolve; });
        now += milliseconds;
      },
      beforeRouteRelease: async (_workerId, lease) => {
        releasedRoutes.push(lease.route.id);
      },
      runAttempt: async ({ id }, _route, signal, { workerId }) => {
        starts.push([workerId, id, now]);
        if (id === "A" && workerId === 3) {
          await staleAttempt;
          return { outcome: "NO_SLOTS" };
        }
        if (id === "A") return { outcome: "CONFIRMED" };
        if (workerId === 3) {
          controller.abort();
          return { outcome: "NO_SLOTS" };
        }
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { outcome: "STOPPED_AT_CHECKPOINT" };
      },
      disableApplicant: async () => { markDisabled(); },
    }).run([{ id: "A" }, { id: "B" }], controller.signal);

    await disabled;
    releaseStaleAttempt();
    await cooldownStarted;

    expect(releasedRoutes).toEqual([]);
    expect(routePool.snapshot().some(({ state }) => state === "IN_USE")).toBe(true);

    releaseCooldown();
    await running;

    expect(starts).toContainEqual([3, "B", 60_000]);
  });

  it("fairly restores a checkpoint-pending disable among runnable applicants", async () => {
    const controller = new AbortController();
    let now = 0;
    const attempts: string[] = [];
    const disabled: string[] = [];

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      noSlotsRetrySeconds: 60,
      routePool: pool(1, () => new Date(now)),
      clock: () => new Date(now),
      sleep: async (milliseconds) => { now += milliseconds; },
      runAttempt: async ({ id }) => {
        attempts.push(id);
        if (attempts.length === 4) controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async ({ id }) => {
        disabled.push(id);
        controller.abort();
      },
    }).run([
      { id: "A", queueSequence: 0 },
      { id: "B", queueSequence: 1 },
      { id: "P", queueSequence: 2, confirmationPending: true },
    ], controller.signal);

    expect(attempts).toEqual(["A", "B"]);
    expect(disabled).toEqual(["P"]);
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
        return {
          outcome: attemptTimes.length === 1 ? "PAGE_REJECTED" : "NO_SLOTS",
        };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }, { id: "B" }], controller.signal);

    expect(attemptTimes).toEqual([0, 15_000]);
  });

  it("releases a fresh reservation when the start gate clock fails", async () => {
    const primary = new Error("START_GATE_CLOCK_FAILED");
    const cleanup = new Error("FRESH_RESERVATION_CLEANUP_FAILED");
    let clockCalls = 0;
    const routePool = pool(1);
    const beforeRouteRelease = vi.fn(async () => { throw cleanup; });

    await expect(new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 15_000,
      routePool,
      clock: () => {
        clockCalls += 1;
        if (clockCalls === 1) return new Date(0);
        throw primary;
      },
      beforeRouteRelease,
      runAttempt: vi.fn(async () => ({ outcome: "NO_SLOTS" as const })),
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }])).rejects.toBe(primary);

    expect(beforeRouteRelease).toHaveBeenCalledOnce();
    expect(routePool.snapshot()[0]).toMatchObject({
      state: "AVAILABLE",
      cooldownUntil: null,
    });
    expect((primary as Error & { readonly cleanupCause?: unknown }).cleanupCause)
      .toBe(cleanup);
  });

  it("releases a fresh reservation when the start gate sleep fails", async () => {
    const primary = new Error("START_GATE_SLEEP_FAILED");
    const routePool = pool(2);
    const beforeRouteRelease = vi.fn(async () => undefined);
    const sleep = vi.fn(async () => { throw primary; });
    const controller = new AbortController();

    await expect(new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 15_000,
      routePool,
      sleep,
      beforeRouteRelease,
      runAttempt: async () => ({ outcome: "STOPPED_AT_CHECKPOINT" as const }),
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }, { id: "B" }], controller.signal)).rejects.toBe(primary);

    expect(sleep).toHaveBeenCalled();
    expect(beforeRouteRelease).toHaveBeenCalled();
    expect(routePool.snapshot().every(({ state }) => state === "AVAILABLE")).toBe(true);
  });

  it("continues the attempt and releases its reservation when event logging throws", async () => {
    const controller = new AbortController();
    const primary = new Error("ATTEMPT_STARTED_EVENT_FAILED");
    const routePool = pool(1);
    const beforeRouteRelease = vi.fn(async () => undefined);
    const runAttempt = vi.fn(async () => {
      controller.abort();
      return { outcome: "NO_SLOTS" as const };
    });

    await expect(new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      beforeRouteRelease,
      event: (event) => {
        if (event.type === "ATTEMPT_STARTED") throw primary;
      },
      runAttempt,
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }], controller.signal)).resolves.toMatchObject({ stopped: true });

    expect(runAttempt).toHaveBeenCalledOnce();
    expect(beforeRouteRelease).toHaveBeenCalledOnce();
    expect(routePool.snapshot()[0]).toMatchObject({
      state: "AVAILABLE",
      cooldownUntil: null,
    });
  });

  it("parks the whole resident worker for sixty seconds after NO_SLOTS", async () => {
    const controller = new AbortController();
    let now = 0;
    const starts: Array<readonly [number, string, number]> = [];

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 15_000,
      noSlotsRetrySeconds: 60,
      routePool: pool(1, () => new Date(now)),
      clock: () => new Date(now),
      sleep: async (milliseconds) => { now += milliseconds; },
      runAttempt: async ({ id }, _route, _signal, { workerId }) => {
        starts.push([workerId, id, now]);
        if (starts.length === 2) controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }, { id: "B" }], controller.signal);

    expect(starts).toEqual([[1, "A", 0], [1, "B", 60_000]]);
  });

  it("rotates the resident worker only after its NO_SLOTS cooldown", async () => {
    const controller = new AbortController();
    let now = 0;
    const attemptTimes: Array<readonly [string, number]> = [];
    const coordinator = new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 15_000,
      routePool: pool(1, () => new Date(now)),
      clock: () => new Date(now),
      idlePollMs: 60_000,
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
      runAttempt: async ({ id }) => {
        attemptTimes.push([id, now]);
        if (id === "A" && attemptTimes.filter(([candidate]) => candidate === "A").length === 2) {
          controller.abort();
        }
        return id === "A" && attemptTimes.filter(([candidate]) => candidate === "A").length === 1
          ? { outcome: "NO_SLOTS" as const, nextEligibleAt: 9_000 }
          : { outcome: "CONFIRMED" as const };
      },
      disableApplicant: async () => undefined,
    });

    await coordinator.run([{ id: "A" }, { id: "B" }], controller.signal);

    expect(attemptTimes).toEqual([["A", 0], ["B", 60_000], ["A", 60_001]]);
  });

  it("closes a resident slot before releasing its route on abort", async () => {
    const controller = new AbortController();
    const routePool = pool(1);
    let routeStateAtClose: string | undefined;

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      beforeRouteRelease: async () => {
        routeStateAtClose = routePool.snapshot()[0]?.state;
      },
      runAttempt: async () => {
        controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }], controller.signal);

    expect(routeStateAtClose).toBe("IN_USE");
    expect(routePool.snapshot()[0]?.state).toBe("AVAILABLE");
  });

  it("aborts an active NO_SLOTS cooldown without leaking its listener or late sleep rejection", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    const routePool = pool(1);
    let resolveCooldownStarted!: () => void;
    let rejectSleep!: (reason: unknown) => void;
    const cooldownStarted = new Promise<void>((resolve) => { resolveCooldownStarted = resolve; });
    const added = new Map<AbortSignal, number>();
    const removed = new Map<AbortSignal, number>();
    const addEventListener = AbortSignal.prototype.addEventListener;
    const removeEventListener = AbortSignal.prototype.removeEventListener;
    const addSpy = vi.spyOn(AbortSignal.prototype, "addEventListener")
      .mockImplementation(function (this: AbortSignal, ...args) {
        added.set(this, (added.get(this) ?? 0) + 1);
        addEventListener.call(this, ...args);
      });
    const removeSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener")
      .mockImplementation(function (this: AbortSignal, ...args) {
        removed.set(this, (removed.get(this) ?? 0) + 1);
        removeEventListener.call(this, ...args);
      });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    try {
      const running = new LiveBatchCoordinator({
        threads: 1,
        cycleDelayMs: 0,
        noSlotsRetrySeconds: 60,
        routePool,
        sleep: async () => new Promise<void>((_resolve, reject) => {
          rejectSleep = reject;
          resolveCooldownStarted();
        }),
        beforeRouteRelease: async () => {
          events.push(routePool.snapshot()[0]!.state);
        },
        runAttempt: async () => ({ outcome: "NO_SLOTS" }),
        disableApplicant: async () => undefined,
      }).run([{ id: "A" }], controller.signal);

      await cooldownStarted;
      expect(events).toEqual([]);
      expect(routePool.snapshot()[0]!.state).toBe("IN_USE");

      controller.abort();
      await running;
      rejectSleep(new Error("LATE_COOLDOWN_SLEEP_FAILURE"));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(events).toEqual(["IN_USE"]);
      expect(routePool.snapshot()[0]!.state).toBe("AVAILABLE");
      expect([...added.values()].reduce((total, count) => total + count, 0))
        .toBe([...removed.values()].reduce((total, count) => total + count, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("does not release a route when resident slot cleanup is unproven", async () => {
    const controller = new AbortController();
    const routePool = pool(1);

    await expect(new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      beforeRouteRelease: async () => {
        throw new Error("SLOT_CLOSE_UNPROVEN");
      },
      runAttempt: async () => {
        controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }], controller.signal)).resolves.toMatchObject({ stopped: true });

    expect(routePool.snapshot()[0]).toMatchObject({
      state: "IN_USE",
      cleanupUncertain: true,
    });
  });

  it("freezes only the worker whose cleanup is uncertain while its peer keeps working, then returns it to the queue", async () => {
    const controller = new AbortController();
    const routePool = pool(2);
    const events: string[] = [];
    let cleanupAttempts = 0;
    let releasePeer!: () => void;
    const peerMayRun = new Promise<void>((resolve) => { releasePeer = resolve; });
    let releaseRecovery!: () => void;
    const recoveryMayFinish = new Promise<void>((resolve) => { releaseRecovery = resolve; });
    const attempts: Array<readonly [number, string]> = [];

    await new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 0,
      cleanupRetryDelayMs: 1,
      routePool,
      runAttempt: async ({ id }, _lease, _signal, { workerId }) => {
        attempts.push([workerId, id]);
        if (workerId === 1 && attempts.filter(([worker]) => worker === 1).length === 1) {
          return await Promise.reject(new BatchAttemptCleanupFailure(
            { outcome: "OTHER_FAILURE" },
            new Error("ADSPOWER_API_REMOTE_ERROR"),
          ));
        }
        if (workerId === 2) {
          await peerMayRun;
          releaseRecovery();
          return { outcome: "NO_SLOTS" };
        }
        controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      retryWorkerCleanup: async ({ workerId }) => {
        expect(workerId).toBe(1);
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) {
          releasePeer();
          throw new Error("ADSPOWER_API_REMOTE_ERROR");
        }
        await recoveryMayFinish;
      },
      disableApplicant: async () => undefined,
      sleep: async () => undefined,
      event: ({ type, workerId }) => events.push(`${type}:${workerId}`),
    }).run([{ id: "A" }, { id: "B" }], controller.signal);

    expect(cleanupAttempts).toBe(2);
    expect(attempts).toContainEqual([2, "B"]);
    expect(attempts.filter(([worker]) => worker === 1)).toHaveLength(2);
    expect(events).toContain("WORKER_CLEANUP_RETRY:1");
    expect(events).toContain("WORKER_CLEANUP_RECOVERED:1");
    expect(routePool.snapshot().some(({ cleanupUncertain }) => cleanupUncertain === true)).toBe(false);
  });

  it("keeps one worker alive through repeated cleanup retries and resumes it without a batch fatal", async () => {
    const controller = new AbortController();
    const routePool = pool(1);
    const events: string[] = [];
    let runCount = 0;
    let cleanupAttempts = 0;

    await expect(new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      cleanupRetryDelayMs: 1,
      routePool,
      runAttempt: async () => {
        runCount += 1;
        if (runCount === 1) {
          throw new BatchAttemptCleanupFailure(
            { outcome: "ACTION_REQUIRED", haltApplicant: true },
            new Error("ADSPOWER_API_REMOTE_ERROR"),
          );
        }
        controller.abort();
        return { outcome: "NO_SLOTS" };
      },
      retryWorkerCleanup: async () => {
        cleanupAttempts += 1;
        if (cleanupAttempts < 3) throw new Error("ADSPOWER_API_REMOTE_ERROR");
      },
      disableApplicant: async () => undefined,
      sleep: async () => undefined,
      event: ({ type }) => events.push(type),
    }).run([{ id: "A" }, { id: "B" }], controller.signal)).resolves.toMatchObject({
      stopped: true,
    });

    expect(cleanupAttempts).toBe(3);
    expect(runCount).toBe(2);
    expect(events.filter((type) => type === "WORKER_CLEANUP_RETRY")).toHaveLength(2);
    expect(events).toContain("WORKER_CLEANUP_RECOVERED");
  });

  it("keeps SMS-only cleanup failures out of route owner uncertainty", async () => {
    const controller = new AbortController();
    const routePool = pool(1);
    const events: Array<{ readonly cleanupUncertain?: boolean; readonly cleanupFailure?: string }> = [];
    const failure = new BatchAttemptCleanupFailure(
      { outcome: "SHADOW_BAN", cleanupFailure: "SMS_PENDING_CLEANUP_FAILED" },
      new Error("SMS_PENDING_CLEANUP_FAILED"),
    );
    Object.defineProperty(failure, "routeCleanupUncertain", {
      value: false,
      configurable: true,
    });

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      runAttempt: async () => {
        controller.abort();
        throw failure;
      },
      disableApplicant: async () => undefined,
      event: (event) => {
        if (event.type === "ATTEMPT_FINISHED") {
          events.push({
            ...(event.cleanupUncertain === undefined
              ? {}
              : { cleanupUncertain: event.cleanupUncertain }),
            ...(event.cleanupFailure === undefined
              ? {}
              : { cleanupFailure: event.cleanupFailure }),
          });
        }
      },
    }).run([{ id: "A" }], controller.signal);

    expect(routePool.snapshot()[0]).toMatchObject({
      state: "COOLDOWN",
    });
    expect(routePool.snapshot()[0]).not.toHaveProperty("cleanupUncertain");
    expect(events).toEqual([{
      cleanupFailure: "SMS_PENDING_CLEANUP_FAILED",
    }]);
  });

  it("preserves a primary fatal when held-route cleanup also fails", async () => {
    const primary = new FatalBatchAttemptError("RESIDENT_BROWSER_OPEN_FAILED");
    const cleanup = new Error("SLOT_CLOSE_UNPROVEN");
    const routePool = pool(1);

    await expect(new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      beforeRouteRelease: async () => { throw cleanup; },
      runAttempt: async () => { throw primary; },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }])).rejects.toBe(primary);

    expect((primary as Error & { readonly cleanupCause?: unknown }).cleanupCause)
      .toBe(cleanup);
    expect(routePool.snapshot()[0]?.state).toBe("IN_USE");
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

  it("marks a profile-in-use attempt without increasing the route failure count", async () => {
    const controller = new AbortController();
    let attempts = 0;
    const routePool = pool(1);
    const result = await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      runAttempt: async () => {
        attempts += 1;
        controller.abort();
        return { outcome: "PROFILE_IN_USE" as const };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }], controller.signal);

    expect(attempts).toBe(1);
    expect(result.remainingApplicantIds).toEqual(["A"]);
    expect(routePool.snapshot()[0]).toMatchObject({
      state: "AVAILABLE",
      failureCount: 0,
    });
  });

  it("holds a route while a keep-open owner is retained and closes it before release", async () => {
    const controller = new AbortController();
    const routePool = pool(1);
    let routeStateAtClose: string | undefined;

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      beforeRouteRelease: async () => {
        routeStateAtClose = routePool.snapshot()[0]?.state;
      },
      runAttempt: async () => {
        controller.abort();
        return {
          outcome: "STOPPED_AT_CHECKPOINT",
          holdRouteLease: true,
        };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }], controller.signal);

    expect(routeStateAtClose).toBe("IN_USE");
    expect(routePool.snapshot()[0]?.state).toBe("AVAILABLE");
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
      noSlotsRetrySeconds: 1,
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
      clock: () => new Date(0),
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
      nextEligibleAt: 0,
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

  it("aborts every peer for AdsPower capacity exhaustion and rethrows the original fatal", async () => {
    const fatal = new AdsPowerProfileCapacityError();
    let peerFinally = 0;
    const coordinator = new LiveBatchCoordinator({
      threads: 2,
      cycleDelayMs: 0,
      routePool: pool(2),
      runAttempt: async ({ id }, _route, signal) => {
        if (id === "A") {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw fatal;
        }
        try {
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return { outcome: "OTHER_FAILURE" as const };
        } finally {
          peerFinally += 1;
        }
      },
      disableApplicant: async () => undefined,
      idlePollMs: 1,
      sleep: async () => undefined,
    });

    await expect(coordinator.run([{ id: "A" }, { id: "B" }])).rejects.toBe(fatal);
    expect(peerFinally).toBe(1);
  });

  it("does not penalize a route when AdsPower capacity stops the batch", async () => {
    const fatal = new AdsPowerProfileCapacityError();
    const routePool = pool(1);
    const coordinator = new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      runAttempt: async () => { throw fatal; },
      disableApplicant: async () => undefined,
    });

    await expect(coordinator.run([{ id: "A" }])).rejects.toBe(fatal);
    expect(routePool.snapshot()[0]).toMatchObject({
      state: "AVAILABLE",
      failureCount: 0,
      cooldownUntil: null,
    });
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

  it("puts a shadow-banned route into ordinary cooldown instead of treating it as success", async () => {
    const now = Date.parse("2026-09-04T10:00:00.000Z");
    const controller = new AbortController();
    const routePool = new LiveNetworkRoutePool(
      createLiveNetworkRoutes([], { includeDirect: true }),
      {
        clock: () => new Date(now),
        cooldownMs: 900_000,
        leaseIdFactory: () => "shadow-ban-lease",
      },
    );

    await new LiveBatchCoordinator({
      threads: 1,
      cycleDelayMs: 0,
      routePool,
      runAttempt: async () => {
        controller.abort();
        return { outcome: "SHADOW_BAN" as const };
      },
      disableApplicant: async () => undefined,
    }).run([{ id: "A" }], controller.signal);

    expect(routePool.snapshot()[0]).toMatchObject({
      state: "COOLDOWN",
      cooldownUntil: "2026-09-04T10:15:00.000Z",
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

function pool(
  count: number,
  clock?: () => Date,
  leaseIdFactory?: () => string,
): LiveNetworkRoutePool {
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
    leaseIdFactory: leaseIdFactory ?? (() => `lease-${++lease}`),
  });
}
