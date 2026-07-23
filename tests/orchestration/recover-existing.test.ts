import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { AppointmentCandidate } from "../../src/booking/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ErrorKind,
  ReceiptStatus,
  RunOutcome,
  RunStatus,
  createBookingCase,
  createBookingRun,
} from "../../src/domain/index.js";
import { LeaseLostError, SqliteLeaseRepository } from "../../src/lease/index.js";
import { SubmitCoordinator } from "../../src/orchestration/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../../src/storage/index.js";

const NOW_ISO = "2026-07-20T10:00:00.000Z";
const OBSERVED_AT = "2026-07-20T10:01:00.000Z";
const NOW = Date.parse(NOW_ISO);

function recoveryCase(caseId = "case-recovery") {
  return createBookingCase({
    caseId,
    documentType: "NIE",
    documentNumber: "TEST-DOCUMENT",
    fullName: "TEST PERSON",
    nationality: "TEST",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "POLICÍA – TOMA DE HUELLAS",
    acceptableOffices: ["TEST OFFICE"],
    acceptableDates: ["2026-08-01"],
    acceptableTimeRanges: [{ start: "09:00", end: "12:00" }],
    appointmentIntent: AppointmentIntent.RECOVER_EXISTING,
    existingAppointmentLocator: "TEST-LOCATOR",
    authorizationRecord: null,
    status: BookingCaseStatus.IN_PROGRESS,
    nextRunAt: "2026-07-20T11:00:00.000Z",
    now: NOW_ISO,
  });
}

const candidate = (
  overrides: Partial<AppointmentCandidate> = {},
): AppointmentCandidate => ({
  locator: "TEST-LOCATOR",
  documentType: "NIE",
  documentNumber: "TEST-DOCUMENT",
  procedure: "POLICIA TOMA DE HUELLAS",
  office: "TEST OFFICE",
  date: "2026-08-01",
  time: "10:00",
  ...overrides,
});

async function setup(options: {
  readonly ttlMs?: number;
  readonly locator?: string | null;
} = {}) {
  const path = join(
    await mkdtemp(join(tmpdir(), "cita-recover-existing-")),
    "state.sqlite",
  );
  const key = randomBytes(32);
  const leases = new SqliteLeaseRepository(path);
  const lease = await leases.acquire({
    bookingCaseId: "case-recovery",
    runId: "run-recovery",
    workerId: "worker-recovery",
    now: NOW,
    ttlMs: options.ttlMs ?? 600_000,
  });
  const cases = new SqliteBookingCaseRepository(path, key);
  const runs = new SqliteBookingRunRepository(path, key);
  const record = recoveryCase();
  if (options.locator !== undefined) {
    record.existingAppointmentLocator = options.locator;
  }
  await cases.insert(record, lease, NOW + 1);
  await runs.insert(
    createBookingRun("run-recovery", "case-recovery", NOW_ISO),
    lease,
    NOW + 2,
  );
  return {
    path,
    key,
    leases,
    lease,
    cases,
    runs,
    coordinator: new SubmitCoordinator(runs),
  };
}

function recoveryInput(
  state: Awaited<ReturnType<typeof setup>>,
  candidates: readonly AppointmentCandidate[],
) {
  return {
    fence: state.lease,
    candidates,
    checkedAt: OBSERVED_AT,
    now: Date.parse(OBSERVED_AT),
  };
}

function close(state: Awaited<ReturnType<typeof setup>>): void {
  state.runs.close();
  state.cases.close();
  state.leases.close();
}

describe("durable RECOVER_EXISTING", () => {
  it("atomically commits the exact recovered appointment with zero submit and survives restart", async () => {
    const state = await setup();

    const result = await state.coordinator.commitRecoveredExisting(
      recoveryInput(state, [candidate()]),
    );

    expect(result).toMatchObject({
      kind: "CONFIRMED",
      confirmation: {
        confirmationId: "TEST-LOCATOR",
        source: ConfirmationSource.RECOVERED_EXISTING,
        confirmedAt: OBSERVED_AT,
        appointmentAt: null,
        procedure: "POLICIA TOMA DE HUELLAS",
        office: "TEST OFFICE",
        appointmentDate: "2026-08-01",
        appointmentTime: "10:00",
      },
    });
    expect(await state.runs.get("run-recovery")).toMatchObject({
      status: RunStatus.FINISHED,
      outcome: RunOutcome.CONFIRMED,
      errorKind: null,
      submitCount: 0,
      submitStartedAt: null,
      submitDispatchedAt: null,
      receiptStatus: ReceiptStatus.PENDING,
      revision: 1,
    });
    expect(await state.cases.get("case-recovery")).toMatchObject({
      status: BookingCaseStatus.CONFIRMED,
      nextRunAt: null,
      submission: {
        count: 0,
        dispatchedAt: null,
        dispatchedByRunId: null,
      },
      confirmation: {
        confirmationId: "TEST-LOCATOR",
        source: ConfirmationSource.RECOVERED_EXISTING,
      },
      receipt: { status: ReceiptStatus.PENDING, receiptRef: null },
      revision: 1,
    });

    state.runs.close();
    state.cases.close();
    const reopenedRuns = new SqliteBookingRunRepository(state.path, state.key);
    const reopenedCases = new SqliteBookingCaseRepository(state.path, state.key);
    expect(await reopenedRuns.get("run-recovery")).toMatchObject({
      outcome: RunOutcome.CONFIRMED,
      submitCount: 0,
    });
    expect(await reopenedCases.get("case-recovery")).toMatchObject({
      status: BookingCaseStatus.CONFIRMED,
      receipt: { status: ReceiptStatus.PENDING },
    });
    reopenedRuns.close();
    reopenedCases.close();
    state.leases.close();
  });

  it.each([
    ["locator missing", [], "LOCATOR_NOT_FOUND"],
    ["locator non-unique", [candidate(), candidate()], "LOCATOR_NOT_UNIQUE"],
    [
      "document mismatch",
      [candidate({ documentNumber: "OTHER-DOCUMENT" })],
      "APPLICANT_MISMATCH",
    ],
    [
      "document type mismatch",
      [candidate({ documentType: "DNI" })],
      "APPLICANT_MISMATCH",
    ],
    [
      "procedure mismatch",
      [candidate({ procedure: "OTHER PROCEDURE" })],
      "PREFERENCES_MISMATCH",
    ],
    [
      "office mismatch",
      [candidate({ office: "OTHER OFFICE" })],
      "PREFERENCES_MISMATCH",
    ],
    [
      "date mismatch",
      [candidate({ date: "2026-08-02" })],
      "PREFERENCES_MISMATCH",
    ],
    [
      "time mismatch",
      [candidate({ time: "13:00" })],
      "PREFERENCES_MISMATCH",
    ],
  ] as const)(
    "atomically persists validation failure for %s",
    async (_label, candidates, reason) => {
      const state = await setup();

      const result = await state.coordinator.commitRecoveredExisting(
        recoveryInput(state, [...candidates]),
      );

      expect(result).toEqual({ kind: "ACTION_REQUIRED", reason });
      expect(await state.runs.get("run-recovery")).toMatchObject({
        status: RunStatus.TERMINATED,
        outcome: RunOutcome.VALIDATION_ERROR,
        errorKind: ErrorKind.VALIDATION_ERROR,
        submitCount: 0,
        submitDispatchedAt: null,
        confirmation: null,
        receiptStatus: ReceiptStatus.NOT_REQUESTED,
        revision: 1,
      });
      expect(await state.cases.get("case-recovery")).toMatchObject({
        status: BookingCaseStatus.ACTION_REQUIRED,
        nextRunAt: null,
        confirmation: null,
        receipt: { status: ReceiptStatus.NOT_REQUESTED },
        submission: { count: 0, dispatchedAt: null, dispatchedByRunId: null },
        revision: 1,
      });
      close(state);
    },
  );

  it("persists RECOVERY_LOCATOR_MISSING from the latest encrypted case", async () => {
    const state = await setup({ locator: null });

    await expect(
      state.coordinator.commitRecoveredExisting(
        recoveryInput(state, [candidate()]),
      ),
    ).resolves.toEqual({
      kind: "ACTION_REQUIRED",
      reason: "RECOVERY_LOCATOR_MISSING",
    });
    expect(await state.runs.get("run-recovery")).toMatchObject({
      status: RunStatus.TERMINATED,
      outcome: RunOutcome.VALIDATION_ERROR,
      submitCount: 0,
    });
    expect(await state.cases.get("case-recovery")).toMatchObject({
      status: BookingCaseStatus.ACTION_REQUIRED,
      nextRunAt: null,
    });
    close(state);
  });

  it("fences the old worker and lets the exact takeover worker commit", async () => {
    const state = await setup({ ttlMs: 1_000 });
    const takeover = await state.leases.acquire({
      bookingCaseId: state.lease.bookingCaseId,
      runId: state.lease.runId,
      workerId: "worker-takeover",
      now: NOW + 1_001,
      ttlMs: 600_000,
    });
    await expect(
      state.coordinator.commitRecoveredExisting({
        ...recoveryInput(state, [candidate()]),
        now: NOW + 1_002,
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await expect(
      state.coordinator.commitRecoveredExisting({
        ...recoveryInput(state, [candidate()]),
        fence: takeover,
        now: NOW + 1_002,
      }),
    ).resolves.toMatchObject({ kind: "CONFIRMED" });
    close(state);
  });

  it("rolls back the run update when the case write fails", async () => {
    const state = await setup();
    const fault = new DatabaseSync(state.path);
    fault.exec(`
      CREATE TRIGGER inject_recovery_case_failure
      BEFORE UPDATE ON booking_cases
      BEGIN
        SELECT RAISE(ABORT, 'injected recovery case failure');
      END;
    `);
    fault.close();

    await expect(
      state.coordinator.commitRecoveredExisting(
        recoveryInput(state, [candidate()]),
      ),
    ).rejects.toThrow(/injected recovery case failure/i);
    expect(await state.runs.get("run-recovery")).toMatchObject({
      status: RunStatus.RUNNING,
      outcome: null,
      revision: 0,
    });
    expect(await state.cases.get("case-recovery")).toMatchObject({
      status: BookingCaseStatus.IN_PROGRESS,
      confirmation: null,
      revision: 0,
    });
    close(state);
  });
});
