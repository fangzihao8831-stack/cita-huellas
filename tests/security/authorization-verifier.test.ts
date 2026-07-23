import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  createAuthorizationRecord,
  createBookingCase,
} from "../../src/domain/index.js";
import {
  applicantReference,
  AuthorizationVerifier,
  intentFingerprint,
} from "../../src/security/authorization-verifier.js";

function makeCase() {
  const input = {
    caseId: "case-1",
    documentType: "NIE",
    documentNumber: "TEST-DOCUMENT",
    fullName: "TEST PERSON",
    nationality: "TEST",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "POLICIA_TOMA_DE_HUELLAS",
    acceptableOffices: ["TEST-OFFICE"],
    acceptableDates: ["2026-08-01"],
    acceptableTimeRanges: [{ start: "09:00", end: "12:00" }],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  } as const;
  const provisional = createBookingCase({ ...input, authorizationRecord: null });
  return createBookingCase({
    ...input,
    authorizationRecord: createAuthorizationRecord({
      schemaVersion: "1",
      authorizationId: "authorization-1",
      bookingCaseId: input.caseId,
      applicantRef: applicantReference(provisional),
      operation: input.appointmentIntent,
      intentFingerprint: intentFingerprint(provisional),
      allowWebsiteNavigation: true,
      allowFinalSubmit: true,
      issuedAt: "2026-07-20T09:00:00.000Z",
      expiresAt: "2026-07-21T09:00:00.000Z",
      revokedAt: null,
    }),
  });
}

describe("AuthorizationVerifier", () => {
  it("verifies all case, applicant, operation and intent bindings", () => {
    expect(
      new AuthorizationVerifier().verify(
        makeCase(),
        new Date("2026-07-20T12:00:00.000Z"),
      ),
    ).toEqual({ valid: true });
  });

  it("rejects expiry, revocation and changed intent", () => {
    const verifier = new AuthorizationVerifier();
    expect(
      verifier.verify(makeCase(), new Date("2026-07-22T12:00:00.000Z")),
    ).toMatchObject({ valid: false, reason: "EXPIRED" });
    const revoked = makeCase();
    revoked.authorizationRecord!.revokedAt = "2026-07-20T11:00:00.000Z";
    expect(
      verifier.verify(revoked, new Date("2026-07-20T12:00:00.000Z")),
    ).toMatchObject({ valid: false, reason: "REVOKED" });
    const changed = makeCase();
    changed.provincePreference = "BARCELONA";
    expect(
      verifier.verify(changed, new Date("2026-07-20T12:00:00.000Z")),
    ).toMatchObject({ valid: false, reason: "INTENT_MISMATCH" });
  });

  it("enforces issuedAt <= now < expiresAt at both boundaries", () => {
    const verifier = new AuthorizationVerifier();
    expect(
      verifier.verify(makeCase(), new Date("2026-07-20T08:59:59.999Z")),
    ).toEqual({ valid: false, reason: "NOT_YET_VALID" });
    expect(
      verifier.verify(makeCase(), new Date("2026-07-20T09:00:00.000Z")),
    ).toEqual({ valid: true });
    expect(
      verifier.verify(makeCase(), new Date("2026-07-21T08:59:59.999Z")),
    ).toEqual({ valid: true });
    expect(
      verifier.verify(makeCase(), new Date("2026-07-21T09:00:00.000Z")),
    ).toEqual({ valid: false, reason: "EXPIRED" });
  });

  it("re-parses a mutated record and rejects invalid time data or clock values", () => {
    const invalidRecord = makeCase();
    invalidRecord.authorizationRecord!.allowFinalSubmit = "true" as unknown as boolean;
    expect(
      new AuthorizationVerifier().verify(
        invalidRecord,
        new Date("2026-07-20T12:00:00.000Z"),
      ),
    ).toEqual({ valid: false, reason: "INVALID_RECORD" });

    expect(new AuthorizationVerifier().verify(makeCase(), new Date("invalid"))).toEqual({
      valid: false,
      reason: "INVALID_TIME",
    });
  });

  it.each([
    ["CASE_MISMATCH", (value: ReturnType<typeof makeCase>) => {
      value.authorizationRecord!.bookingCaseId = "other-case";
    }],
    ["APPLICANT_MISMATCH", (value: ReturnType<typeof makeCase>) => {
      value.documentNumber = "CHANGED";
    }],
    ["OPERATION_MISMATCH", (value: ReturnType<typeof makeCase>) => {
      value.authorizationRecord!.operation = AppointmentIntent.RECOVER_EXISTING;
      value.authorizationRecord!.allowFinalSubmit = false;
    }],
    ["NAVIGATION_NOT_ALLOWED", (value: ReturnType<typeof makeCase>) => {
      value.authorizationRecord!.allowWebsiteNavigation = false;
    }],
    ["SUBMIT_NOT_ALLOWED", (value: ReturnType<typeof makeCase>) => {
      value.authorizationRecord!.allowFinalSubmit = false;
    }],
  ] as const)("rejects the %s binding/permission failure", (reason, mutate) => {
    const value = makeCase();
    mutate(value);
    expect(
      new AuthorizationVerifier().verify(
        value,
        new Date("2026-07-20T12:00:00.000Z"),
      ),
    ).toEqual({ valid: false, reason });
  });

  it("rejects a missing authorization", () => {
    const value = makeCase();
    value.authorizationRecord = null;
    expect(new AuthorizationVerifier().verify(value)).toEqual({
      valid: false,
      reason: "MISSING",
    });
  });
});
