import { describe, expect, it } from "vitest";

import { AppointmentIntent, createAuthorizationRecord } from "../../src/domain/index.js";

describe("AuthorizationRecord", () => {
  const valid = {
    schemaVersion: "1" as const,
    authorizationId: "auth-1",
    bookingCaseId: "case-1",
    applicantRef: "vault://applicants/me",
    operation: AppointmentIntent.CREATE_NEW,
    intentFingerprint:
      "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    allowWebsiteNavigation: true,
    allowFinalSubmit: true,
    issuedAt: "2026-07-20T10:00:00.000Z",
    expiresAt: "2026-07-21T10:00:00.000Z",
    revokedAt: null,
  };

  it("normalizes and returns the stable loader/verifier contract", () => {
    expect(createAuthorizationRecord(valid)).toEqual(valid);
  });

  it("rejects null, arrays and unknown operations", () => {
    expect(() => createAuthorizationRecord(null)).toThrow(/object/i);
    expect(() => createAuthorizationRecord([])).toThrow(/object/i);
    expect(() =>
      createAuthorizationRecord({ ...valid, operation: "UNKNOWN" }),
    ).toThrow(/operation/i);
  });

  it("requires sha256 fingerprint binding to the canonical intent", () => {
    expect(() =>
      createAuthorizationRecord({ ...valid, intentFingerprint: "not-a-hash" }),
    ).toThrow("intentFingerprint");
  });

  it("rejects expiry at or before issuance", () => {
    expect(() =>
      createAuthorizationRecord({ ...valid, expiresAt: valid.issuedAt }),
    ).toThrow("expiresAt");
  });

  it("never permits RECOVER_EXISTING to dispatch a final submit", () => {
    expect(() =>
      createAuthorizationRecord({
        ...valid,
        operation: AppointmentIntent.RECOVER_EXISTING,
        allowFinalSubmit: true,
      }),
    ).toThrow("RECOVER_EXISTING");
  });

  it("requires actual booleans instead of truthy coercion", () => {
    expect(() =>
      createAuthorizationRecord({
        ...valid,
        allowFinalSubmit: "true" as unknown as boolean,
      }),
    ).toThrow("allowFinalSubmit");
  });

  it("strictly parses schema fields instead of accepting JSON-shaped lookalikes", () => {
    expect(() =>
      createAuthorizationRecord({ ...valid, schemaVersion: "2" } as unknown),
    ).toThrow("schemaVersion");
    expect(() =>
      createAuthorizationRecord({ ...valid, unexpected: true } as unknown),
    ).toThrow(/unexpected/i);
    expect(() =>
      createAuthorizationRecord({ ...valid, allowWebsiteNavigation: "true" } as unknown),
    ).toThrow("allowWebsiteNavigation");
  });

  it("requires canonical, real and finite timestamps", () => {
    expect(() =>
      createAuthorizationRecord({
        ...valid,
        issuedAt: "2026-02-30T10:00:00.000Z",
      } as unknown),
    ).toThrow("issuedAt");
    expect(() =>
      createAuthorizationRecord({ ...valid, expiresAt: "tomorrow" } as unknown),
    ).toThrow("expiresAt");
  });

  it("rejects malformed or chronologically impossible revocation metadata", () => {
    expect(() =>
      createAuthorizationRecord({ ...valid, revokedAt: "invalid" } as unknown),
    ).toThrow("revokedAt");
    expect(() =>
      createAuthorizationRecord({
        ...valid,
        revokedAt: "2026-07-20T09:59:59.999Z",
      }),
    ).toThrow(/revokedAt/i);
  });
});
