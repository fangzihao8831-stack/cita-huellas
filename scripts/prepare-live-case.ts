import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  AppointmentIntent,
  BookingCaseStatus,
  createAuthorizationRecord,
  createBookingCase,
  type BookingCase,
} from "../src/domain/index.js";
import {
  deriveProductionSubkeys,
} from "../src/app/production-runtime.js";
import { resolveProcedureChoice } from "../src/config/procedure-options.js";
import {
  AuthorizationVerifier,
  EncryptedJsonStore,
  applicantCaseFingerprint,
  applicantTargets,
  applicantReference,
  intentFingerprint,
  readLocalApplicants,
  type LocalApplicant,
  type ApplicantTarget,
} from "../src/security/index.js";
import { SqliteBookingCaseRepository } from "../src/storage/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 2;
  readonly caseId: string | null;
  readonly cases: readonly {
    readonly applicantId: string;
    readonly applicantFingerprint: string;
    readonly caseId: string;
    readonly interactionEventUri: string;
    readonly targetIndex?: number;
    readonly recoveryOnly?: boolean;
  }[];
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly interactionEventUri: string;
  readonly interactionHmacKeyPath: string;
}

interface PreviousLiveRunConfigV1 {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly bookingCaseUri: string;
}

const localAppData = requireEnvironment("LOCALAPPDATA");
const roamingAppData = requireEnvironment("APPDATA");
const applicantSourcePath = resolve(process.cwd(), "applicant.local.json");
const liveDataDirectory = join(localAppData, "cita-huellas-assistant", "live");
const liveKeyDirectory = join(roamingAppData, "cita-huellas-assistant", "keys");
const bookingCasePath = join(liveDataDirectory, "cases.enc.json");
const bookingCaseKeyPath = join(liveKeyDirectory, "booking-case.key");
const interactionHmacKeyPath = join(liveKeyDirectory, "interaction-hmac.key");
const interactionEventPath = join(liveDataDirectory, "interaction-event.json");
const interactionEventDirectory = join(liveDataDirectory, "interaction-events");
const liveRunConfigPath = join(liveDataDirectory, "run-config.json");
const productionStatePath = join(
  localAppData,
  "cita-huellas-assistant",
  "state.sqlite",
);

export async function prepareLiveCases(
  options: {
    readonly silent?: boolean;
    readonly activeApplicantIds?: readonly string[];
  } = {},
): Promise<void> {
  const vault = await readLocalApplicants(applicantSourcePath);
  const activeApplicantIds = options.activeApplicantIds === undefined
    ? null
    : new Set(options.activeApplicantIds);
  const enabled = vault.applicants.filter(({ enabled, id }) =>
    enabled && (activeApplicantIds === null || activeApplicantIds.has(id))
  );
  const now = new Date();
  const bookingCaseKey = await loadOrCreateKey(bookingCaseKeyPath);
  const previousBindings = await loadPreviousCaseBindings(
    bookingCaseKey,
    vault.applicants,
  );
  const preparedCases = [] as Array<{
    applicantId: string;
    applicantFingerprint: string;
    caseId: string;
    interactionEventUri: string;
    targetIndex?: number;
    bookingCase: Awaited<ReturnType<typeof createOrLoadCase>>["bookingCase"];
    reusedDurableCase: boolean;
    recoveryOnly?: boolean;
  }>;
  for (const applicant of vault.applicants) {
    const isActive = applicant.enabled &&
      (activeApplicantIds === null || activeApplicantIds.has(applicant.id));
    let procedure: string;
    try {
      procedure = resolveProcedureChoice(applicant.procedure);
    } catch (error) {
      if (!isActive) continue;
      throw error;
    }
    const targets = applicantTargets(applicant);
    if (isActive) validateLiveApplicant(applicant);
    for (const [targetIndex, target] of targets.entries()) {
      let caseId = previousBindings.get(targetBindingKey(applicant.id, targetIndex)) ??
        newTargetCaseId(applicant, procedure, target, targetIndex);
      let result: Awaited<ReturnType<typeof createOrLoadCase>> | null;
      try {
        result = isActive
          ? await createOrLoadCase(
              caseId,
              bookingCaseKey,
              applicant,
              target,
              procedure,
              now,
            )
          : await loadExistingDisabledCase(
              caseId,
              bookingCaseKey,
              applicant,
              target,
              procedure,
              now,
            );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== "DURABLE_CASE_INPUT_MISMATCH"
        ) {
          throw error;
        }
        caseId = newTargetCaseId(applicant, procedure, target, targetIndex);
        result = isActive
          ? await createOrLoadCase(
              caseId,
              bookingCaseKey,
              applicant,
              target,
              procedure,
              now,
            )
          : await loadExistingDisabledCase(
              caseId,
              bookingCaseKey,
              applicant,
              target,
              procedure,
              now,
            );
      }
      if (result === null) continue;
      const interactionEventPath = join(
        interactionEventDirectory,
        `${createHash("sha256").update(caseId).digest("hex").slice(0, 24)}.json`,
      );
      preparedCases.push({
        applicantId: applicant.id,
        applicantFingerprint: applicantCaseFingerprint(applicant),
        caseId,
        interactionEventUri: pathToFileURL(interactionEventPath).href,
        targetIndex,
        ...(applicant.enabled && !isActive ? { recoveryOnly: true } : {}),
        ...result,
      });
    }
  }
  const activeCaseIds = new Set(preparedCases.map(({ caseId }) => caseId));
  for (const recovery of await loadRecoverableCases(bookingCaseKey)) {
    if (activeCaseIds.has(recovery.caseId)) continue;
    preparedCases.push(recovery);
  }

  await mkdir(liveDataDirectory, { recursive: true, mode: 0o700 });
  await mkdir(interactionEventDirectory, { recursive: true, mode: 0o700 });
  await mkdir(liveKeyDirectory, { recursive: true, mode: 0o700 });
  await new EncryptedJsonStore(bookingCaseKey).write(
    pathToFileURL(bookingCasePath).href,
    { cases: preparedCases.map(({ bookingCase }) => bookingCase) },
  );
  bookingCaseKey.fill(0);
  const interactionHmacKey = await loadOrCreateKey(interactionHmacKeyPath);
  interactionHmacKey.fill(0);
  await rm(interactionEventPath, { force: true });
  await Promise.all(preparedCases.map(({ interactionEventUri }) =>
    rm(new URL(interactionEventUri), { force: true })
  ));

  const config: LiveRunConfig = {
    schemaVersion: 2,
    caseId:
      preparedCases.find(({ applicantId }) =>
        enabled.some(({ id }) => id === applicantId)
      )?.caseId ??
      preparedCases[0]?.caseId ??
      null,
    cases: preparedCases.map(({
      applicantId,
      applicantFingerprint,
      caseId,
      interactionEventUri,
      targetIndex,
      recoveryOnly,
    }) => ({
      applicantId,
      applicantFingerprint,
      caseId,
      interactionEventUri,
      ...(targetIndex === undefined ? {} : { targetIndex }),
      ...(recoveryOnly === true ? { recoveryOnly: true } : {}),
    })),
    bookingCaseUri: pathToFileURL(bookingCasePath).href,
    bookingCaseKeyPath,
    interactionEventUri:
      preparedCases[0]?.interactionEventUri ??
      pathToFileURL(interactionEventPath).href,
    interactionHmacKeyPath,
  };
  await atomicWrite(liveRunConfigPath, JSON.stringify(config));
  if (!options.silent) {
    console.log(JSON.stringify({
      schemaVersion: 1,
      prepared: true,
      caseIds: preparedCases.map(({ caseId }) => caseId),
      applicantCount: preparedCases.length,
      enabledApplicantCount: enabled.length,
      reusedDurableCases:
        preparedCases.filter(({ reusedDurableCase }) => reusedDurableCase).length,
      finalSubmitAuthorized: enabled.length > 0,
      preferences: "FIRST_AVAILABLE_CONFIGURED_PROCEDURE",
    }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void prepareLiveCases().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

async function createOrLoadCase(
  caseId: string,
  bookingCaseKey: Buffer,
  applicant: LocalApplicant,
  target: ApplicantTarget,
  procedure: string,
  now: Date,
) {
  const durable = await loadDurableCase(
    caseId,
    bookingCaseKey,
    applicant,
    target,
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
    provincePreference: target.province,
    procedure,
    acceptableOffices: target.acceptableOffices,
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
    authorizationRecord: createLiveAuthorization(provisional, now),
  };
  return { bookingCase, reusedDurableCase: durable !== null };
}

async function loadExistingDisabledCase(
  caseId: string,
  bookingCaseKey: Buffer,
  applicant: LocalApplicant,
  target: ApplicantTarget,
  procedure: string,
  now: Date,
) {
  const bookingCase = await loadDurableCase(
    caseId,
    bookingCaseKey,
    applicant,
    target,
    procedure,
    now,
    false,
  );
  return bookingCase === null
    ? null
    : { bookingCase, reusedDurableCase: true };
}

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

function safeCasePart(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return normalized || createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function targetBindingKey(applicantId: string, targetIndex: number): string {
  return `${applicantId}\0${targetIndex}`;
}

function newTargetCaseId(
  applicant: LocalApplicant,
  procedure: string,
  target: ApplicantTarget,
  targetIndex: number,
): string {
  const targetHash = createHash("sha256").update(JSON.stringify({
    province: target.province,
    acceptableOffices: target.acceptableOffices,
  }), "utf8").digest("hex").slice(0, 16);
  const applicantHash = applicantCaseFingerprint(applicant)
    .replace(/^sha256:/, "")
    .slice(0, 16);
  return [
    "booking",
    safeCasePart(applicant.id),
    procedureKey(procedure),
    String(targetIndex + 1),
    targetHash,
    applicantHash,
  ].join("-");
}

async function loadPreviousCaseBindings(
  bookingCaseKey: Buffer,
  applicants: readonly LocalApplicant[],
): Promise<Map<string, string>> {
  let raw: LiveRunConfig | PreviousLiveRunConfigV1;
  try {
    raw = JSON.parse(await readFile(liveRunConfigPath, "utf8")) as
      | LiveRunConfig
      | PreviousLiveRunConfigV1;
  } catch {
    return new Map();
  }
  let previousCases: readonly BookingCase[];
  try {
    const envelope = await new EncryptedJsonStore(bookingCaseKey).read<{
      readonly cases?: readonly BookingCase[];
    }>(raw.bookingCaseUri);
    if (!Array.isArray(envelope.cases)) return new Map();
    previousCases = envelope.cases;
  } catch {
    return new Map();
  }
  if (raw.schemaVersion === 2 && Array.isArray(raw.cases)) {
    const byId = new Map(applicants.map((applicant) => [applicant.id, applicant]));
    return new Map(raw.cases.flatMap((item) => {
      const applicant = byId.get(item.applicantId);
      const targetIndex = item.targetIndex ?? 0;
      const target = applicant === undefined
        ? undefined
        : applicantTargets(applicant)[targetIndex];
      const prepared = previousCases.filter(({ caseId }) => caseId === item.caseId);
      return applicant !== undefined &&
          target !== undefined &&
          typeof item.caseId === "string" &&
          item.caseId.trim() !== "" &&
          prepared.length === 1 &&
          bookingCaseMatchesApplicant(prepared[0]!, applicant, target)
        ? [[targetBindingKey(item.applicantId, targetIndex), item.caseId] as const]
        : [];
    }));
  }
  if (raw.schemaVersion !== 1 || typeof raw.bookingCaseUri !== "string") {
    return new Map();
  }
  const prepared = previousCases.filter(({ caseId }) => caseId === raw.caseId);
  if (prepared.length !== 1) return new Map();
  const bookingCase = prepared[0]!;
  const matches = applicants.flatMap((applicant) =>
    applicantTargets(applicant).map((target, targetIndex) => ({
      applicant,
      target,
      targetIndex,
    }))
  ).filter(({ applicant, target }) =>
    bookingCaseMatchesApplicant(bookingCase, applicant, target)
  );
  return matches.length === 1
    ? new Map([[
        targetBindingKey(matches[0]!.applicant.id, matches[0]!.targetIndex),
        bookingCase.caseId,
      ]])
    : new Map();
}

function bookingCaseMatchesApplicant(
  bookingCase: BookingCase,
  applicant: LocalApplicant,
  target: ApplicantTarget,
): boolean {
  let procedure: string;
  try {
    procedure = resolveProcedureChoice(applicant.procedure);
  } catch {
    return false;
  }
  return bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW &&
    bookingCase.documentType === applicant.documentType &&
    bookingCase.documentNumber === applicant.documentNumber &&
    bookingCase.fullName === applicant.fullName &&
    bookingCase.email === applicant.email &&
    bookingCase.phone === applicant.phone &&
    bookingCase.nationality === applicant.nationality &&
    bookingCase.provincePreference === target.province &&
    sameStrings(bookingCase.acceptableOffices, target.acceptableOffices) &&
    procedureKey(bookingCase.procedure) === procedureKey(procedure);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function loadRecoverableCases(
  bookingCaseKey: Buffer,
): Promise<Array<{
  applicantId: string;
  applicantFingerprint: string;
  caseId: string;
  interactionEventUri: string;
  bookingCase: BookingCase;
  reusedDurableCase: true;
  recoveryOnly: true;
}>> {
  let raw: LiveRunConfig | PreviousLiveRunConfigV1;
  try {
    raw = JSON.parse(await readFile(liveRunConfigPath, "utf8")) as
      | LiveRunConfig
      | PreviousLiveRunConfigV1;
  } catch {
    return [];
  }
  let descriptors: Array<{
    applicantId: string;
    applicantFingerprint: string;
    caseId: string;
    interactionEventUri: string;
    targetIndex?: number;
  }>;
  if (raw.schemaVersion === 2) {
    if (!Array.isArray(raw.cases)) return [];
    descriptors = raw.cases.map((item) => ({
        applicantId: item.applicantId,
        applicantFingerprint: item.applicantFingerprint,
        caseId: item.caseId,
        interactionEventUri: item.interactionEventUri,
        ...(item.targetIndex === undefined ? {} : { targetIndex: item.targetIndex }),
      }));
  } else {
    descriptors = [{
      applicantId:
        `recovery-${createHash("sha256").update(raw.caseId).digest("hex").slice(0, 16)}`,
      applicantFingerprint:
        `sha256:${createHash("sha256").update(`recovery:${raw.caseId}`).digest("hex")}`,
      caseId: raw.caseId,
      interactionEventUri:
        "interactionEventUri" in raw &&
          typeof raw.interactionEventUri === "string"
          ? raw.interactionEventUri
          : pathToFileURL(join(
              interactionEventDirectory,
              `${createHash("sha256").update(raw.caseId).digest("hex").slice(0, 24)}.json`,
            )).href,
    }];
  }
  if (!(await exists(productionStatePath))) return [];
  const keys = deriveProductionSubkeys(bookingCaseKey);
  const repository = new SqliteBookingCaseRepository(
    productionStatePath,
    keys.state,
  );
  try {
    const recovered = [];
    for (const descriptor of descriptors) {
      const bookingCase = await repository.get(descriptor.caseId);
      if (
        bookingCase === null ||
        (
          bookingCase.submission.count !== 1 &&
          bookingCase.status !== BookingCaseStatus.CONFIRMED
        )
      ) continue;
      recovered.push({
        ...descriptor,
        bookingCase,
        reusedDurableCase: true as const,
        recoveryOnly: true as const,
      });
    }
    return recovered;
  } finally {
    repository.close();
    keys.state.fill(0);
    keys.receipt.fill(0);
  }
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
  if (applicant.province.trim().length === 0) {
    throw new Error("the enabled applicant province is missing");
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

function createLiveAuthorization(
  bookingCase: Parameters<typeof applicantReference>[0],
  now: Date,
) {
  return createAuthorizationRecord({
    schemaVersion: "1",
    authorizationId: randomUUID(),
    bookingCaseId: bookingCase.caseId,
    applicantRef: applicantReference(bookingCase),
    operation: bookingCase.appointmentIntent,
    intentFingerprint: intentFingerprint(bookingCase),
    allowWebsiteNavigation: true,
    allowFinalSubmit: true,
    issuedAt: new Date(now.getTime() - 1_000).toISOString(),
    expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60_000).toISOString(),
    revokedAt: null,
  });
}

async function loadDurableCase(
  caseId: string,
  masterKey: Buffer,
  applicant: LocalApplicant,
  target: ApplicantTarget,
  procedure: string,
  now: Date,
  requireValidAuthorization = true,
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
      stored.provincePreference === target.province &&
      sameStrings(stored.acceptableOffices, target.acceptableOffices) &&
      procedureKey(stored.procedure) === procedureKey(procedure) &&
      stored.appointmentIntent === AppointmentIntent.CREATE_NEW;
    if (!sameApplicant) {
      throw new Error("DURABLE_CASE_INPUT_MISMATCH");
    }
    if (requireValidAuthorization) {
      const verification = new AuthorizationVerifier().verify(stored, now);
      if (!verification.valid) {
        if (verification.reason !== "EXPIRED") {
          throw new Error(
            `the durable booking authorization is no longer valid: ${verification.reason}`,
          );
        }
        return await repository.renewExpiredAuthorization(
          stored.caseId,
          createLiveAuthorization(stored, now),
          now,
        );
      }
    }
    return stored;
  } finally {
    repository.close();
    keys.state.fill(0);
    keys.receipt.fill(0);
  }
}
