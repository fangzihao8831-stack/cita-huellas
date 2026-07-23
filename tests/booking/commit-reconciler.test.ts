import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  createBookingCase,
} from "../../src/domain/index.js";
import {
  sanitizeBaseline,
  type AppointmentCandidate,
} from "../../src/booking/baseline-guard.js";
import { CommitReconciler } from "../../src/booking/commit-reconciler.js";

const candidate = (locator: string): AppointmentCandidate => ({
  locator,
  documentType: "NIE",
  documentNumber: "TEST-DOCUMENT",
  procedure: "POLICIA TOMA DE HUELLAS",
  office: "TEST OFFICE",
  date: "2026-08-01",
  time: "10:00",
});

function submittedCase() {
  const value = createBookingCase({
    caseId: "case-1",
    documentType: "NIE",
    documentNumber: "TEST-DOCUMENT",
    fullName: "TEST PERSON",
    nationality: "TEST",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "POLICIA TOMA DE HUELLAS",
    acceptableOffices: ["TEST OFFICE"],
    acceptableDates: ["2026-08-01"],
    acceptableTimeRanges: [{ start: "09:00", end: "12:00" }],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord: null,
    status: BookingCaseStatus.RECONCILIATION_REQUIRED,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  });
  value.submission = {
    count: 1,
    dispatchedAt: "2026-07-20T10:01:00.000Z",
    dispatchedByRunId: "run-1",
  };
  return value;
}

describe("CommitReconciler", () => {
  it("confirms only one newly added matching locator", () => {
    const baseline = sanitizeBaseline([candidate("OLD-LOCATOR")], "2026-07-20T10:00:00Z");
    expect(
      new CommitReconciler().reconcile({
        bookingCase: submittedCase(),
        baseline,
        current: [candidate("OLD-LOCATOR"), candidate("NEW-LOCATOR")],
        queryAuthoritative: true,
        originalSlotStillValid: false,
      }),
    ).toMatchObject({ kind: "CONFIRMED", locator: "NEW-LOCATOR", finalSubmitCount: 0 });
  });

  it("keeps an unknown result when evidence is absent or ambiguous", () => {
    const baseline = sanitizeBaseline([], "2026-07-20T10:00:00Z");
    expect(
      new CommitReconciler().reconcile({
        bookingCase: submittedCase(),
        baseline,
        current: [candidate("NEW-1"), candidate("NEW-2")],
        queryAuthoritative: true,
        originalSlotStillValid: false,
      }),
    ).toEqual({ kind: "UNKNOWN", finalSubmitCount: 0 });
  });

  it("returns SLOT_LOST only after authoritative no-appointment evidence and invalidated original slot", () => {
    const input = {
      bookingCase: submittedCase(),
      baseline: sanitizeBaseline([], "2026-07-20T10:00:00Z"),
      current: [],
      queryAuthoritative: true,
      originalSlotStillValid: false,
    };
    expect(new CommitReconciler().reconcile(input)).toEqual({
      kind: "SLOT_LOST",
      finalSubmitCount: 0,
    });
    expect(
      new CommitReconciler().reconcile({ ...input, queryAuthoritative: false }),
    ).toEqual({ kind: "UNKNOWN", finalSubmitCount: 0 });
  });
});
