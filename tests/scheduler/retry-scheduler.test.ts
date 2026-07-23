import { describe, expect, it } from "vitest";

import {
  BackoffPolicy,
  InMemoryScheduleStore,
  RetryScheduler,
} from "../../src/scheduler/retry-scheduler.js";

describe("BackoffPolicy", () => {
  it("never schedules the first or later retries before five minutes", () => {
    const policy = new BackoffPolicy({ random: () => 0 });
    expect(policy.delayMs(0)).toBeGreaterThanOrEqual(300_000);
    expect(policy.delayMs(5)).toBeGreaterThanOrEqual(300_000);
  });

  it("honors Retry-After without violating minimum or maximum backoff", () => {
    const policy = new BackoffPolicy({ maxDelayMs: 3_600_000, random: () => 0.5 });
    expect(policy.delayMs(0, 10_000)).toBe(300_000);
    expect(policy.delayMs(0, 900_000)).toBe(900_000);
    expect(policy.delayMs(0, 9_000_000)).toBe(3_600_000);
  });
});

describe("RetryScheduler", () => {
  it("creates a fresh run identity without carrying browser/session state", async () => {
    const store = new InMemoryScheduleStore();
    const scheduler = new RetryScheduler(store, {
      clock: () => new Date("2026-07-20T10:00:00Z"),
      idFactory: () => "new-run-id",
      backoff: new BackoffPolicy({ random: () => 0.5 }),
    });

    const scheduled = await scheduler.scheduleNoSlots({
      caseId: "case-a",
      target: "asturias:toma-huellas",
      consecutiveNoSlots: 0,
    });

    expect(scheduled).toEqual({
      caseId: "case-a",
      target: "asturias:toma-huellas",
      runId: "new-run-id",
      nextRunAt: "2026-07-20T10:05:00.000Z",
      reason: "NO_SLOTS",
    });
    expect(scheduled).not.toHaveProperty("cookie");
    expect(scheduled).not.toHaveProperty("token");
    expect(scheduled).not.toHaveProperty("slot");
  });

  it("does not share a query result between cases", async () => {
    const store = new InMemoryScheduleStore();
    let nextId = 0;
    const scheduler = new RetryScheduler(store, {
      clock: () => new Date("2026-07-20T10:00:00Z"),
      idFactory: () => `run-${++nextId}`,
      backoff: new BackoffPolicy({ random: () => 0.5 }),
    });
    await scheduler.scheduleNoSlots({
      caseId: "case-a",
      target: "barcelona:toma-huellas",
      consecutiveNoSlots: 1,
    });
    await scheduler.scheduleNoSlots({
      caseId: "case-b",
      target: "barcelona:toma-huellas",
      consecutiveNoSlots: 1,
    });
    expect((await store.list()).map(({ caseId }) => caseId)).toEqual([
      "case-a",
      "case-b",
    ]);
  });
});
