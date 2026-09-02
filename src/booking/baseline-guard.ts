import { createHash } from "node:crypto";

import {
  AppointmentIntent,
  appointmentPreferenceTier,
  type BookingCase,
} from "../domain/index.js";
import { normalizeText } from "../recognition/normalize.js";

export interface AppointmentCandidate {
  readonly locator: string;
  readonly documentType: string;
  readonly documentNumber: string;
  readonly procedure: string;
  readonly office: string;
  readonly date: string;
  readonly time: string;
}

interface SanitizedAppointmentRecord {
  readonly locatorHash: string;
  readonly applicantHash: string;
  readonly procedure: string;
  readonly office: string;
  readonly date: string;
  readonly time: string;
}

export interface BaselineSnapshot {
  readonly checkedAt: string;
  readonly appointments: readonly SanitizedAppointmentRecord[];
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export const appointmentLocatorHash = digest;

export function appointmentApplicantHash(value: {
  readonly documentType: string;
  readonly documentNumber: string;
}): string {
  return digest(`${normalizeText(value.documentType)}:${normalizeText(value.documentNumber)}`);
}

export function candidateMatchesPreferences(
  bookingCase: BookingCase,
  candidate: AppointmentCandidate,
): boolean {
  const officeMatches =
    bookingCase.acceptableOffices.length === 0 ||
    bookingCase.acceptableOffices.some(
      (office) => normalizeText(office) === normalizeText(candidate.office),
    );
  const tier = appointmentPreferenceTier(
    candidate,
    bookingCase.appointmentWindow,
  );
  if (tier === null) return false;
  // A normalized appointment window is a ranking policy, not a hard filter:
  // every valid date/time remains eligible, including an ideal date at an
  // outside preferred horario and an outside-date fallback. Legacy cases that
  // have no window retain their historical allow-list semantics.
  const legacyDateMatches = bookingCase.appointmentWindow !== undefined ||
    bookingCase.acceptableDates.length === 0 ||
    bookingCase.acceptableDates.includes(candidate.date);
  const legacyTimeMatches = bookingCase.appointmentWindow !== undefined ||
    bookingCase.acceptableTimeRanges.length === 0 ||
    bookingCase.acceptableTimeRanges.some(
      ({ start, end }) => candidate.time >= start && candidate.time <= end,
    );
  return (
    normalizeText(bookingCase.procedure) === normalizeText(candidate.procedure) &&
    officeMatches &&
    legacyDateMatches &&
    legacyTimeMatches
  );
}

export function sanitizeBaseline(
  candidates: readonly AppointmentCandidate[],
  checkedAt: string,
): BaselineSnapshot {
  return {
    checkedAt,
    appointments: candidates.map((candidate) => ({
      locatorHash: digest(candidate.locator),
      applicantHash: appointmentApplicantHash(candidate),
      procedure: normalizeText(candidate.procedure),
      office: normalizeText(candidate.office),
      date: candidate.date,
      time: candidate.time,
    })),
  };
}

export type BaselineGuardDecision =
  | { readonly kind: "CREATE"; readonly finalSubmitCount: 1 }
  | { readonly kind: "RECOVER"; readonly finalSubmitCount: 0; readonly candidate: AppointmentCandidate }
  | {
      readonly kind: "ACTION_REQUIRED";
      readonly reason:
        | "RECOVERY_LOCATOR_MISSING"
        | "LOCATOR_NOT_FOUND"
        | "LOCATOR_NOT_UNIQUE"
        | "APPLICANT_MISMATCH"
        | "PREFERENCES_MISMATCH"
        | "DUPLICATE_EXISTS";
      readonly finalSubmitCount: 0;
    };

export class BaselineGuard {
  evaluate(
    bookingCase: BookingCase,
    candidates: readonly AppointmentCandidate[],
  ): BaselineGuardDecision {
    const identity = appointmentApplicantHash(bookingCase);
    if (bookingCase.appointmentIntent === AppointmentIntent.RECOVER_EXISTING) {
      if (!bookingCase.existingAppointmentLocator) {
        return {
          kind: "ACTION_REQUIRED",
          reason: "RECOVERY_LOCATOR_MISSING",
          finalSubmitCount: 0,
        };
      }
      const locatorHash = digest(bookingCase.existingAppointmentLocator);
      const located = candidates.filter(
        (candidate) => digest(candidate.locator) === locatorHash,
      );
      if (located.length === 0) {
        return { kind: "ACTION_REQUIRED", reason: "LOCATOR_NOT_FOUND", finalSubmitCount: 0 };
      }
      if (located.length !== 1) {
        return { kind: "ACTION_REQUIRED", reason: "LOCATOR_NOT_UNIQUE", finalSubmitCount: 0 };
      }
      const match = located[0]!;
      if (appointmentApplicantHash(match) !== identity) {
        return { kind: "ACTION_REQUIRED", reason: "APPLICANT_MISMATCH", finalSubmitCount: 0 };
      }
      if (!candidateMatchesPreferences(bookingCase, match)) {
        return { kind: "ACTION_REQUIRED", reason: "PREFERENCES_MISMATCH", finalSubmitCount: 0 };
      }
      return { kind: "RECOVER", finalSubmitCount: 0, candidate: structuredClone(match) };
    }

    const duplicate = candidates.some(
      (item) =>
        appointmentApplicantHash(item) === identity &&
        candidateMatchesPreferences(bookingCase, item),
    );
    if (duplicate) {
      return { kind: "ACTION_REQUIRED", reason: "DUPLICATE_EXISTS", finalSubmitCount: 0 };
    }
    return { kind: "CREATE", finalSubmitCount: 1 };
  }
}
