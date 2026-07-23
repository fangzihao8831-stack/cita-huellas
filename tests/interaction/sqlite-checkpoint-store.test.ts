import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  PageState,
  RunOutcome,
  RunStatus,
  createBookingCase,
  createBookingRun,
} from "../../src/domain/index.js";
import {
  SqliteInteractionCheckpointStore,
  SqliteInteractionEventStore,
  type InteractionEvent,
} from "../../src/interaction/index.js";
import { LeaseLostError, SqliteLeaseRepository } from "../../src/lease/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../../src/storage/index.js";

const BASE = Date.parse("2026-07-20T10:00:00.000Z");
const DEADLINE = "2026-07-20T10:05:00.000Z";
const FINGERPRINT = `sha256:${"a".repeat(64)}`;

async function setup() {
  const path = join(
    await mkdtemp(join(tmpdir(), "cita-interaction-checkpoint-")),
    "state.sqlite",
  );
  const key = randomBytes(32);
  const leases = new SqliteLeaseRepository(path);
  const lease = await leases.acquire({
    bookingCaseId: "case-interaction",
    runId: "run-interaction",
    workerId: "worker-interaction",
    now: BASE,
    ttlMs: 10 * 60_000,
  });
  const cases = new SqliteBookingCaseRepository(path, key);
  const runs = new SqliteBookingRunRepository(path, key);
  const bookingCase = createBookingCase({
    caseId: lease.bookingCaseId,
    documentType: "NIE",
    documentNumber: "TEST",
    fullName: "TEST PERSON",
    nationality: "ES",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "TOMA DE HUELLAS",
    acceptableOffices: [],
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord: null,
    status: BookingCaseStatus.IN_PROGRESS,
    nextRunAt: null,
    now: new Date(BASE).toISOString(),
  });
  await cases.insert(bookingCase, lease, BASE + 1);
  await runs.insert(
    createBookingRun(lease.runId, lease.bookingCaseId, bookingCase.createdAt),
    lease,
    BASE + 2,
  );
  const checkpoints = new SqliteInteractionCheckpointStore(path, {
    encryptionKey: key,
  });
  return { path, key, leases, lease, cases, runs, checkpoints };
}

async function createCheckpoint(
  fixture: Awaited<ReturnType<typeof setup>>,
  checkpointId = "checkpoint-interaction",
) {
  return fixture.checkpoints.create({
    fence: fixture.lease,
    checkpointId,
    pageState: PageState.INTERACTION_GATE,
    fingerprint: FINGERPRINT,
    deadlineAt: DEADLINE,
    now: BASE + 3,
    at: "2026-07-20T10:00:00.003Z",
  });
}

function event(
  checkpoint: Awaited<ReturnType<typeof createCheckpoint>>,
  result: InteractionEvent["result"] = "COMPLETED",
): InteractionEvent {
  return {
    eventId: `event-${result.toLocaleLowerCase()}`,
    runId: checkpoint.runId,
    workerId: checkpoint.workerId,
    checkpointId: checkpoint.checkpointId,
    leaseVersion: checkpoint.leaseVersion,
    result,
  };
}

describe("durable interaction checkpoints", () => {
  it("creates WAITING atomically with the exact worker fence and survives restart", async () => {
    const fixture = await setup();
    const checkpoint = await createCheckpoint(fixture);

    expect(checkpoint).toMatchObject({
      runId: fixture.lease.runId,
      workerId: fixture.lease.workerId,
      leaseVersion: fixture.lease.leaseVersion,
      pageState: PageState.INTERACTION_GATE,
      state: "WAITING",
      fingerprint: FINGERPRINT,
    });
    expect(await fixture.runs.get(fixture.lease.runId)).toMatchObject({
      status: RunStatus.WAITING_INTERACTION,
      submitCount: 0,
    });
    fixture.checkpoints.close();

    const restarted = new SqliteInteractionCheckpointStore(fixture.path, {
      encryptionKey: fixture.key,
    });
    await expect(
      restarted.loadCurrent(fixture.lease, BASE + 4),
    ).resolves.toMatchObject({ checkpointId: checkpoint.checkpointId });
    await expect(
      restarted.loadCurrent(
        { ...fixture.lease, workerId: "worker-forged" },
        BASE + 4,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);

    restarted.close();
    fixture.runs.close();
    fixture.cases.close();
    fixture.leases.close();
  });

  it("atomically consumes COMPLETED once, rejects cross-binding, and resumes RUNNING", async () => {
    const fixture = await setup();
    const checkpoint = await createCheckpoint(fixture);
    const events = new SqliteInteractionEventStore(fixture.path, {
      encryptionKey: fixture.key,
    });
    const completed = event(checkpoint);

    for (const forged of [
      { ...completed, checkpointId: "checkpoint-forged" },
      { ...completed, runId: "run-forged" },
      { ...completed, workerId: "worker-forged" },
      { ...completed, leaseVersion: completed.leaseVersion + 1 },
    ]) {
      await expect(
        events.consume(forged, new Date(BASE + 4)),
      ).rejects.toThrow(/checkpoint|binding/i);
    }
    await expect(events.consume(completed, new Date(BASE + 5))).resolves.toBe(true);
    await expect(events.consume(completed, new Date(BASE + 6))).resolves.toBe(false);
    await expect(
      fixture.checkpoints.loadById(checkpoint.checkpointId, fixture.lease, BASE + 7),
    ).resolves.toMatchObject({ state: "COMPLETED" });
    expect(await fixture.runs.get(fixture.lease.runId)).toMatchObject({
      status: RunStatus.RUNNING,
      outcome: null,
      submitCount: 0,
    });

    events.close();
    fixture.checkpoints.close();
    fixture.runs.close();
    fixture.cases.close();
    fixture.leases.close();
  });

  it.each(["CANCELLED", "TIMEOUT"] as const)(
    "persists %s as terminal ACTION_REQUIRED with no submit",
    async (result) => {
      const fixture = await setup();
      const checkpoint = await createCheckpoint(fixture);
      const events = new SqliteInteractionEventStore(fixture.path, {
        encryptionKey: fixture.key,
      });
      await expect(
        events.consume(event(checkpoint, result), new Date(BASE + 5)),
      ).resolves.toBe(true);
      expect(await fixture.runs.get(fixture.lease.runId)).toMatchObject({
        status: RunStatus.TERMINATED,
        outcome: RunOutcome.ACTION_REQUIRED,
        submitCount: 0,
      });
      expect(await fixture.cases.get(fixture.lease.bookingCaseId)).toMatchObject({
        status: BookingCaseStatus.ACTION_REQUIRED,
        submission: { count: 0 },
      });
      events.close();
      fixture.checkpoints.close();
      fixture.runs.close();
      fixture.cases.close();
      fixture.leases.close();
    },
  );

  it("expires a provider-side timeout durably and prevents an old event after takeover", async () => {
    const fixture = await setup();
    const checkpoint = await createCheckpoint(fixture);
    await fixture.checkpoints.settle(
      checkpoint,
      "TIMEOUT",
      new Date(BASE + 6),
    );
    expect(await fixture.runs.get(fixture.lease.runId)).toMatchObject({
      status: RunStatus.TERMINATED,
      outcome: RunOutcome.ACTION_REQUIRED,
    });

    const current = await fixture.leases.acquire({
      bookingCaseId: fixture.lease.bookingCaseId,
      runId: "run-takeover",
      workerId: "worker-takeover",
      now: BASE + 10 * 60_000 + 1,
      ttlMs: 60_000,
    });
    await fixture.runs.insert(
      createBookingRun(
        current.runId,
        current.bookingCaseId,
        "2026-07-20T10:10:00.001Z",
      ),
      current,
      BASE + 10 * 60_000 + 2,
    );
    const takeoverCheckpoint = await fixture.checkpoints.create({
      fence: current,
      checkpointId: "checkpoint-takeover",
      pageState: PageState.INTERACTION_GATE,
      fingerprint: `sha256:${"c".repeat(64)}`,
      deadlineAt: "2026-07-20T10:10:30.000Z",
      at: "2026-07-20T10:10:00.003Z",
      now: BASE + 10 * 60_000 + 3,
    });
    expect(takeoverCheckpoint).toMatchObject({
      workerId: "worker-takeover",
      state: "WAITING",
    });
    const events = new SqliteInteractionEventStore(fixture.path, {
      encryptionKey: fixture.key,
    });
    await expect(
      events.consume(event(checkpoint), new Date(BASE + 10 * 60_000 + 2)),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(current.workerId).toBe("worker-takeover");
    await expect(
      events.consume(
        event(takeoverCheckpoint),
        new Date(BASE + 10 * 60_000 + 4),
      ),
    ).resolves.toBe(true);

    events.close();
    fixture.checkpoints.close();
    fixture.runs.close();
    fixture.cases.close();
    fixture.leases.close();
  });

  it("rolls back event consumption when encrypted run persistence fails", async () => {
    const fixture = await setup();
    const checkpoint = await createCheckpoint(fixture);
    const completed = event(checkpoint);
    const wrongKeyStore = new SqliteInteractionEventStore(fixture.path, {
      encryptionKey: randomBytes(32),
    });
    await expect(
      wrongKeyStore.consume(completed, new Date(BASE + 4)),
    ).rejects.toThrow();
    wrongKeyStore.close();

    const correctStore = new SqliteInteractionEventStore(fixture.path, {
      encryptionKey: fixture.key,
    });
    await expect(
      correctStore.consume(completed, new Date(BASE + 5)),
    ).resolves.toBe(true);
    correctStore.close();
    fixture.checkpoints.close();
    fixture.runs.close();
    fixture.cases.close();
    fixture.leases.close();
  });
});
