import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  AppointmentIntent,
  BookingCaseStatus,
  createAuthorizationRecord,
  createBookingCase,
} from "../src/domain/index.js";
import {
  deriveProductionSubkeys,
} from "../src/app/production-runtime.js";
import { resolveProcedureChoice } from "../src/config/procedure-options.js";
import {
  AuthorizationVerifier,
  EncryptedJsonStore,
  applicantReference,
  intentFingerprint,
  type LocalApplicant,
} from "../src/security/index.js";
import { SqliteBookingCaseRepository } from "../src/storage/index.js";

interface ApplicantVault {
  readonly schemaVersion: 1;
  readonly applicants: readonly LocalApplicant[];
}

interface LiveRunConfig {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly interactionEventUri: string;
  readonly interactionHmacKeyPath: string;
}

const localAppData = requireEnvironment("LOCALAPPDATA");
const roamingAppData = requireEnvironment("APPDATA");
const applicantVaultPath = join(
  localAppData,
  "cita-huellas",
  "data",
  "applicants.enc.json",
);
const applicantKeyPath = join(
  roamingAppData,
  "cita-huellas",
  "keys",
  "applicants.key",
);
const liveDataDirectory = join(localAppData, "cita-huellas-assistant", "live");
const liveKeyDirectory = join(roamingAppData, "cita-huellas-assistant", "keys");
const bookingCasePath = join(liveDataDirectory, "cases.enc.json");
const bookingCaseKeyPath = join(liveKeyDirectory, "booking-case.key");
const interactionHmacKeyPath = join(liveKeyDirectory, "interaction-hmac.key");
const interactionEventPath = join(liveDataDirectory, "interaction-event.json");
const liveRunConfigPath = join(liveDataDirectory, "run-config.json");
const productionStatePath = join(
  localAppData,
  "cita-huellas-assistant",
  "state.sqlite",
);

const applicantKey = decodeKey(await readFile(applicantKeyPath, "utf8"));
const vault = await new EncryptedJsonStore(applicantKey).read<ApplicantVault>(
  pathToFileURL(applicantVaultPath).href,
);
applicantKey.fill(0);

if (vault.schemaVersion !== 1 || !Array.isArray(vault.applicants)) {
  throw new Error("applicant vault schema is invalid");
}
const enabled = vault.applicants.filter(({ enabled }) => enabled);
if (enabled.length !== 1) {
  throw new Error("exactly one enabled applicant is required for a live run");
}
const applicant = enabled[0]!;
validateLiveApplicant(applicant);
const procedure = resolveProcedureChoice(applicant.procedure);

const now = new Date();
const caseId = `asturias-${applicant.id}-${procedureKey(procedure)}`;
const bookingCaseKey = await loadOrCreateKey(bookingCaseKeyPath);
const durable = await loadDurableCase(
  caseId,
  bookingCaseKey,
  applicant,
  procedure,
  now,
);
const provisional = durable ?? createBookingCase({
  caseId,
  documentType: applicant.documentType,
  documentNumber: applicant.documentNumber,
  fullName: applicant.fullName,
  nationality: applicant.nationality,
  phone: applicant.phone,
  email: applicant.email,
  provincePreference: applicant.province,
  procedure,
  acceptableOffices: [],
  acceptableDates: [],
  acceptableTimeRanges: [],
  appointmentIntent: AppointmentIntent.CREATE_NEW,
  existingAppointmentLocator: null,
  authorizationRecord: null,
  status: BookingCaseStatus.READY,
  nextRunAt: null,
  now: now.toISOString(),
});
const bookingCase = durable ?? {
  ...provisional,
  authorizationRecord: createAuthorizationRecord({
    schemaVersion: "1",
    authorizationId: randomUUID(),
    bookingCaseId: provisional.caseId,
    applicantRef: applicantReference(provisional),
    operation: provisional.appointmentIntent,
    intentFingerprint: intentFingerprint(provisional),
    allowWebsiteNavigation: true,
    allowFinalSubmit: true,
    issuedAt: new Date(now.getTime() - 1_000).toISOString(),
    expiresAt: new Date(now.getTime() + 12 * 60 * 60_000).toISOString(),
    revokedAt: null,
  }),
};

await mkdir(liveDataDirectory, { recursive: true, mode: 0o700 });
await mkdir(liveKeyDirectory, { recursive: true, mode: 0o700 });
await new EncryptedJsonStore(bookingCaseKey).write(
  pathToFileURL(bookingCasePath).href,
  { cases: [bookingCase] },
);
bookingCaseKey.fill(0);
const interactionHmacKey = await loadOrCreateKey(interactionHmacKeyPath);
interactionHmacKey.fill(0);
await rm(interactionEventPath, { force: true });

const config: LiveRunConfig = {
  schemaVersion: 1,
  caseId,
  bookingCaseUri: pathToFileURL(bookingCasePath).href,
  bookingCaseKeyPath,
  interactionEventUri: pathToFileURL(interactionEventPath).href,
  interactionHmacKeyPath,
};
await atomicWrite(liveRunConfigPath, JSON.stringify(config));
console.log(
  JSON.stringify({
    schemaVersion: 1,
    prepared: true,
    caseId,
    applicantCount: 1,
    reusedDurableCase: durable !== null,
    finalSubmitAuthorized: true,
    preferences: "FIRST_AVAILABLE_CONFIGURED_PROCEDURE",
  }),
);

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function decodeKey(value: string): Buffer {
  const key = Buffer.from(value.trim(), "base64");
  if (key.length !== 32) throw new Error("key must be 32 bytes");
  return key;
}

function procedureKey(procedure: string): string {
  const normalized = procedure
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleUpperCase("es");
  return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 12);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function loadOrCreateKey(path: string): Promise<Buffer> {
  if (await exists(path)) return decodeKey(await readFile(path, "utf8"));
  const key = randomBytes(32);
  await atomicWrite(path, key.toString("base64"));
  return key;
}

async function atomicWrite(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, value, { encoding: "utf8", mode: 0o600 });
  await import("node:fs/promises").then(({ rename }) => rename(temporary, path));
}

function validateLiveApplicant(applicant: LocalApplicant): void {
  if (applicant.province.trim().toLowerCase() !== "asturias") {
    throw new Error("the enabled applicant must target Asturias");
  }
  if (/x{3,}|placeholder|sample|test/i.test(applicant.documentNumber)) {
    throw new Error("the enabled applicant document number is a placeholder");
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(applicant.email)) {
    throw new Error("the enabled applicant email is invalid");
  }
  if (applicant.phone.trim().length === 0) {
    throw new Error("the enabled applicant phone is missing");
  }
  if (applicant.nationality.trim().length === 0) {
    throw new Error("the enabled applicant nationality is missing");
  }
  if (typeof applicant.procedure !== "string" || applicant.procedure.trim().length === 0) {
    throw new Error("the enabled applicant procedure is missing");
  }
}

async function loadDurableCase(
  caseId: string,
  masterKey: Buffer,
  applicant: LocalApplicant,
  procedure: string,
  now: Date,
) {
  if (!(await exists(productionStatePath))) return null;
  const keys = deriveProductionSubkeys(masterKey);
  const repository = new SqliteBookingCaseRepository(
    productionStatePath,
    keys.state,
  );
  try {
    const stored = await repository.get(caseId);
    if (stored === null) return null;
    const sameApplicant =
      stored.documentType === applicant.documentType &&
      stored.documentNumber === applicant.documentNumber &&
      stored.fullName === applicant.fullName &&
      stored.nationality === applicant.nationality &&
      stored.phone === applicant.phone &&
      stored.email === applicant.email &&
      stored.provincePreference === applicant.province &&
      procedureKey(stored.procedure) === procedureKey(procedure) &&
      stored.appointmentIntent === AppointmentIntent.CREATE_NEW;
    if (!sameApplicant) {
      throw new Error("the durable booking case belongs to different input");
    }
    if (!new AuthorizationVerifier().verify(stored, now).valid) {
      throw new Error("the durable booking authorization is no longer valid");
    }
    return stored;
  } finally {
    repository.close();
    keys.state.fill(0);
    keys.receipt.fill(0);
  }
}
