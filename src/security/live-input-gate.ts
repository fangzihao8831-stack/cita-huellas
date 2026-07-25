import {
  AppointmentIntent,
  BookingCaseStatus,
  ReceiptStatus,
  RunOutcome,
  createAuthorizationRecord,
  createBookingCase,
  normalizeConfirmation,
  type BookingCase,
} from "../domain/index.js";
import { AuthorizationVerifier } from "./authorization-verifier.js";
import { EncryptedJsonStore } from "./encrypted-json-store.js";

const REQUIRED = [
  "LIVE_ACCEPTANCE",
  "BOOKING_CASE_URI",
  "BOOKING_CASE_KEY_REF",
  "BOOKING_CASE_ID",
  "INTERACTION_PROVIDER_KIND",
  "INTERACTION_PROVIDER_URI",
] as const;

export type LiveEnvironment = Partial<Record<(typeof REQUIRED)[number], string>>;

export type LivePreparation =
  | { readonly outcome: RunOutcome; readonly bookingCase?: never }
  | { readonly outcome: null; readonly bookingCase: BookingCase };

export class LiveInputGate {
  constructor(
    private readonly dependencies: {
      readonly resolveKey: (reference: string) => Promise<Buffer>;
      readonly authorizationVerifier?: AuthorizationVerifier;
    },
  ) {}

  async prepare(environment: LiveEnvironment, now: Date): Promise<LivePreparation> {
    if (
      REQUIRED.some((key) => !environment[key]) ||
      environment.LIVE_ACCEPTANCE !== "YES"
    ) {
      return { outcome: RunOutcome.LIVE_INPUT_MISSING };
    }
    if (
      environment.INTERACTION_PROVIDER_KIND !== "PRODUCTION" ||
      !environment.INTERACTION_PROVIDER_URI
    ) {
      return { outcome: RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING };
    }
    try {
      const key = await this.dependencies.resolveKey(
        environment.BOOKING_CASE_KEY_REF!,
      );
      const envelope = await new EncryptedJsonStore(key).read<{
        cases: readonly BookingCase[];
      }>(environment.BOOKING_CASE_URI!);
      const matches = envelope.cases.filter(
        ({ caseId }) => caseId === environment.BOOKING_CASE_ID,
      );
      if (matches.length !== 1) return { outcome: RunOutcome.LIVE_INPUT_INVALID };
      const raw = matches[0]!;
      const authorizationRecord = createAuthorizationRecord(
        raw.authorizationRecord as unknown,
      );
      const normalizedInitial = createBookingCase({
        ...raw,
        acceptableOffices: raw.acceptableOffices,
        acceptableDates: raw.acceptableDates,
        acceptableTimeRanges: raw.acceptableTimeRanges,
        authorizationRecord,
        now: raw.createdAt,
      });
      if (!Object.values(BookingCaseStatus).includes(raw.status)) {
        throw new Error("invalid booking case status");
      }
      if (!Object.values(ReceiptStatus).includes(raw.receipt.status)) {
        throw new Error("invalid receipt status");
      }
      if (!Number.isSafeInteger(raw.revision) || raw.revision < 0) {
        throw new Error("invalid booking case revision");
      }
      if (![0, 1].includes(raw.submission.count)) {
        throw new Error("invalid submission count");
      }
      if (
        (raw.submission.count === 0 &&
          (raw.submission.dispatchedAt !== null ||
            raw.submission.dispatchedByRunId !== null)) ||
        (raw.submission.count === 1 &&
          (!raw.submission.dispatchedAt || !raw.submission.dispatchedByRunId))
      ) {
        throw new Error("invalid submission fence");
      }
      const bookingCase: BookingCase = {
        ...normalizedInitial,
        status: raw.status,
        confirmation:
          raw.confirmation === null
            ? null
            : normalizeConfirmation(raw.confirmation),
        receipt: structuredClone(raw.receipt),
        submission: structuredClone(raw.submission),
        revision: raw.revision,
        updatedAt: raw.updatedAt,
      };
      if (
        bookingCase.appointmentIntent === AppointmentIntent.RECOVER_EXISTING &&
        bookingCase.existingAppointmentLocator === null
      ) {
        return { outcome: RunOutcome.LIVE_INPUT_INVALID };
      }
      if (bookingCase.status !== BookingCaseStatus.CONFIRMED) {
        const verification = (
          this.dependencies.authorizationVerifier ?? new AuthorizationVerifier()
        ).verify(bookingCase, now);
        if (!verification.valid) return { outcome: RunOutcome.LIVE_INPUT_INVALID };
      }
      return { outcome: null, bookingCase };
    } catch {
      return { outcome: RunOutcome.LIVE_INPUT_INVALID };
    }
  }
}
