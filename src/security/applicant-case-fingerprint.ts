import { createHash } from "node:crypto";

import { resolveProcedureChoice } from "../config/procedure-options.js";
import { normalizeAppointmentWindow } from "../domain/appointment-preferences.js";
import {
  applicantTargets,
  type LocalApplicant,
} from "./local-applicant-source.js";

/**
 * Binds a prepared BookingCase to the exact applicant inputs that created its
 * immutable contract. `enabled` is intentionally excluded because confirmation
 * changes only that scheduling flag.
 */
export function applicantCaseFingerprint(applicant: LocalApplicant): string {
  const conditionContinuos = applicant.condition_continuos ?? false;
  const appointmentWindow = normalizeAppointmentWindow(applicant.appointmentWindow);
  // Keep the legacy digest stable for the legacy/default configuration. A
  // non-default preference still participates in the binding and therefore
  // creates a new logical case configuration.
  const preferenceBinding = conditionContinuos || appointmentWindow !== undefined
    ? {
        condition_continuos: conditionContinuos,
        ...(appointmentWindow === undefined ? {} : { appointmentWindow }),
      }
    : {};
  const binding = applicant.targets === undefined
    ? {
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
        ...preferenceBinding,
      }
    : {
        schemaVersion: 2,
        id: applicant.id,
        fullName: applicant.fullName,
        documentType: applicant.documentType,
        documentNumber: applicant.documentNumber,
        email: applicant.email,
        phone: applicant.phone,
        nationality: applicant.nationality,
        procedure: resolveProcedureChoice(applicant.procedure),
        targets: applicantTargets(applicant),
        ...preferenceBinding,
      };
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(binding), "utf8")
    .digest("hex")}`;
}
