import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
  RunOutcome,
  createAuthorizationRecord,
  createBookingCase,
} from "../../src/domain/index.js";
import {
  applicantReference,
  intentFingerprint,
} from "../../src/security/authorization-verifier.js";
import { EncryptedJsonStore } from "../../src/security/encrypted-json-store.js";
import { LiveInputGate } from "../../src/security/live-input-gate.js";

function caseWithoutAuthorization(intent = AppointmentIntent.CREATE_NEW) {
  return createBookingCase({
    caseId: "case-1",
    documentType: "NIE",
    documentNumber: "TEST-DOCUMENT",
    fullName: "TEST PERSON",
    nationality: "TEST",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "POLICIA_TOMA_DE_HUELLAS",
    acceptableOffices: [],
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: intent,
    existingAppointmentLocator: null,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  });
}

function authorize(bookingCase: ReturnType<typeof caseWithoutAuthorization>) {
  bookingCase.authorizationRecord = createAuthorizationRecord({
    schemaVersion: "1",
    authorizationId: "authorization-1",
    bookingCaseId: bookingCase.caseId,
    applicantRef: applicantReference(bookingCase),
    operation: bookingCase.appointmentIntent,
    intentFingerprint: intentFingerprint(bookingCase),
    allowWebsiteNavigation: true,
    allowFinalSubmit: bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW,
    issuedAt: "2026-07-20T09:00:00.000Z",
    expiresAt: "2026-07-21T09:00:00.000Z",
    revokedAt: null,
  });
  return bookingCase;
}

describe("LiveInputGate", () => {
  it("returns LIVE_INPUT_MISSING before reading keys or creating a browser", async () => {
    const resolveKey = vi.fn();
    const result = await new LiveInputGate({ resolveKey }).prepare({}, new Date());
    expect(result).toEqual({ outcome: RunOutcome.LIVE_INPUT_MISSING });
    expect(resolveKey).not.toHaveBeenCalled();
  });

  it("rejects fake/missing production interaction configuration before navigation", async () => {
    const result = await new LiveInputGate({ resolveKey: vi.fn() }).prepare(
      {
        LIVE_ACCEPTANCE: "YES",
        BOOKING_CASE_URI: "file:///unused",
        BOOKING_CASE_KEY_REF: "env:KEY",
        BOOKING_CASE_ID: "case-1",
        INTERACTION_PROVIDER_KIND: "FAKE",
        INTERACTION_PROVIDER_URI: "local://fake",
      },
      new Date(),
    );
    expect(result).toEqual({
      outcome: RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING,
    });
  });

  it("rejects RECOVER_EXISTING without a locator before browser creation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-live-"));
    const uri = pathToFileURL(join(directory, "cases.enc.json")).href;
    const key = randomBytes(32);
    const bookingCase = authorize(caseWithoutAuthorization(AppointmentIntent.RECOVER_EXISTING));
    await new EncryptedJsonStore(key).write(uri, { cases: [bookingCase] });
    const result = await new LiveInputGate({ resolveKey: async () => key }).prepare(
      {
        LIVE_ACCEPTANCE: "YES",
        BOOKING_CASE_URI: uri,
        BOOKING_CASE_KEY_REF: "env:KEY",
        BOOKING_CASE_ID: "case-1",
        INTERACTION_PROVIDER_KIND: "PRODUCTION",
        INTERACTION_PROVIDER_URI: "https://provider.invalid/events",
      },
      new Date("2026-07-20T12:00:00.000Z"),
    );
    expect(result).toEqual({ outcome: RunOutcome.LIVE_INPUT_INVALID });
  });

  it("loads exactly one valid encrypted BookingCase", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-live-"));
    const uri = pathToFileURL(join(directory, "cases.enc.json")).href;
    const key = randomBytes(32);
    const bookingCase = authorize(caseWithoutAuthorization());
    await new EncryptedJsonStore(key).write(uri, { cases: [bookingCase] });
    const result = await new LiveInputGate({ resolveKey: async () => key }).prepare(
      {
        LIVE_ACCEPTANCE: "YES",
        BOOKING_CASE_URI: uri,
        BOOKING_CASE_KEY_REF: "env:KEY",
        BOOKING_CASE_ID: "case-1",
        INTERACTION_PROVIDER_KIND: "PRODUCTION",
        INTERACTION_PROVIDER_URI: "https://provider.invalid/events",
      },
      new Date("2026-07-20T12:00:00.000Z"),
    );
    expect(result.outcome).toBeNull();
    expect(result.bookingCase?.caseId).toBe("case-1");
  });

  it("allows an expired confirmed case only for local receipt recovery", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-live-"));
    const uri = pathToFileURL(join(directory, "cases.enc.json")).href;
    const key = randomBytes(32);
    const bookingCase = authorize(caseWithoutAuthorization());
    bookingCase.status = BookingCaseStatus.CONFIRMED;
    bookingCase.confirmation = {
      confirmationId: "CONFIRMED-LOCATOR-1",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T10:00:00.000Z",
      appointmentAt: null,
    };
    bookingCase.receipt = {
      status: ReceiptStatus.RETRY_REQUIRED,
      receiptRef: null,
      updatedAt: "2026-07-20T10:00:00.000Z",
    };
    await new EncryptedJsonStore(key).write(uri, { cases: [bookingCase] });

    const result = await new LiveInputGate({ resolveKey: async () => key }).prepare(
      {
        LIVE_ACCEPTANCE: "YES",
        BOOKING_CASE_URI: uri,
        BOOKING_CASE_KEY_REF: "env:KEY",
        BOOKING_CASE_ID: "case-1",
        INTERACTION_PROVIDER_KIND: "PRODUCTION",
        INTERACTION_PROVIDER_URI: "https://provider.invalid/events",
      },
      new Date("2026-08-20T12:00:00.000Z"),
    );

    expect(result.outcome).toBeNull();
    expect(result.bookingCase?.status).toBe(BookingCaseStatus.CONFIRMED);
  });

  it.each([
    ["string boolean", { allowFinalSubmit: "true" }],
    ["wrong schema", { schemaVersion: "2" }],
    ["unexpected schema field", { unexpected: "field" }],
    ["invalid issuance", { issuedAt: "2026-02-30T10:00:00.000Z" }],
    ["invalid revocation", { revokedAt: "not-a-timestamp" }],
    [
      "future issuance",
      {
        issuedAt: "2026-07-20T13:00:00.000Z",
        expiresAt: "2026-07-21T13:00:00.000Z",
      },
    ],
    ["effective revocation", { revokedAt: "2026-07-20T11:00:00.000Z" }],
  ])("strictly rejects %s authorization JSON before live navigation", async (_label, mutation) => {
    const directory = await mkdtemp(join(tmpdir(), "cita-live-"));
    const uri = pathToFileURL(join(directory, "cases.enc.json")).href;
    const key = randomBytes(32);
    const bookingCase = authorize(caseWithoutAuthorization());
    bookingCase.authorizationRecord = {
      ...bookingCase.authorizationRecord!,
      ...mutation,
    } as typeof bookingCase.authorizationRecord;
    await new EncryptedJsonStore(key).write(uri, { cases: [bookingCase] });

    const result = await new LiveInputGate({ resolveKey: async () => key }).prepare(
      {
        LIVE_ACCEPTANCE: "YES",
        BOOKING_CASE_URI: uri,
        BOOKING_CASE_KEY_REF: "env:KEY",
        BOOKING_CASE_ID: "case-1",
        INTERACTION_PROVIDER_KIND: "PRODUCTION",
        INTERACTION_PROVIDER_URI: "https://provider.invalid/events",
      },
      new Date("2026-07-20T12:00:00.000Z"),
    );

    expect(result).toEqual({ outcome: RunOutcome.LIVE_INPUT_INVALID });
  });

  it("rejects duplicate case IDs in the encrypted envelope", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-live-"));
    const uri = pathToFileURL(join(directory, "cases.enc.json")).href;
    const key = randomBytes(32);
    const bookingCase = authorize(caseWithoutAuthorization());
    await new EncryptedJsonStore(key).write(uri, {
      cases: [bookingCase, structuredClone(bookingCase)],
    });
    const result = await new LiveInputGate({ resolveKey: async () => key }).prepare(
      {
        LIVE_ACCEPTANCE: "YES",
        BOOKING_CASE_URI: uri,
        BOOKING_CASE_KEY_REF: "env:KEY",
        BOOKING_CASE_ID: "case-1",
        INTERACTION_PROVIDER_KIND: "PRODUCTION",
        INTERACTION_PROVIDER_URI: "https://provider.invalid/events",
      },
      new Date("2026-07-20T12:00:00.000Z"),
    );
    expect(result).toEqual({ outcome: RunOutcome.LIVE_INPUT_INVALID });
  });
});
