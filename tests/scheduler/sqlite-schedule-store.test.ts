import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  RunOutcome,
  RunStatus,
  createBookingCase,
  createBookingRun,
} from "../../src/domain/index.js";
import {
  LeaseLostError,
  SqliteLeaseRepository,
  type Lease,
} from "../../src/lease/index.js";
import {
  BackoffPolicy,
  ScheduleClaimLostError,
  SqliteScheduleStore,
  selectDueFairly,
  type ScheduledRun,
} from "../../src/scheduler/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../../src/storage/index.js";

const NOW_ISO = "2026-07-20T10:00:00.000Z";
const NOW = Date.parse(NOW_ISO);
const DUE_ISO = "2026-07-20T10:05:00.000Z";

const run = (overrides: Partial<ScheduledRun> = {}): ScheduledRun => ({
  caseId: "case-1",
  target: "asturias:toma-huellas",
  runId: "run-1",
  nextRunAt: DUE_ISO,
  reason: "NO_SLOTS",
  ...overrides,
});

async function databasePath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "cita-schedule-")), "queue.sqlite");
}

function stateCase(caseId: string) {
  return createBookingCase({
    caseId,
    documentType: "NIE",
    documentNumber: "TEST-DOCUMENT",
    fullName: "TEST PERSON",
    nationality: "ES",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "POLICÍA – TOMA DE HUELLAS",
    acceptableOffices: [],
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord: null,
    status: BookingCaseStatus.IN_PROGRESS,
    nextRunAt: null,
    now: NOW_ISO,
  });
}

async function setupState(options: {
  readonly caseId?: string;
  readonly runId?: string;
  readonly workerId?: string;
  readonly nextRunId?: string;
} = {}) {
  const path = await databasePath();
  const key = randomBytes(32);
  const caseId = options.caseId ?? "private-case-for-atomic-schedule";
  const runId = options.runId ?? "run-current";
  const workerId = options.workerId ?? "worker-current";
  const nextRunId = options.nextRunId ?? "run-next";
  const leases = new SqliteLeaseRepository(path);
  const lease = await leases.acquire({
    bookingCaseId: caseId,
    runId,
    workerId,
    now: NOW,
    ttlMs: 900_000,
  });
  const cases = new SqliteBookingCaseRepository(path, key);
  const runs = new SqliteBookingRunRepository(path, key);
  await cases.insert(stateCase(caseId), lease, NOW + 1);
  await runs.insert(createBookingRun(runId, caseId, NOW_ISO), lease, NOW + 2);
  const scheduler = new SqliteScheduleStore(path, {
    encryptionKey: key,
    clock: () => new Date(NOW),
    idFactory: () => nextRunId,
    claimIdFactory: () => "claim-fixture",
    backoff: new BackoffPolicy({ random: () => 0.5 }),
  });
  return { path, key, caseId, runId, workerId, lease, leases, cases, runs, scheduler };
}

function scheduleInput(state: {
  readonly caseId: string;
  readonly runId: string;
  readonly workerId: string;
  readonly lease: Lease;
}) {
  return {
    caseId: state.caseId,
    target: "asturias:toma-huellas",
    consecutiveNoSlots: 0,
    currentRunId: state.runId,
    workerId: state.workerId,
    fence: state.lease,
  };
}

describe("SqliteScheduleStore atomic NO_SLOTS transition", () => {
  it("fails closed for invalid configuration and queue input", async () => {
    const path = await databasePath();
    expect(
      () => new SqliteScheduleStore(path, { encryptionKey: Buffer.alloc(31) }),
    ).toThrow(/32 bytes/i);
    const store = new SqliteScheduleStore(path, {
      encryptionKey: randomBytes(32),
    });
    await expect(store.put(run({ nextRunAt: "invalid" }))).rejects.toThrow(
      /nextRunAt/i,
    );
    await expect(
      store.put(run({ reason: "INVALID" as ScheduledRun["reason"] })),
    ).rejects.toThrow(/reason/i);
    await expect(store.put(run({ caseId: "" }))).rejects.toThrow(/caseId/i);
    store.close();
  });

  it("atomically updates run, case nextRunAt, and the encrypted queue", async () => {
    const state = await setupState();

    const scheduled = await state.scheduler.scheduleNoSlots(scheduleInput(state));

    expect(scheduled).toEqual({
      caseId: state.caseId,
      target: "asturias:toma-huellas",
      runId: "run-next",
      nextRunAt: DUE_ISO,
      reason: "NO_SLOTS",
    });
    expect(Date.parse(scheduled.nextRunAt) - NOW).toBeGreaterThanOrEqual(300_000);
    expect(await state.runs.get(state.runId)).toMatchObject({
      status: RunStatus.RETRY_SCHEDULED,
      outcome: RunOutcome.RETRY_SCHEDULED,
    });
    expect(await state.cases.get(state.caseId)).toMatchObject({
      status: BookingCaseStatus.WAITING_RETRY,
      nextRunAt: DUE_ISO,
    });
    expect(await state.scheduler.list()).toEqual([scheduled]);

    state.scheduler.close();
    state.runs.close();
    state.cases.close();
    state.leases.close();
    expect((await readFile(state.path)).toString("latin1")).not.toContain(
      state.caseId,
    );
  });

  it("rolls back both state records when queue insertion fails", async () => {
    const state = await setupState({ nextRunId: "run-collision" });
    await state.scheduler.put(
      run({
        caseId: state.caseId,
        runId: "run-collision",
        nextRunAt: "2026-07-20T09:00:00.000Z",
      }),
    );

    await expect(
      state.scheduler.scheduleNoSlots(scheduleInput(state)),
    ).rejects.toThrow();

    expect(await state.runs.get(state.runId)).toMatchObject({
      status: RunStatus.RUNNING,
      outcome: null,
      revision: 0,
    });
    expect(await state.cases.get(state.caseId)).toMatchObject({
      status: BookingCaseStatus.IN_PROGRESS,
      nextRunAt: null,
      revision: 0,
    });
    expect(await state.scheduler.list()).toHaveLength(1);
    state.scheduler.close();
    state.runs.close();
    state.cases.close();
    state.leases.close();
  });

  it("rejects a stale or wrong-worker fence without changing state", async () => {
    const state = await setupState();
    const wrongWorker = {
      ...scheduleInput(state),
      workerId: "worker-other",
      fence: { ...state.lease, workerId: "worker-other" },
    };

    await expect(state.scheduler.scheduleNoSlots(wrongWorker)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    expect((await state.runs.get(state.runId))?.status).toBe(RunStatus.RUNNING);
    expect((await state.cases.get(state.caseId))?.nextRunAt).toBeNull();
    expect(await state.scheduler.list()).toEqual([]);
    state.scheduler.close();
    state.runs.close();
    state.cases.close();
    state.leases.close();
  });

  it("rejects mismatched bindings, reused run ids, short backoff and invalid clocks", async () => {
    const mismatch = await setupState();
    await expect(
      mismatch.scheduler.scheduleNoSlots({
        ...scheduleInput(mismatch),
        workerId: "worker-other",
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    mismatch.scheduler.close();
    mismatch.runs.close();
    mismatch.cases.close();
    mismatch.leases.close();

    const collision = await setupState({ nextRunId: "run-current" });
    await expect(
      collision.scheduler.scheduleNoSlots(scheduleInput(collision)),
    ).rejects.toThrow(/distinct/i);
    collision.scheduler.close();
    collision.runs.close();
    collision.cases.close();
    collision.leases.close();

    const short = await setupState();
    short.scheduler.close();
    const shortScheduler = new SqliteScheduleStore(short.path, {
      encryptionKey: short.key,
      clock: () => new Date(NOW),
      idFactory: () => "short-delay-run",
      backoff: { delayMs: () => 1 } as unknown as BackoffPolicy,
    });
    await expect(
      shortScheduler.scheduleNoSlots(scheduleInput(short)),
    ).rejects.toThrow(/five minutes/i);
    shortScheduler.close();
    short.runs.close();
    short.cases.close();
    short.leases.close();

    const invalidClock = await setupState();
    invalidClock.scheduler.close();
    const invalidClockScheduler = new SqliteScheduleStore(invalidClock.path, {
      encryptionKey: invalidClock.key,
      clock: () => new Date("invalid"),
    });
    await expect(
      invalidClockScheduler.scheduleNoSlots(scheduleInput(invalidClock)),
    ).rejects.toThrow(/clock/i);
    invalidClockScheduler.close();
    invalidClock.runs.close();
    invalidClock.cases.close();
    invalidClock.leases.close();
  });

  it("persists encrypted scheduled work across scheduler restart", async () => {
    const path = await databasePath();
    const key = randomBytes(32);
    const first = new SqliteScheduleStore(path, { encryptionKey: key });
    await first.put(run());
    first.close();
    const restarted = new SqliteScheduleStore(path, { encryptionKey: key });
    expect(await restarted.list()).toEqual([run()]);
    restarted.close();
  });

  it("supports status reads through a database-enforced read-only connection", async () => {
    const path = await databasePath();
    const key = randomBytes(32);
    const writer = new SqliteScheduleStore(path, { encryptionKey: key });
    await writer.put(run());
    writer.close();
    const before = await readFile(path);

    const reader = new SqliteScheduleStore(path, {
      encryptionKey: key,
      readOnly: true,
    });
    await expect(reader.list()).resolves.toEqual([run()]);
    await expect(
      reader.put(run({ runId: "read-only-new-run" })),
    ).rejects.toThrow(/read.?only/i);
    reader.close();

    expect(await readFile(path)).toEqual(before);
  });

  it("upserts the same queued run idempotently", async () => {
    const path = await databasePath();
    const key = randomBytes(32);
    const store = new SqliteScheduleStore(path, { encryptionKey: key });
    await store.put(run());
    await store.put(run());
    expect(await store.list()).toHaveLength(1);
    store.close();
  });

  it("lets the batch coordinator discard only unclaimed retries for one case", async () => {
    const path = await databasePath();
    const key = randomBytes(32);
    const store = new SqliteScheduleStore(path, {
      encryptionKey: key,
      clock: () => new Date(NOW),
    });
    await store.put(run({ runId: "case-1-a" }));
    await store.put(run({ runId: "case-1-b" }));
    await store.put(run({ caseId: "case-2", runId: "case-2-a" }));
    await expect(store.discardUnclaimedForCase("case-1")).resolves.toBe(2);
    await expect(store.list()).resolves.toEqual([
      run({ caseId: "case-2", runId: "case-2-a" }),
    ]);
    store.close();
  });
});

describe("SqliteScheduleStore durable claims", () => {
  it("validates claim and acknowledgement identities, timing and limits", async () => {
    const store = new SqliteScheduleStore(await databasePath(), {
      encryptionKey: randomBytes(32),
    });
    const valid = {
      workerId: "worker-a",
      now: NOW,
      ttlMs: 1_000,
      limits: { global: 1, perCase: 1, perTarget: 1 },
    };
    await expect(
      store.claimDueFairly({ ...valid, workerId: "" }),
    ).rejects.toThrow(/workerId/i);
    await expect(
      store.claimDueFairly({ ...valid, now: Number.NaN }),
    ).rejects.toThrow(/now/i);
    await expect(
      store.claimDueFairly({ ...valid, ttlMs: 0 }),
    ).rejects.toThrow(/ttlMs/i);
    for (const field of ["global", "perCase", "perTarget"] as const) {
      await expect(
        store.claimDueFairly({
          ...valid,
          limits: { ...valid.limits, [field]: 0 },
        }),
      ).rejects.toThrow(new RegExp(field, "i"));
    }
    const ack = {
      runId: "run-1",
      workerId: "worker-a",
      claimId: "claim-1",
      claimVersion: 1,
      now: NOW,
    };
    await expect(store.ackClaim({ ...ack, runId: "" })).rejects.toThrow(/runId/i);
    await expect(store.ackClaim({ ...ack, workerId: "" })).rejects.toThrow(/workerId/i);
    await expect(store.ackClaim({ ...ack, claimId: "" })).rejects.toThrow(/claimId/i);
    await expect(store.ackClaim({ ...ack, claimVersion: 0 })).rejects.toThrow(
      /claimVersion/i,
    );
    await expect(store.ackClaim({ ...ack, now: Number.NaN })).rejects.toThrow(/now/i);
    store.close();
  });

  it("allows only one claimant across separate SQLite connections", async () => {
    const path = await databasePath();
    const key = randomBytes(32);
    const seed = new SqliteScheduleStore(path, { encryptionKey: key });
    await seed.put(run());
    seed.close();
    const first = new SqliteScheduleStore(path, {
      encryptionKey: key,
      claimIdFactory: () => "claim-first",
    });
    const second = new SqliteScheduleStore(path, {
      encryptionKey: key,
      claimIdFactory: () => "claim-second",
    });

    const [a, b] = await Promise.all([
      first.claimDueFairly({
        workerId: "worker-a",
        now: Date.parse("2026-07-20T10:06:00.000Z"),
        ttlMs: 30_000,
        limits: { global: 1, perCase: 1, perTarget: 1 },
      }),
      second.claimDueFairly({
        workerId: "worker-b",
        now: Date.parse("2026-07-20T10:06:00.000Z"),
        ttlMs: 30_000,
        limits: { global: 1, perCase: 1, perTarget: 1 },
      }),
    ]);

    expect([...a, ...b]).toHaveLength(1);
    first.close();
    second.close();
  });

  it("reclaims an expired claim after a worker crash and fences the old ack", async () => {
    const path = await databasePath();
    const key = randomBytes(32);
    const first = new SqliteScheduleStore(path, {
      encryptionKey: key,
      claimIdFactory: () => "claim-old",
    });
    await first.put(run());
    const [oldClaim] = await first.claimDueFairly({
      workerId: "worker-old",
      now: Date.parse("2026-07-20T10:06:00.000Z"),
      ttlMs: 1_000,
      limits: { global: 1, perCase: 1, perTarget: 1 },
    });
    first.close();

    const restarted = new SqliteScheduleStore(path, {
      encryptionKey: key,
      claimIdFactory: () => "claim-new",
    });
    const [newClaim] = await restarted.claimDueFairly({
      workerId: "worker-new",
      now: Date.parse("2026-07-20T10:06:01.000Z"),
      ttlMs: 30_000,
      limits: { global: 1, perCase: 1, perTarget: 1 },
    });

    expect(newClaim).toMatchObject({
      runId: "run-1",
      claimedBy: "worker-new",
      claimId: "claim-new",
      claimVersion: 2,
    });
    await expect(
      restarted.ackClaim({
        runId: oldClaim!.runId,
        workerId: oldClaim!.claimedBy,
        claimId: oldClaim!.claimId,
        claimVersion: oldClaim!.claimVersion,
        now: Date.parse("2026-07-20T10:06:01.001Z"),
      }),
    ).rejects.toBeInstanceOf(ScheduleClaimLostError);
    await restarted.ackClaim({
      runId: newClaim!.runId,
      workerId: newClaim!.claimedBy,
      claimId: newClaim!.claimId,
      claimVersion: newClaim!.claimVersion,
      now: Date.parse("2026-07-20T10:06:01.001Z"),
    });
    expect(await restarted.list()).toEqual([]);
    restarted.close();
  });

  it("claims fairly while honoring global, per-case and per-target limits", async () => {
    const path = await databasePath();
    const key = randomBytes(32);
    let claim = 0;
    const store = new SqliteScheduleStore(path, {
      encryptionKey: key,
      claimIdFactory: () => `claim-${++claim}`,
    });
    await store.put(run());
    await store.put(run({ caseId: "case-2", runId: "run-2" }));
    await store.put(
      run({ caseId: "case-3", target: "barcelona:toma-huellas", runId: "run-3" }),
    );

    const claimed = await store.claimDueFairly({
      workerId: "worker-a",
      now: Date.parse("2026-07-20T10:06:00.000Z"),
      ttlMs: 30_000,
      limits: { global: 2, perCase: 1, perTarget: 1 },
    });

    expect(claimed.map(({ runId }) => runId)).toEqual(["run-1", "run-3"]);
    await expect(
      store.claimDueFairly({
        workerId: "worker-b",
        now: Date.parse("2026-07-20T10:06:00.001Z"),
        ttlMs: 30_000,
        limits: { global: 2, perCase: 1, perTarget: 1 },
      }),
    ).resolves.toEqual([]);
    store.close();
  });
});

describe("selectDueFairly", () => {
  it("respects global, per-case and per-target concurrency windows", () => {
    const runs = [
      run(),
      run({ caseId: "case-2", runId: "run-2" }),
      run({ caseId: "case-3", target: "barcelona:toma-huellas", runId: "run-3" }),
    ];
    expect(
      selectDueFairly(runs, "2026-07-20T10:06:00.000Z", {
        limits: { global: 2, perCase: 1, perTarget: 1 },
        active: {
          global: 0,
          byCase: new Map(),
          byTarget: new Map(),
        },
      }).map(({ runId }) => runId),
    ).toEqual(["run-1", "run-3"]);
  });

  it("does not select work before nextRunAt", () => {
    expect(
      selectDueFairly([run()], "2026-07-20T10:04:59.999Z", {
        limits: { global: 1, perCase: 1, perTarget: 1 },
        active: { global: 0, byCase: new Map(), byTarget: new Map() },
      }),
    ).toEqual([]);
  });
});
