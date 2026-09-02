import { createHash } from "node:crypto";

import type { BookingCase } from "../domain/index.js";
import {
  appointmentApplicantHash,
  candidateMatchesPreferences,
} from "../booking/baseline-guard.js";
import {
  appointmentDateIsIdeal,
  appointmentPreferenceTier,
  appointmentTimeIsIdeal,
  type AppointmentPreferenceTier,
} from "../domain/index.js";
import { SubmitPermitError } from "./errors.js";
import type {
  ReviewSummaryObservation,
  VerifiedReviewSummary,
} from "./types.js";

export interface VerifiedReviewSummaryWithPreferences
  extends VerifiedReviewSummary {
  readonly preferenceTier?: AppointmentPreferenceTier;
  readonly idealDate?: boolean;
  readonly idealTime?: boolean;
}

export function reviewSummaryEvidenceHash(
  summary: ReviewSummaryObservation,
): string {
  const canonical = JSON.stringify({
    applicantHash: summary.applicantHash,
    procedure: summary.procedure.trim(),
    office: summary.office.trim(),
    date: summary.date,
    time: summary.time,
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export class ReviewSummaryVerifier {
  public verify(
    bookingCase: BookingCase,
    summary: ReviewSummaryObservation,
  ): VerifiedReviewSummaryWithPreferences {
    if (summary.applicantHash !== appointmentApplicantHash(bookingCase)) {
      throw new SubmitPermitError(
        "PERMIT_INVALID",
        "review summary applicant does not match the booking case",
      );
    }
    const candidate = {
      locator: "review-only",
      documentType: bookingCase.documentType,
      documentNumber: bookingCase.documentNumber,
      procedure: summary.procedure,
      office: summary.office,
      date: summary.date,
      time: summary.time,
    };
    if (!candidateMatchesPreferences(bookingCase, candidate)) {
      throw new SubmitPermitError(
        "PERMIT_INVALID",
        "review summary procedure, office, date or time is outside the booking case",
      );
    }
    const verified = {
      summary: structuredClone(summary),
      hash: reviewSummaryEvidenceHash(summary),
    };
    // Legacy BookingCase values have no normalized window and retain their
    // exact historical return shape. New preference-aware cases expose the
    // classification that was checked so continuation/recovery can use the
    // same facts as slot selection.
    if (bookingCase.appointmentWindow === undefined) return verified;
    const preferenceTier = appointmentPreferenceTier(
      summary,
      bookingCase.appointmentWindow,
    );
    if (preferenceTier === null) {
      throw new SubmitPermitError(
        "PERMIT_INVALID",
        "review summary date or time could not be parsed",
      );
    }
    return {
      ...verified,
      preferenceTier,
      idealDate: appointmentDateIsIdeal(
        summary.date,
        bookingCase.appointmentWindow,
      ),
      idealTime: appointmentTimeIsIdeal(
        summary.time,
        bookingCase.appointmentWindow,
      ),
    };
  }
}
