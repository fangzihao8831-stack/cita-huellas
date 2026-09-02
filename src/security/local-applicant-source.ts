import { readFile } from "node:fs/promises";

import {
  normalizeAppointmentWindow,
  type AppointmentWindow,
} from "../domain/appointment-preferences.js";

export interface LocalApplicant {
  readonly id: string;
  readonly enabled: boolean;
  readonly fullName: string;
  readonly documentType: string;
  readonly documentNumber: string;
  readonly email: string;
  readonly phone: string;
  readonly nationality: string;
  readonly province: string;
  readonly procedure: string;
  /** Requested spelling is part of the local configuration contract. */
  readonly condition_continuos?: boolean;
  readonly appointmentWindow?: AppointmentWindow;
  readonly randomize?: boolean;
  readonly targets?: readonly LocalApplicantTarget[];
}

export interface LocalApplicantTarget {
  readonly province: string;
  readonly offices?: readonly string[];
}

export interface ApplicantTarget {
  readonly province: string;
  /** Empty means every office in this province is acceptable. */
  readonly acceptableOffices: readonly string[];
}

export function validateLocalApplicant(value: unknown): LocalApplicant {
  if (!value || typeof value !== "object") throw new Error("invalid applicant entry");
  const candidate = value as Record<string, unknown>;
  for (const key of [
    "id",
    "fullName",
    "documentType",
    "documentNumber",
    "email",
    "procedure",
  ]) {
    if (typeof candidate[key] !== "string" || !(candidate[key] as string).trim()) {
      throw new Error(`invalid applicant field: ${key}`);
    }
  }
  for (const key of ["phone", "nationality"]) {
    if (typeof candidate[key] !== "string") {
      throw new Error(`invalid applicant field: ${key}`);
    }
  }
  if (typeof candidate.enabled !== "boolean") throw new Error("invalid applicant field: enabled");
  if (candidate.randomize !== undefined && typeof candidate.randomize !== "boolean") {
    throw new Error("invalid applicant field: randomize");
  }
  if (candidate.condition_continuos !== undefined &&
      typeof candidate.condition_continuos !== "boolean") {
    throw new Error("invalid applicant field: condition_continuos");
  }
  const appointmentWindow = normalizeAppointmentWindow(candidate.appointmentWindow);
  const targets = validateTargets(candidate.targets);
  const legacyProvince = typeof candidate.province === "string"
    ? candidate.province.trim()
    : "";
  if (targets === undefined && legacyProvince === "") {
    throw new Error("invalid applicant field: province");
  }
  const normalized = structuredClone(candidate) as Record<string, unknown>;
  normalized.province = legacyProvince || targets![0]!.province;
  normalized.randomize = candidate.randomize ?? false;
  normalized.condition_continuos = candidate.condition_continuos ?? false;
  if (appointmentWindow === undefined) {
    delete normalized.appointmentWindow;
  } else {
    normalized.appointmentWindow = appointmentWindow;
  }
  if (targets !== undefined) normalized.targets = targets;
  return normalized as unknown as LocalApplicant;
}

export function applicantTargets(
  applicant: LocalApplicant,
): readonly ApplicantTarget[] {
  if (applicant.targets === undefined) {
    return [{ province: applicant.province.trim(), acceptableOffices: [] }];
  }
  return applicant.targets.map(({ province, offices }) => ({
    province: province.trim(),
    acceptableOffices: normalizedOffices(offices),
  }));
}

export async function readLocalApplicants(source: string): Promise<{
  readonly applicants: readonly LocalApplicant[];
}> {
  const parsed = JSON.parse(await readFile(source, "utf8")) as {
    applicants?: unknown;
  };
  if (!Array.isArray(parsed.applicants)) throw new Error("applicants must be an array");
  const applicants = parsed.applicants.map(validateLocalApplicant);
  if (new Set(applicants.map(({ id }) => id)).size !== applicants.length) {
    throw new Error("applicant ids must be unique");
  }
  return { applicants };
}

function validateTargets(value: unknown): readonly LocalApplicantTarget[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("invalid applicant field: targets");
  }
  return value.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("invalid applicant target");
    }
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.province !== "string" || candidate.province.trim() === "") {
      throw new Error("invalid applicant target province");
    }
    if (candidate.offices !== undefined && !Array.isArray(candidate.offices)) {
      throw new Error("invalid applicant target offices");
    }
    const offices = normalizedOffices(candidate.offices as readonly unknown[] | undefined);
    return {
      province: candidate.province.trim(),
      offices,
    };
  });
}

function normalizedOffices(value: readonly unknown[] | undefined): readonly string[] {
  if (value === undefined || value.length === 0) return [];
  const offices = value.map((office) => {
    if (typeof office !== "string" || office.trim() === "") {
      throw new Error("invalid applicant target offices");
    }
    return office.trim();
  });
  const any = offices.filter((office) => office.toLocaleUpperCase("es") === "ANY");
  if (any.length > 0) {
    if (offices.length !== 1) throw new Error("invalid applicant target offices");
    return [];
  }
  if (new Set(offices.map((office) => office.toLocaleUpperCase("es"))).size !== offices.length) {
    throw new Error("invalid applicant target offices");
  }
  return offices;
}
