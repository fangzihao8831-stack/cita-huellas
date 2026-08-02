import { resolveProcedureChoice } from "../config/procedure-options.js";
import {
  AppointmentIntent,
  type BookingCase,
} from "../domain/index.js";
import {
  EncryptedJsonStore,
  applicantCaseFingerprint,
  applicantTargets,
  type LocalApplicant,
} from "../security/index.js";

export interface LiveCaseConfig {
  readonly applicantId: string;
  readonly applicantFingerprint: string;
  readonly caseId: string;
  readonly interactionEventUri: string;
  /** Missing in old run configs and therefore treated as the first target. */
  readonly targetIndex?: number;
  readonly recoveryOnly?: boolean;
}

export interface LiveRunConfigV2 {
  readonly schemaVersion: 2;
  readonly caseId: string | null;
  readonly cases: readonly LiveCaseConfig[];
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly interactionEventUri: string;
  readonly interactionHmacKeyPath: string;
}

export interface LiveRunConfigV1 {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly interactionEventUri: string;
  readonly interactionHmacKeyPath: string;
}

export type LiveRunConfig = LiveRunConfigV1 | LiveRunConfigV2;

export function enabledLiveCaseConfigs(
  cases: readonly LiveCaseConfig[],
  applicants: readonly LocalApplicant[],
  selectedApplicantIds?: readonly string[],
): readonly LiveCaseConfig[] {
  const selected = selectedApplicantIds === undefined
    ? null
    : new Set(selectedApplicantIds);
  return applicants.filter(({ enabled, id }) =>
    enabled && (selected === null || selected.has(id))
  ).flatMap(({ id }) => {
    const matches = cases.filter(({ applicantId, recoveryOnly }) =>
      applicantId === id && recoveryOnly !== true
    ).sort((left, right) => (left.targetIndex ?? 0) - (right.targetIndex ?? 0));
    if (matches.length === 0) {
      throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
    }
    return matches;
  });
}

export async function normalizeLiveCases(
  config: LiveRunConfig,
  applicants: readonly LocalApplicant[],
  bookingKey: string | undefined,
): Promise<readonly LiveCaseConfig[]> {
  if (config.schemaVersion === 2) {
    if (!Array.isArray(config.cases)) throw new Error("INVALID_BATCH_CASE_CONFIG");
    return config.cases;
  }
  if (config.schemaVersion !== 1) {
    throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
  }
  if (bookingKey === undefined) throw new Error("INVALID_BOOKING_CASE_KEY");
  const masterKey = Buffer.from(bookingKey, "base64");
  if (masterKey.length !== 32) throw new Error("INVALID_BOOKING_CASE_KEY");
  let envelope: { readonly cases?: readonly BookingCase[] };
  try {
    envelope = await new EncryptedJsonStore(masterKey).read<{
      readonly cases?: readonly BookingCase[];
    }>(config.bookingCaseUri);
  } finally {
    masterKey.fill(0);
  }
  if (!Array.isArray(envelope.cases)) {
    throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
  }
  const prepared = envelope.cases.filter(({ caseId }) => caseId === config.caseId);
  if (prepared.length !== 1) {
    throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
  }
  const matches = applicants.filter((applicant) =>
    legacyPreparedCaseMatchesApplicant(prepared[0]!, applicant)
  );
  if (matches.length !== 1) {
    throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
  }
  return [{
    applicantId: matches[0]!.id,
    applicantFingerprint: applicantCaseFingerprint(matches[0]!),
    caseId: config.caseId,
    interactionEventUri: config.interactionEventUri,
  }];
}

export function assertLiveApplicantBindings(
  cases: readonly LiveCaseConfig[],
  applicants: readonly LocalApplicant[],
  requiredEnabledApplicantIds?: readonly string[],
): void {
  const activeCases = cases.filter(({ recoveryOnly }) => recoveryOnly !== true);
  if (
    new Set(applicants.map(({ id }) => id)).size !== applicants.length ||
    new Set(activeCases.map(({ applicantId, targetIndex }) =>
      `${applicantId}\0${targetIndex ?? 0}`
    )).size !==
      activeCases.length
  ) throw new Error("DUPLICATE_BATCH_APPLICANT_TARGET");
  const byId = new Map(applicants.map((applicant) => [applicant.id, applicant]));
  for (const item of cases) {
    if (item.recoveryOnly === true) {
      if (!hasPreparedIdentifiers(item)) {
        throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
      }
      continue;
    }
    const applicant = byId.get(item.applicantId);
    if (
      applicant === undefined ||
      item.applicantFingerprint !== applicantCaseFingerprint(applicant) ||
      !hasPreparedIdentifiers(item)
    ) {
      throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
    }
  }
  const required = requiredEnabledApplicantIds === undefined
    ? null
    : new Set(requiredEnabledApplicantIds);
  for (
    const applicant of applicants.filter(({ enabled, id }) =>
      enabled && (required === null || required.has(id))
    )
  ) {
    const expectedTargetIndexes = applicantTargets(applicant).map((_, index) => index);
    const actualTargetIndexes = activeCases
      .filter(({ applicantId }) => applicantId === applicant.id)
      .map(({ targetIndex }) => targetIndex ?? 0)
      .sort((left, right) => left - right);
    if (
      actualTargetIndexes.length !== expectedTargetIndexes.length ||
      actualTargetIndexes.some((value, index) => value !== expectedTargetIndexes[index])
    ) {
      throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
    }
  }
}

function legacyPreparedCaseMatchesApplicant(
  bookingCase: BookingCase,
  applicant: LocalApplicant,
): boolean {
  const target = applicantTargets(applicant)[0];
  if (target === undefined) return false;
  return bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW &&
    bookingCase.documentType === applicant.documentType &&
    bookingCase.documentNumber === applicant.documentNumber &&
    bookingCase.fullName === applicant.fullName &&
    bookingCase.email === applicant.email &&
    bookingCase.phone === applicant.phone &&
    bookingCase.nationality === applicant.nationality &&
    bookingCase.provincePreference === target.province &&
    bookingCase.acceptableOffices.length === target.acceptableOffices.length &&
    bookingCase.acceptableOffices.every((value, index) =>
      value === target.acceptableOffices[index]
    ) &&
    bookingCase.procedure === resolvedApplicantProcedure(applicant);
}

function resolvedApplicantProcedure(applicant: LocalApplicant): string {
  try {
    return resolveProcedureChoice(applicant.procedure);
  } catch {
    return "";
  }
}

function hasPreparedIdentifiers(item: LiveCaseConfig): boolean {
  return typeof item.caseId === "string" &&
    item.caseId.trim() !== "" &&
    typeof item.interactionEventUri === "string" &&
    item.interactionEventUri.trim() !== "";
}
