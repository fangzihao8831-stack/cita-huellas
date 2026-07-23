import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  ErrorKind,
  RunOutcome,
  RunStatus,
  createBookingCase,
  createBookingRun,
} from "../../src/domain/index.js";
import { LeaseLostError, SqliteLeaseRepository } from "../../src/lease/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../../src/storage/index.js";

async function setup() {
  const path = join(await mkdtemp(join(tmpdir(), "cita-runs-")), "state.sqlite");
  const leases = new SqliteLeaseRepository(path);
  const lease = await leases.acquire({
    bookingCaseId: "case-1",
    runId: "run-1",
    workerId: "worker-1",
    now: 1_000,
    ttlMs: 5_000,
  });
  const repository = new SqliteBookingRunRepository(path, randomBytes(32));
  return { leases, lease, repository };
}

describe("SqliteBookingRunRepository", () => {
  it("persists run state behind the exact lease and revision fence", async () => {
    const { leases, lease, repository } = await setup();
    const run = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");
    await repository.insert(run, lease, 1_001);
    await expect(
      repository.reserveSubmit(
        "run-1",
        lease,
        "2026-07-20T10:00:01.000Z",
        1_001,
      ),
    ).rejects.toThrow(/SubmitPermit/i);
    const stored = (await repository.get("run-1"))!;
    await repository.save(
      { ...stored, status: RunStatus.TERMINATED },
      stored.revision,
      lease,
      1_002,
    );
    await expect(
      repository.save(stored, stored.revision, lease, 1_003),
    ).rejects.toThrow(/revision conflict/i);

    await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-2",
      workerId: "worker-2",
      now: 6_000,
      ttlMs: 5_000,
    });
    await expect(
      repository.save(
        { ...stored, status: RunStatus.FAILED },
        stored.revision + 1,
        lease,
        6_001,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    repository.close(); leases.close();
  });

  it("rejects a new run fence attempting to save the previous run", async () => {
    const { leases, lease, repository } = await setup();
    const run = createBookingRun("run-1", "case-1", "2026-07-20T10:00:00.000Z");
    await repository.insert(run, lease, 1_001);
    const stored = (await repository.get("run-1"))!;
    const takeover = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-2",
      workerId: "worker-2",
      now: 6_000,
      ttlMs: 5_000,
    });

    await expect(
      repository.save(
        { ...stored, status: RunStatus.TERMINATED },
        stored.revision,
        takeover,
        6_001,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect((await repository.get("run-1"))?.status).toBe(RunStatus.RUNNING);
    repository.close();
    leases.close();
  });

  it.each([
    {
      method: "transitionFlowStalled" as const,
      outcome: RunOutcome.FLOW_STALLED,
      errorKind: ErrorKind.PAGE_CHANGED,
    },
    {
      method: "transitionAdapterActionRequired" as const,
      outcome: RunOutcome.ACTION_REQUIRED,
      errorKind: ErrorKind.INTERACTION_REQUIRED,
    },
  ])(
    "atomically persists $method behind the exact active worker fence",
    async ({ method, outcome, errorKind }) => {
      const path = join(
        await mkdtemp(join(tmpdir(), "cita-adapter-transition-")),
        "state.sqlite",
      );
      const key = randomBytes(32);
      const leases = new SqliteLeaseRepository(path);
      const lease = await leases.acquire({
        bookingCaseId: "case-transition",
        runId: "run-transition",
        workerId: "worker-transition",
        now: 1_000,
        ttlMs: 5_000,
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
        now: "2026-07-20T10:00:00.000Z",
      });
      await cases.insert(bookingCase, lease, 1_001);
      await runs.insert(
        createBookingRun(lease.runId, lease.bookingCaseId, bookingCase.createdAt),
        lease,
        1_002,
      );

      await runs[method]({
        fence: lease,
        at: "2026-07-20T10:00:01.000Z",
        now: 1_003,
        errorKind,
      });

      expect(await runs.get(lease.runId)).toMatchObject({
        status: RunStatus.TERMINATED,
        outcome,
        errorKind,
        submitCount: 0,
      });
      expect(await cases.get(lease.bookingCaseId)).toMatchObject({
        status: BookingCaseStatus.ACTION_REQUIRED,
        nextRunAt: null,
        submission: { count: 0 },
      });
      await expect(
        runs[method]({
          fence: { ...lease, workerId: "worker-forged" },
          at: "2026-07-20T10:00:02.000Z",
          now: 1_004,
          errorKind,
        }),
      ).rejects.toBeInstanceOf(LeaseLostError);

      runs.close();
      cases.close();
      leases.close();
    },
  );
});
