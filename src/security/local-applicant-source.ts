import { readFile } from "node:fs/promises";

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
    "province",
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
  return structuredClone(candidate) as unknown as LocalApplicant;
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
