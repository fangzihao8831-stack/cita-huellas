import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  createBookingCase,
} from "../../src/domain/index.js";
import {
  BaselineGuard,
  sanitizeBaseline,
  type AppointmentCandidate,
} from "../../src/booking/baseline-guard.js";

function bookingCase(intent: AppointmentIntent, locator: string | null) {
  return createBookingCase({
    caseId: "case-1",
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
    appointmentIntent: intent,
    existingAppointmentLocator: locator,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  });
}

const candidate = (overrides: Partial<AppointmentCandidate> = {}): AppointmentCandidate => ({
  locator: "TEST-LOCATOR",
  documentType: "NIE",
  documentNumber: "TEST-DOCUMENT",
  procedure: "POLICIA TOMA DE HUELLAS",
  office: "TEST OFFICE",
  date: "2026-08-01",
  time: "10:00",
  ...overrides,
});

describe("BaselineGuard", () => {
  it("recovers only one locator with matching identity, procedure, office, date and time", () => {
    expect(
      new BaselineGuard().evaluate(
        bookingCase(AppointmentIntent.RECOVER_EXISTING, "TEST-LOCATOR"),
        [candidate()],
      ),
    ).toMatchObject({ kind: "RECOVER", finalSubmitCount: 0 });
  });

  it("recovers an ideal-date appointment even when its horario is outside the preferred range", () => {
    const configured = createBookingCase({
      caseId: "case-window",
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
      appointmentWindow: {
        dateFrom: "2026-08-01",
        dateTo: "2026-08-01",
        dailyTimeRanges: [{ start: "09:00", end: "12:00" }],
      },
      appointmentIntent: AppointmentIntent.RECOVER_EXISTING,
      existingAppointmentLocator: "TEST-LOCATOR",
      authorizationRecord: null,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      now: "2026-07-20T10:00:00.000Z",
    });

    expect(new BaselineGuard().evaluate(
      configured,
      [candidate({ time: "14:00" })],
    )).toMatchObject({ kind: "RECOVER", finalSubmitCount: 0 });
  });

  it("keeps legacy acceptable time ranges end-exclusive", () => {
    expect(new BaselineGuard().evaluate(
      bookingCase(AppointmentIntent.RECOVER_EXISTING, "TEST-LOCATOR"),
      [candidate({ time: "12:00" })],
    )).toEqual({
      kind: "ACTION_REQUIRED",
      reason: "PREFERENCES_MISMATCH",
      finalSubmitCount: 0,
    });
  });

  it.each([
    [[], "LOCATOR_NOT_FOUND"],
    [[candidate(), candidate()], "LOCATOR_NOT_UNIQUE"],
    [[candidate({ documentNumber: "OTHER-DOCUMENT" })], "APPLICANT_MISMATCH"],
    [[candidate({ office: "OTHER OFFICE" })], "PREFERENCES_MISMATCH"],
  ] as const)("rejects invalid recovery evidence %#", (candidates, reason) => {
    expect(
      new BaselineGuard().evaluate(
        bookingCase(AppointmentIntent.RECOVER_EXISTING, "TEST-LOCATOR"),
        [...candidates],
      ),
    ).toEqual({ kind: "ACTION_REQUIRED", reason, finalSubmitCount: 0 });
  });

  it("prevents CREATE_NEW when a matching appointment already exists", () => {
    expect(
      new BaselineGuard().evaluate(
        bookingCase(AppointmentIntent.CREATE_NEW, null),
        [candidate()],
      ),
    ).toEqual({ kind: "ACTION_REQUIRED", reason: "DUPLICATE_EXISTS", finalSubmitCount: 0 });
  });

  it("allows exactly one submit only when CREATE_NEW has no matching baseline", () => {
    expect(
      new BaselineGuard().evaluate(
        bookingCase(AppointmentIntent.CREATE_NEW, null),
        [],
      ),
    ).toEqual({ kind: "CREATE", finalSubmitCount: 1 });
  });

  it("persists only hashed locator and applicant evidence", () => {
    const snapshot = sanitizeBaseline(
      [candidate()],
      "2026-07-20T10:00:00.000Z",
    );
    expect(snapshot.appointments[0]?.locatorHash).toMatch(/^sha256:/);
    expect(JSON.stringify(snapshot)).not.toContain("TEST-LOCATOR");
    expect(JSON.stringify(snapshot)).not.toContain("TEST-DOCUMENT");
  });
});
