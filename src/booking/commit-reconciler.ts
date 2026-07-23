import type { BookingCase } from "../domain/index.js";
import {
  appointmentApplicantHash,
  appointmentLocatorHash,
  candidateMatchesPreferences,
  type AppointmentCandidate,
  type BaselineSnapshot,
} from "./baseline-guard.js";

export type ReconciliationDecision =
  | {
      readonly kind: "CONFIRMED";
      readonly locator: string;
      readonly candidate: AppointmentCandidate;
      readonly finalSubmitCount: 0;
    }
  | { readonly kind: "UNKNOWN"; readonly finalSubmitCount: 0 }
  | { readonly kind: "SLOT_LOST"; readonly finalSubmitCount: 0 };

export class CommitReconciler {
  reconcile(input: {
    readonly bookingCase: BookingCase;
    readonly baseline: BaselineSnapshot;
    readonly current: readonly AppointmentCandidate[];
    readonly queryAuthoritative: boolean;
    readonly originalSlotStillValid: boolean;
  }): ReconciliationDecision {
    if (input.bookingCase.submission.count !== 1) {
      throw new Error("commit reconciliation requires a dispatched submit");
    }
    const oldLocators = new Set(
      input.baseline.appointments.map(({ locatorHash }) => locatorHash),
    );
    const applicant = appointmentApplicantHash(input.bookingCase);
    const newMatches = input.current.filter(
      (candidate) =>
        !oldLocators.has(appointmentLocatorHash(candidate.locator)) &&
        appointmentApplicantHash(candidate) === applicant &&
        candidateMatchesPreferences(input.bookingCase, candidate),
    );
    if (newMatches.length === 1) {
      const candidate = newMatches[0]!;
      return {
        kind: "CONFIRMED",
        locator: candidate.locator,
        candidate: structuredClone(candidate),
        finalSubmitCount: 0,
      };
    }
    if (newMatches.length > 1) return { kind: "UNKNOWN", finalSubmitCount: 0 };
    if (
      input.queryAuthoritative &&
      input.current.length === 0 &&
      !input.originalSlotStillValid
    ) {
      return { kind: "SLOT_LOST", finalSubmitCount: 0 };
    }
    return { kind: "UNKNOWN", finalSubmitCount: 0 };
  }
}
