import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
  createAppointmentRequest,
  createAuthorizationRecord,
  createBookingCase,
  markBookingCaseCommitUnknown,
  recordAppointmentCancellation,
  recordAppointmentCancellationPending,
  recordAppointmentConfirmation,
  reserveFinalSubmission,
  updateReceipt,
  type CreateBookingCaseInput,
} from "../../src/domain/index.js";

describe("appointment request preferences", () => {
  it("normalizes human-entered codes without losing Unicode", () => {
    expect(
      createAppointmentRequest({
        operation: AppointmentIntent.CREATE_NEW,
        provinceCode: "  A Coruña  ",
        procedureCode: "  TOMA DE HUELLAS ",
        officeCode: "  Policía 📍  ",
        earliestDate: "2026-08-01",
        latestDate: "2026-08-31",
      }),
    ).toEqual({
      operation: AppointmentIntent.CREATE_NEW,
      recoveryLocator: null,
      provinceCode: "A Coruña",
      procedureCode: "TOMA DE HUELLAS",
      officeCode: "Policía 📍",
      earliestDate: "2026-08-01",
      latestDate: "2026-08-31",
    });
  });

  it.each([
    [{ provinceCode: "", procedureCode: "TOMA DE HUELLAS" }, "provinceCode"],
    [{ provinceCode: "MADRID", procedureCode: "" }, "procedureCode"],
    [
      {
        provinceCode: "MADRID",
        procedureCode: "TOMA DE HUELLAS",
        earliestDate: "not-a-date",
      },
      "earliestDate",
    ],
    [
      {
        provinceCode: "MADRID",
        procedureCode: "TOMA DE HUELLAS",
        earliestDate: "2026-09-02",
        latestDate: "2026-09-01",
      },
      "date range",
    ],
  ])("rejects an invalid preference set %#", (input, message) => {
    expect(() => createAppointmentRequest(input)).toThrow(message);
  });
});

const authorizationRecord = createAuthorizationRecord({
  schemaVersion: "1",
  authorizationId: "auth-1",
  bookingCaseId: "case-1",
  applicantRef: "vault://applicants/case-1",
  operation: AppointmentIntent.CREATE_NEW,
  intentFingerprint:
    "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  allowWebsiteNavigation: true,
  allowFinalSubmit: true,
  issuedAt: "2026-07-20T10:00:00.000Z",
  expiresAt: "2026-07-21T10:00:00.000Z",
  revokedAt: null,
});

function bookingInput(
  overrides: Partial<CreateBookingCaseInput> = {},
): CreateBookingCaseInput {
  return {
    caseId: "case-1",
    documentType: "NIE",
    documentNumber: "X0000000A",
    fullName: "Test Applicant",
    nationality: "ES",
    phone: "+34000000000",
    email: "test@example.invalid",
    provincePreference: "ASTURIAS",
    procedure: "TOMA DE HUELLAS",
    acceptableOffices: ["OVIEDO", "GIJÓN"],
    acceptableDates: ["2026-08-04", "2026-08-05"],
    acceptableTimeRanges: [{ start: "09:00", end: "13:30" }],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
    ...overrides,
  };
}

describe("BookingCase", () => {
  it("expresses the complete live-input contract", () => {
    const bookingCase = createBookingCase(bookingInput());

    expect(bookingCase).toMatchObject({
      caseId: "case-1",
      documentType: "NIE",
      documentNumber: "X0000000A",
      fullName: "Test Applicant",
      nationality: "ES",
      phone: "+34000000000",
      email: "test@example.invalid",
      provincePreference: "ASTURIAS",
      procedure: "TOMA DE HUELLAS",
      acceptableOffices: ["OVIEDO", "GIJÓN"],
      acceptableDates: ["2026-08-04", "2026-08-05"],
      acceptableTimeRanges: [{ start: "09:00", end: "13:30" }],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      confirmation: null,
      receipt: { status: ReceiptStatus.NOT_REQUESTED },
      submission: {
        count: 0,
        dispatchedAt: null,
        dispatchedByRunId: null,
      },
      revision: 0,
    });
  });

  it.each([
    [{ caseId: "" }, "caseId"],
    [{ documentNumber: "" }, "documentNumber"],
    [{ fullName: "" }, "fullName"],
    [{ phone: "" }, "phone"],
    [{ email: "" }, "email"],
  ])("rejects missing required live input %#", (override, message) => {
    expect(() => createBookingCase(bookingInput(override))).toThrow(message);
  });

  it("tracks appointment confirmation separately from receipt recovery", () => {
    const original = createBookingCase(bookingInput());

    const confirmed = recordAppointmentConfirmation(original, {
      confirmationId: "confirmation-1",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T10:03:00.000Z",
      appointmentAt: "2026-08-04T09:30:00.000Z",
      procedure: "TOMA DE HUELLAS",
      office: "TEST OFFICE",
      appointmentDate: "2026-08-04",
      appointmentTime: "09:30",
    });

    expect(confirmed.status).toBe(BookingCaseStatus.CONFIRMED);
    expect(confirmed.confirmation?.confirmationId).toBe("confirmation-1");
    expect(confirmed.confirmation).toMatchObject({
      procedure: "TOMA DE HUELLAS",
      office: "TEST OFFICE",
      appointmentDate: "2026-08-04",
      appointmentTime: "09:30",
    });
    expect(confirmed.receipt.status).toBe(ReceiptStatus.PENDING);

    const retryReceipt = updateReceipt(confirmed, {
      status: ReceiptStatus.RETRY_REQUIRED,
      receiptRef: null,
      updatedAt: "2026-07-20T10:04:00.000Z",
    });
    expect(retryReceipt.status).toBe(BookingCaseStatus.CONFIRMED);
    expect(retryReceipt.confirmation).toEqual(confirmed.confirmation);
    expect(retryReceipt.receipt.status).toBe(ReceiptStatus.RETRY_REQUIRED);

    const saved = updateReceipt(retryReceipt, {
      status: ReceiptStatus.SAVED,
      receiptRef: "vault://receipts/confirmation-1.pdf",
      updatedAt: "2026-07-20T10:05:00.000Z",
    });
    expect(saved.status).toBe(BookingCaseStatus.CONFIRMED);
    expect(saved.confirmation).toEqual(confirmed.confirmation);
    expect(saved.receipt.status).toBe(ReceiptStatus.SAVED);
  });

  it("records a confirmed cancellation while preserving its appointment evidence", () => {
    const confirmed = recordAppointmentConfirmation(
      createBookingCase(bookingInput()),
      {
        confirmationId: "confirmation-1",
        source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
        confirmedAt: "2026-07-20T10:03:00.000Z",
        appointmentAt: "2026-08-04T09:30:00.000Z",
      },
    );

    const pending = recordAppointmentCancellationPending(
      confirmed,
      "2026-07-20T10:05:00.000Z",
    );
    expect(pending.status).toBe(BookingCaseStatus.CANCELLATION_PENDING);

    const cancelled = recordAppointmentCancellation(
      pending,
      "2026-07-20T10:06:00.000Z",
    );

    expect(cancelled.status).toBe(BookingCaseStatus.CANCELLED);
    expect(cancelled.updatedAt).toBe("2026-07-20T10:06:00.000Z");
    expect(cancelled.confirmation).toEqual(confirmed.confirmation);
    expect(() =>
      recordAppointmentCancellation(
        confirmed,
        "2026-07-20T10:06:00.000Z",
      )
    ).toThrow(/pending cancellation/i);
  });

  it("does not allow a receipt to prove an appointment by itself", () => {
    const bookingCase = createBookingCase(bookingInput());

    expect(() =>
      updateReceipt(bookingCase, {
        status: ReceiptStatus.SAVED,
        receiptRef: "vault://receipts/unverified.pdf",
        updatedAt: "2026-07-20T10:05:00.000Z",
      }),
    ).toThrow("confirmed appointment");
  });

  it("persists a case-wide submit fence across run takeover and unknown commit", () => {
    const original = createBookingCase(bookingInput());
    const dispatched = reserveFinalSubmission(
      original,
      "run-old",
      "2026-07-20T10:01:00.000Z",
    );
    const unknown = markBookingCaseCommitUnknown(
      dispatched,
      "2026-07-20T10:02:00.000Z",
    );

    expect(unknown.status).toBe(BookingCaseStatus.RECONCILIATION_REQUIRED);
    expect(unknown.submission).toEqual({
      count: 1,
      dispatchedAt: "2026-07-20T10:01:00.000Z",
      dispatchedByRunId: "run-old",
    });
    expect(() =>
      reserveFinalSubmission(unknown, "run-new", "2026-07-20T10:03:00.000Z"),
    ).toThrow("already been dispatched");
  });
});
