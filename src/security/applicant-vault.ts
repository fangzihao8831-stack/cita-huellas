import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { EncryptedJsonStore } from "./encrypted-json-store.js";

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

function isInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function validateApplicant(value: unknown): LocalApplicant {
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

export async function prepareEncryptedApplicantVault(options: {
  readonly workspaceRoot: string;
  readonly source: string;
  readonly destination: string;
  readonly keyPath: string;
  readonly keyFactory?: () => Buffer;
}): Promise<{ applicantCount: number; enabledCount: number }> {
  if (
    isInside(options.destination, options.workspaceRoot) ||
    isInside(options.keyPath, options.workspaceRoot)
  ) {
    throw new Error("encrypted live data and key must remain outside the workspace");
  }
  const parsed = JSON.parse(await readFile(options.source, "utf8")) as {
    applicants?: unknown;
  };
  if (!Array.isArray(parsed.applicants)) throw new Error("applicants must be an array");
  const applicants = parsed.applicants.map(validateApplicant);
  if (new Set(applicants.map(({ id }) => id)).size !== applicants.length) {
    throw new Error("applicant ids must be unique");
  }
  await mkdir(dirname(options.destination), { recursive: true });
  await mkdir(dirname(options.keyPath), { recursive: true });
  const key = (await exists(options.keyPath))
    ? Buffer.from((await readFile(options.keyPath, "utf8")).trim(), "base64")
    : (options.keyFactory ?? (() => randomBytes(32)))();
  if (key.length !== 32) throw new Error("applicant vault key must be 32 bytes");
  if (!(await exists(options.keyPath))) {
    await writeFile(options.keyPath, key.toString("base64"), {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  await new EncryptedJsonStore(key).write(pathToFileURL(options.destination).href, {
    schemaVersion: 1,
    applicants,
  });
  return {
    applicantCount: applicants.length,
    enabledCount: applicants.filter(({ enabled }) => enabled).length,
  };
}
