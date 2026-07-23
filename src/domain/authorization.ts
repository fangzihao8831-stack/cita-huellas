import { AppointmentIntent } from "./enums.js";
import { requireNonEmptyString } from "./validation.js";

export interface AuthorizationRecord {
  schemaVersion: "1";
  authorizationId: string;
  bookingCaseId: string;
  applicantRef: string;
  operation: AppointmentIntent;
  intentFingerprint: string;
  allowWebsiteNavigation: boolean;
  allowFinalSubmit: boolean;
  issuedAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

const AUTHORIZATION_FIELDS = new Set<keyof AuthorizationRecord>([
  "schemaVersion",
  "authorizationId",
  "bookingCaseId",
  "applicantRef",
  "operation",
  "intentFingerprint",
  "allowWebsiteNavigation",
  "allowFinalSubmit",
  "issuedAt",
  "expiresAt",
  "revokedAt",
]);

/** Strictly parses the untrusted JSON representation used by the live gate. */
export function createAuthorizationRecord(input: unknown): AuthorizationRecord {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("AuthorizationRecord input must be an object");
  }
  const raw = input as Record<string, unknown>;
  for (const field of Object.keys(raw)) {
    if (!AUTHORIZATION_FIELDS.has(field as keyof AuthorizationRecord)) {
      throw new TypeError(`unexpected AuthorizationRecord field: ${field}`);
    }
  }
  if (raw.schemaVersion !== "1") {
    throw new TypeError("schemaVersion must be '1'");
  }
  if (!Object.values(AppointmentIntent).includes(raw.operation as AppointmentIntent)) {
    throw new TypeError("operation is invalid");
  }
  if (
    typeof raw.intentFingerprint !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(raw.intentFingerprint)
  ) {
    throw new TypeError(
      "intentFingerprint must be sha256 followed by 64 lowercase hexadecimal characters",
    );
  }
  requireBoolean(raw.allowWebsiteNavigation, "allowWebsiteNavigation");
  requireBoolean(raw.allowFinalSubmit, "allowFinalSubmit");
  if (
    raw.operation === AppointmentIntent.RECOVER_EXISTING &&
    raw.allowFinalSubmit
  ) {
    throw new Error("RECOVER_EXISTING authorization cannot allow final submit");
  }

  const issuedAt = requireCanonicalTimestamp(raw.issuedAt, "issuedAt");
  const expiresAt = requireCanonicalTimestamp(raw.expiresAt, "expiresAt");
  const issuedAtMs = Date.parse(issuedAt);
  const expiresAtMs = Date.parse(expiresAt);
  if (expiresAtMs <= issuedAtMs) {
    throw new RangeError("expiresAt must be after issuedAt");
  }

  const revokedAt =
    raw.revokedAt === null
      ? null
      : requireCanonicalTimestamp(raw.revokedAt, "revokedAt");
  if (revokedAt !== null) {
    const revokedAtMs = Date.parse(revokedAt);
    if (revokedAtMs < issuedAtMs) {
      throw new RangeError("revokedAt must not be before issuedAt");
    }
  }

  return {
    schemaVersion: "1",
    authorizationId: requireNonEmptyString(raw.authorizationId, "authorizationId"),
    bookingCaseId: requireNonEmptyString(raw.bookingCaseId, "bookingCaseId"),
    applicantRef: requireNonEmptyString(raw.applicantRef, "applicantRef"),
    operation: raw.operation as AppointmentIntent,
    intentFingerprint: raw.intentFingerprint,
    allowWebsiteNavigation: raw.allowWebsiteNavigation,
    allowFinalSubmit: raw.allowFinalSubmit,
    issuedAt,
    expiresAt,
    revokedAt,
  };
}

function requireBoolean(value: unknown, field: string): asserts value is boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean`);
  }
}

function requireCanonicalTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a canonical ISO timestamp`);
  }
  const epochMs = Date.parse(value);
  if (!Number.isFinite(epochMs) || new Date(epochMs).toISOString() !== value) {
    throw new TypeError(`${field} must be a canonical ISO timestamp`);
  }
  return value;
}
