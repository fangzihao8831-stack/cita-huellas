import { createHash } from "node:crypto";

import type { BookingCase } from "../domain/index.js";
import {
  appointmentApplicantHash,
  candidateMatchesPreferences,
} from "../booking/baseline-guard.js";
import { SubmitPermitError } from "./errors.js";
import type {
  ReviewSummaryObservation,
  VerifiedReviewSummary,
} from "./types.js";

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
  ): VerifiedReviewSummary {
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
    return {
      summary: structuredClone(summary),
      hash: reviewSummaryEvidenceHash(summary),
    };
  }
}
