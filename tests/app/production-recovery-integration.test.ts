import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { BaselineGuard, type AppointmentCandidate } from "../../src/booking/index.js";
import {
  ProductionRunCoordinator,
  type ProductionRunCoordinatorDependencies,
} from "../../src/app/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
  RunOutcome,
  RunStatus,
  createBookingCase,
} from "../../src/domain/index.js";
import { SqliteLeaseRepository } from "../../src/lease/index.js";
import { SubmitCoordinator } from "../../src/orchestration/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../../src/storage/index.js";

const NOW = new Date("2026-07-20T10:00:00.000Z");

function bookingCase() {
  return createBookingCase({
    caseId: "case-production-recovery",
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
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: NOW.toISOString(),
  });
}

const recovered: AppointmentCandidate = {
  locator: "TEST-LOCATOR",
  documentType: "NIE",
  documentNumber: "TEST-DOCUMENT",
  procedure: "POLICIA TOMA DE HUELLAS",
  office: "TEST OFFICE",
  date: "2026-08-01",
  time: "10:00",
};

describe("ProductionRunCoordinator durable recovery integration", () => {
  it("uses the real fenced SQLite recovery transaction before receipt recovery", async () => {
    const path = join(
      await mkdtemp(join(tmpdir(), "cita-production-recovery-")),
      "state.sqlite",
    );
    const key = randomBytes(32);
    const leases = new SqliteLeaseRepository(path);
    const cases = new SqliteBookingCaseRepository(path, key);
    const runs = new SqliteBookingRunRepository(path, key);
    const coordination = new SubmitCoordinator(runs);
    const receiptRun = vi.fn(async () => ({
      status: ReceiptStatus.SAVED,
      alreadyComplete: false,
    }));
    const record = bookingCase();

    const dependencies: ProductionRunCoordinatorDependencies = {
      liveInputGate: {
        prepare: async () => ({
          outcome: null,
          bookingCase: structuredClone(record),
        }),
      },
      interactionProvider: {
        kind: "PRODUCTION",
        wait: async () => "COMPLETED",
      },
      leases,
      initializeRun: async ({ bookingCase: current, run, fence, now }) => {
        await cases.insert(current, fence, now);
        await runs.insert(run, fence, now);
      },
      createFreshContext: async (binding) => ({
        binding,
        page: async () => ({}) as never,
        close: async () => undefined,
      }),
      authoritativeLookup: async () => ({
        checkedAt: NOW.toISOString(),
        candidates: [recovered],
      }),
      baselineGuard: new BaselineGuard(),
      coordination,
      createAdapter: () => {
        throw new Error("RECOVER_EXISTING must not create the submit adapter");
      },
      reconcilePendingCommit: async () => ({ kind: "UNKNOWN" }),
      receiptInputFor: async () => {
        throw new Error("recovery must use its committed confirmation");
      },
      receiptRecoveryTask: { run: receiptRun },
      retryScheduler: {
        scheduleNoSlots: async () => {
          throw new Error("recovery must not schedule NO_SLOTS");
        },
      },
      runIdFactory: () => "run-production-recovery",
      workerIdFactory: () => "worker-production-recovery",
      attemptIdFactory: () => "unused-attempt",
      clock: () => new Date(NOW),
      leaseTtlMs: 600_000,
      adapterLimits: { maxTransitions: 10 },
    };

    const result = await new ProductionRunCoordinator(dependencies).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.CONFIRMED,
      reason: null,
      finalSubmitCount: 0,
      submitted: false,
      cleanup: { contextClosed: true, leaseReleased: true },
    });
    expect(await runs.get("run-production-recovery")).toMatchObject({
      status: RunStatus.FINISHED,
      outcome: RunOutcome.CONFIRMED,
      submitCount: 0,
      receiptStatus: ReceiptStatus.PENDING,
    });
    expect(await cases.get(record.caseId)).toMatchObject({
      status: BookingCaseStatus.CONFIRMED,
      nextRunAt: null,
      confirmation: {
        confirmationId: recovered.locator,
        source: ConfirmationSource.RECOVERED_EXISTING,
      },
      submission: { count: 0 },
      receipt: { status: ReceiptStatus.PENDING },
    });
    expect(receiptRun).toHaveBeenCalledWith({
      caseId: record.caseId,
      locator: recovered.locator,
      receiptStatus: ReceiptStatus.PENDING,
    });
    runs.close();
    cases.close();
    leases.close();
  });
});
