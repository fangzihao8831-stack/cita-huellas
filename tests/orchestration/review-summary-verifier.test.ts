import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  AppointmentPreferenceTier,
  createBookingCase,
} from "../../src/domain/index.js";
import { appointmentApplicantHash } from "../../src/booking/index.js";
import {
  ReviewSummaryVerifier,
  reviewSummaryEvidenceHash,
} from "../../src/orchestration/review-summary-verifier.js";

const bookingCase = createBookingCase({
  caseId: "review-case",
  documentType: "NIE",
  documentNumber: "SYNTHETIC",
  fullName: "SYNTHETIC PERSON",
  nationality: "TEST",
  phone: "000000000",
  email: "person@example.test",
  provincePreference: "ASTURIAS",
  procedure: "TOMA DE HUELLAS",
  acceptableOffices: ["TEST OFFICE"],
  acceptableDates: ["2026-08-01"],
  acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
  appointmentIntent: AppointmentIntent.CREATE_NEW,
  existingAppointmentLocator: null,
  authorizationRecord: null,
  status: BookingCaseStatus.READY,
  nextRunAt: null,
  now: "2026-07-20T10:00:00.000Z",
});

const summary = {
  applicantHash: appointmentApplicantHash(bookingCase),
  procedure: bookingCase.procedure,
  office: "TEST OFFICE",
  date: "2026-08-01",
  time: "09:30",
};

describe("ReviewSummaryVerifier", () => {
  it("returns a stable hash only after every structured field matches", () => {
    expect(new ReviewSummaryVerifier().verify(bookingCase, summary)).toEqual({
      summary,
      hash: reviewSummaryEvidenceHash(summary),
    });
  });

  it("rejects identity and appointment preference mismatches", () => {
    expect(() =>
      new ReviewSummaryVerifier().verify(bookingCase, {
        ...summary,
        applicantHash: `sha256:${"0".repeat(64)}`,
      }),
    ).toThrow(/applicant/i);
    expect(() =>
      new ReviewSummaryVerifier().verify(bookingCase, {
        ...summary,
        office: "OTHER OFFICE",
      }),
    ).toThrow(/procedure, office, date or time/i);
  });

  it("accepts an ideal date even when the selected horario is outside its preferred range", async () => {
    const configured = createBookingCase({
      caseId: "review-window-case",
      documentType: "NIE",
      documentNumber: "SYNTHETIC",
      fullName: "SYNTHETIC PERSON",
      nationality: "TEST",
      phone: "000000000",
      email: "person@example.test",
      provincePreference: "ASTURIAS",
      procedure: "TOMA DE HUELLAS",
      acceptableOffices: ["TEST OFFICE"],
      acceptableDates: ["2026-08-01"],
      acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
      appointmentWindow: {
        dateFrom: "2026-08-01",
        dateTo: "2026-08-01",
        dailyTimeRanges: [{ start: "09:00", end: "10:00" }],
      },
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord: null,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      now: "2026-07-20T10:00:00.000Z",
    });

    expect(new ReviewSummaryVerifier().verify(configured, {
      ...summary,
      time: "14:00",
      applicantHash: appointmentApplicantHash(configured),
    })).toMatchObject({
      summary: { date: "2026-08-01", time: "14:00" },
      preferenceTier: AppointmentPreferenceTier.IDEAL_DATE_OTHER_TIME,
      idealDate: true,
      idealTime: false,
    });
  });
});
