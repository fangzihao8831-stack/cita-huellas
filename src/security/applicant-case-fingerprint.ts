import { createHash } from "node:crypto";

import { resolveProcedureChoice } from "../config/procedure-options.js";
import type { LocalApplicant } from "./local-applicant-source.js";

/**
 * Binds a prepared BookingCase to the exact applicant inputs that created its
 * immutable contract. `enabled` is intentionally excluded because confirmation
 * changes only that scheduling flag.
 */
export function applicantCaseFingerprint(applicant: LocalApplicant): string {
  const binding = {
    schemaVersion: 1,
    id: applicant.id,
    fullName: applicant.fullName,
    documentType: applicant.documentType,
    documentNumber: applicant.documentNumber,
    email: applicant.email,
    phone: applicant.phone,
    nationality: applicant.nationality,
    province: applicant.province,
    procedure: resolveProcedureChoice(applicant.procedure),
  };
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(binding), "utf8")
    .digest("hex")}`;
}
