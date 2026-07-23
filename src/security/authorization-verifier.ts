import { createHash } from "node:crypto";

import {
  AppointmentIntent,
  createAuthorizationRecord,
  type AuthorizationRecord,
  type BookingCase,
} from "../domain/index.js";

function hash(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")}`;
}

export function applicantReference(bookingCase: BookingCase): string {
  return hash({
    documentType: bookingCase.documentType,
    documentNumber: bookingCase.documentNumber,
  });
}

export function intentFingerprint(bookingCase: BookingCase): string {
  return hash({
    provincePreference: bookingCase.provincePreference,
    procedure: bookingCase.procedure,
    acceptableOffices: [...bookingCase.acceptableOffices].sort(),
    acceptableDates: [...bookingCase.acceptableDates].sort(),
    acceptableTimeRanges: [...bookingCase.acceptableTimeRanges].sort((a, b) =>
      `${a.start}-${a.end}`.localeCompare(`${b.start}-${b.end}`),
    ),
    appointmentIntent: bookingCase.appointmentIntent,
    existingAppointmentLocator: bookingCase.existingAppointmentLocator,
  });
}

export type AuthorizationFailureReason =
  | "MISSING"
  | "CASE_MISMATCH"
  | "APPLICANT_MISMATCH"
  | "OPERATION_MISMATCH"
  | "INTENT_MISMATCH"
  | "NAVIGATION_NOT_ALLOWED"
  | "SUBMIT_NOT_ALLOWED"
  | "INVALID_RECORD"
  | "INVALID_TIME"
  | "NOT_YET_VALID"
  | "EXPIRED"
  | "REVOKED";

export type AuthorizationVerification =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: AuthorizationFailureReason };

export class AuthorizationVerifier {
  verify(bookingCase: BookingCase, now = new Date()): AuthorizationVerification {
    const unparsedRecord = bookingCase.authorizationRecord;
    if (!unparsedRecord) return { valid: false, reason: "MISSING" };
    const nowMs = now.getTime();
    if (!Number.isFinite(nowMs)) return { valid: false, reason: "INVALID_TIME" };
    let record: AuthorizationRecord;
    try {
      record = createAuthorizationRecord(unparsedRecord);
    } catch {
      return { valid: false, reason: "INVALID_RECORD" };
    }
    if (record.bookingCaseId !== bookingCase.caseId) {
      return { valid: false, reason: "CASE_MISMATCH" };
    }
    if (record.applicantRef !== applicantReference(bookingCase)) {
      return { valid: false, reason: "APPLICANT_MISMATCH" };
    }
    if (record.operation !== bookingCase.appointmentIntent) {
      return { valid: false, reason: "OPERATION_MISMATCH" };
    }
    if (record.intentFingerprint !== intentFingerprint(bookingCase)) {
      return { valid: false, reason: "INTENT_MISMATCH" };
    }
    if (!record.allowWebsiteNavigation) {
      return { valid: false, reason: "NAVIGATION_NOT_ALLOWED" };
    }
    if (
      bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW &&
      !record.allowFinalSubmit
    ) {
      return { valid: false, reason: "SUBMIT_NOT_ALLOWED" };
    }
    if (Date.parse(record.issuedAt) > nowMs) {
      return { valid: false, reason: "NOT_YET_VALID" };
    }
    if (record.revokedAt !== null && Date.parse(record.revokedAt) <= nowMs) {
      return { valid: false, reason: "REVOKED" };
    }
    if (Date.parse(record.expiresAt) <= nowMs) {
      return { valid: false, reason: "EXPIRED" };
    }
    return { valid: true };
  }
}
