import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type AppointmentState = "NONE" | "RESULT_UNKNOWN" | "CONFIRMED";
export type PdfStatus = "PENDING" | "SAVED" | "FAILED";
export type DiscordStatus = "PENDING" | "SENT" | "FAILED";

export interface AppointmentAttempt {
  readonly outcome: string;
  readonly reason: string | null;
  readonly province: string | null;
  readonly route: string | null;
  readonly updatedAt: string;
}

export interface ConfirmedAppointment {
  readonly locator: string;
  readonly date: string;
  readonly time: string;
  readonly office: string;
  readonly procedure: string;
  readonly province: string;
  readonly confirmedAt: string;
  /** Stored locally for recovery only; callers must never include it in Discord. */
  readonly documentNumber: string;
}

export interface PdfEvidence {
  readonly uri: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface PdfDeliveryState {
  readonly status: PdfStatus;
  readonly evidence: PdfEvidence | null;
  readonly failureReason: string | null;
  readonly updatedAt: string;
}

export interface DiscordDeliveryState {
  readonly status: DiscordStatus;
  readonly failureReason: string | null;
  readonly updatedAt: string;
}

export interface AppointmentStatusRecord {
  readonly schemaVersion: 1;
  readonly applicantId: string;
  readonly fingerprint: string;
  readonly latestAttempt: AppointmentAttempt;
  readonly appointment: {
    readonly state: AppointmentState;
    readonly confirmation: ConfirmedAppointment | null;
  };
  readonly pdf: PdfDeliveryState;
  readonly discord: DiscordDeliveryState;
  readonly updatedAt: string;
}

export interface AppointmentStatusIdentity {
  readonly applicantId: string;
  readonly fingerprint: string;
  readonly updatedAt: string;
}

export interface AppointmentConfirmationInput extends ConfirmedAppointment {}
export interface PdfStatusUpdate extends PdfDeliveryState {}
export interface DiscordStatusUpdate extends DiscordDeliveryState {}

export interface AppointmentStatusStoreFileSystem {
  readonly mkdir?: typeof mkdir;
  readonly writeFile?: typeof writeFile;
  readonly rename?: typeof rename;
  readonly rm?: typeof rm;
}

/**
 * Stores one status file per immutable applicant identity. The directory is
 * intended to be the application's local-data directory, never the applicant
 * input file itself.
 */
export class AppointmentStatusStore {
  static readonly #tails = new Map<string, Promise<void>>();
  readonly #fileSystem: Required<AppointmentStatusStoreFileSystem>;

  public constructor(
    private readonly directory: string,
    fileSystem: AppointmentStatusStoreFileSystem = {},
  ) {
    this.#fileSystem = { mkdir, writeFile, rename, rm, ...fileSystem };
  }

  public async load(
    applicantId: string,
    fingerprint: string,
  ): Promise<AppointmentStatusRecord | null> {
    const file = appointmentStatusFile(this.directory, applicantId, fingerprint);
    await AppointmentStatusStore.#tails.get(file);
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    const record = parseRecord(raw);
    if (record.applicantId !== applicantId || record.fingerprint !== fingerprint) {
      throw new Error("APPOINTMENT_STATUS_IDENTITY_MISMATCH");
    }
    return structuredClone(record);
  }

  public async save(record: AppointmentStatusRecord): Promise<void> {
    const validated = validateRecord(record);
    const file = appointmentStatusFile(
      this.directory,
      validated.applicantId,
      validated.fingerprint,
    );
    await this.#enqueue(file, () => this.#write(file, validated));
  }

  #enqueue(file: string, work: () => Promise<void>): Promise<void> {
    const previous = AppointmentStatusStore.#tails.get(file) ?? Promise.resolve();
    const queued = previous.then(work);
    const retained = queued.catch(() => undefined);
    AppointmentStatusStore.#tails.set(file, retained);
    return queued.finally(() => {
      if (AppointmentStatusStore.#tails.get(file) === retained) {
        AppointmentStatusStore.#tails.delete(file);
      }
    });
  }

  async #write(file: string, record: AppointmentStatusRecord): Promise<void> {
    await this.#fileSystem.mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await this.#fileSystem.writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await this.#fileSystem.rename(temporary, file);
    } finally {
      await this.#fileSystem.rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

export function appointmentStatusFile(
  directory: string,
  applicantId: string,
  fingerprint: string,
): string {
  requireNonEmptyString(directory, "directory");
  requireApplicantId(applicantId);
  requireFingerprint(fingerprint);
  const key = createHash("sha256")
    .update(`${applicantId}\u0000${fingerprint}`, "utf8")
    .digest("hex");
  return join(directory, "appointment-status", `${key}.json`);
}

export function createAppointmentStatusRecord(
  identity: AppointmentStatusIdentity,
): AppointmentStatusRecord {
  const applicantId = requireApplicantId(identity.applicantId);
  const fingerprint = requireFingerprint(identity.fingerprint);
  const updatedAt = requireTimestamp(identity.updatedAt, "updatedAt");
  return {
    schemaVersion: 1,
    applicantId,
    fingerprint,
    latestAttempt: {
      outcome: "NOT_STARTED",
      reason: null,
      province: null,
      route: null,
      updatedAt,
    },
    appointment: { state: "NONE", confirmation: null },
    pdf: { status: "PENDING", evidence: null, failureReason: null, updatedAt },
    discord: { status: "PENDING", failureReason: null, updatedAt },
    updatedAt,
  };
}

/** Returns a new record with the latest website-attempt outcome. */
export function withAttemptOutcome(
  record: AppointmentStatusRecord,
  attempt: AppointmentAttempt,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  const latestAttempt = validateAttempt(attempt);
  return {
    ...current,
    latestAttempt,
    updatedAt: latestAttempt.updatedAt,
  };
}

/** Marks a submission result as unknown until authoritative reconciliation. */
export function withAppointmentResultUnknown(
  record: AppointmentStatusRecord,
  updatedAt: string,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  if (current.appointment.state === "CONFIRMED") {
    throw new Error("CONFIRMED_APPOINTMENT_CANNOT_BECOME_UNKNOWN");
  }
  return {
    ...current,
    appointment: { state: "RESULT_UNKNOWN", confirmation: null },
    updatedAt: requireTimestamp(updatedAt, "updatedAt"),
  };
}

/**
 * Confirmation is locator-idempotent. A repeat observation of the same
 * appointment cannot reset already-persisted PDF or Discord delivery state.
 */
export function withAppointmentConfirmation(
  record: AppointmentStatusRecord,
  confirmation: AppointmentConfirmationInput,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  const validated = validateConfirmation(confirmation);
  if (current.appointment.state === "CONFIRMED") {
    if (current.appointment.confirmation!.locator !== validated.locator) {
      throw new Error("APPOINTMENT_LOCATOR_CONFLICT");
    }
    return structuredClone(current);
  }
  return {
    ...current,
    appointment: { state: "CONFIRMED", confirmation: validated },
    updatedAt: validated.confirmedAt,
  };
}

export function withPdfStatus(
  record: AppointmentStatusRecord,
  pdf: PdfStatusUpdate,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  if (current.appointment.state !== "CONFIRMED") {
    throw new Error("PDF_STATUS_REQUIRES_CONFIRMED_APPOINTMENT");
  }
  const validated = validatePdfStatus(pdf);
  return { ...current, pdf: validated, updatedAt: validated.updatedAt };
}

export function withDiscordStatus(
  record: AppointmentStatusRecord,
  discord: DiscordStatusUpdate,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  if (current.appointment.state !== "CONFIRMED") {
    throw new Error("DISCORD_STATUS_REQUIRES_CONFIRMED_APPOINTMENT");
  }
  const validated = validateDiscordStatus(discord);
  return { ...current, discord: validated, updatedAt: validated.updatedAt };
}

function parseRecord(raw: string): AppointmentStatusRecord {
  try {
    return validateRecord(JSON.parse(raw) as unknown);
  } catch {
    throw new Error("INVALID_APPOINTMENT_STATUS_RECORD");
  }
}

function validateRecord(value: unknown): AppointmentStatusRecord {
  const record = objectWithKeys(value, [
    "schemaVersion", "applicantId", "fingerprint", "latestAttempt", "appointment",
    "pdf", "discord", "updatedAt",
  ]);
  if (record.schemaVersion !== 1) invalidRecord();
  const appointment = validateAppointment(record.appointment);
  const pdf = validatePdfStatus(record.pdf);
  const discord = validateDiscordStatus(record.discord);
  if (
    appointment.state !== "CONFIRMED" &&
    (pdf.status !== "PENDING" || discord.status !== "PENDING")
  ) {
    invalidRecord();
  }
  return {
    schemaVersion: 1,
    applicantId: requireApplicantId(record.applicantId),
    fingerprint: requireFingerprint(record.fingerprint),
    latestAttempt: validateAttempt(record.latestAttempt),
    appointment,
    pdf,
    discord,
    updatedAt: requireTimestamp(record.updatedAt, "updatedAt"),
  };
}

function validateAttempt(value: unknown): AppointmentAttempt {
  const attempt = objectWithKeys(value, [
    "outcome", "reason", "province", "route", "updatedAt",
  ]);
  return {
    outcome: requireNonEmptyString(attempt.outcome, "latestAttempt.outcome"),
    reason: nullableString(attempt.reason, "latestAttempt.reason"),
    province: nullableString(attempt.province, "latestAttempt.province"),
    route: nullableString(attempt.route, "latestAttempt.route"),
    updatedAt: requireTimestamp(attempt.updatedAt, "latestAttempt.updatedAt"),
  };
}

function validateAppointment(value: unknown): AppointmentStatusRecord["appointment"] {
  const appointment = objectWithKeys(value, ["state", "confirmation"]);
  if (appointment.state === "NONE" || appointment.state === "RESULT_UNKNOWN") {
    if (appointment.confirmation !== null) invalidRecord();
    return { state: appointment.state, confirmation: null };
  }
  if (appointment.state !== "CONFIRMED") invalidRecord();
  return { state: "CONFIRMED", confirmation: validateConfirmation(appointment.confirmation) };
}

function validateConfirmation(value: unknown): ConfirmedAppointment {
  const confirmation = objectWithKeys(value, [
    "locator", "date", "time", "office", "procedure", "province", "confirmedAt", "documentNumber",
  ]);
  const date = requireDate(confirmation.date, "confirmation.date");
  const time = requireTime(confirmation.time, "confirmation.time");
  return {
    locator: requireNonEmptyString(confirmation.locator, "confirmation.locator"),
    date,
    time,
    office: requireNonEmptyString(confirmation.office, "confirmation.office"),
    procedure: requireNonEmptyString(confirmation.procedure, "confirmation.procedure"),
    province: requireNonEmptyString(confirmation.province, "confirmation.province"),
    confirmedAt: requireTimestamp(confirmation.confirmedAt, "confirmation.confirmedAt"),
    documentNumber: requireNonEmptyString(confirmation.documentNumber, "confirmation.documentNumber"),
  };
}

function validatePdfStatus(value: unknown): PdfDeliveryState {
  const pdf = objectWithKeys(value, ["status", "evidence", "failureReason", "updatedAt"]);
  if (pdf.status !== "PENDING" && pdf.status !== "SAVED" && pdf.status !== "FAILED") {
    invalidRecord();
  }
  const evidence = pdf.evidence === null ? null : validatePdfEvidence(pdf.evidence);
  const failureReason = nullableString(pdf.failureReason, "pdf.failureReason");
  if ((pdf.status === "PENDING" || pdf.status === "FAILED") && evidence !== null) invalidRecord();
  if (pdf.status === "SAVED" && evidence === null) invalidRecord();
  if ((pdf.status === "PENDING" || pdf.status === "SAVED") && failureReason !== null) invalidRecord();
  if (pdf.status === "FAILED" && failureReason === null) invalidRecord();
  return {
    status: pdf.status,
    evidence,
    failureReason,
    updatedAt: requireTimestamp(pdf.updatedAt, "pdf.updatedAt"),
  };
}

function validatePdfEvidence(value: unknown): PdfEvidence {
  const evidence = objectWithKeys(value, ["uri", "sha256", "byteLength"]);
  const uri = requireNonEmptyString(evidence.uri, "pdf.evidence.uri");
  if (!/^file:\/\/\/.+/.test(uri)) invalidRecord();
  const sha256 = requireFingerprint(evidence.sha256);
  const byteLength = evidence.byteLength;
  if (typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength <= 0) {
    invalidRecord();
  }
  return { uri, sha256, byteLength };
}

function validateDiscordStatus(value: unknown): DiscordDeliveryState {
  const discord = objectWithKeys(value, ["status", "failureReason", "updatedAt"]);
  if (discord.status !== "PENDING" && discord.status !== "SENT" && discord.status !== "FAILED") {
    invalidRecord();
  }
  const failureReason = nullableString(discord.failureReason, "discord.failureReason");
  if ((discord.status === "PENDING" || discord.status === "SENT") && failureReason !== null) invalidRecord();
  if (discord.status === "FAILED" && failureReason === null) invalidRecord();
  return {
    status: discord.status,
    failureReason,
    updatedAt: requireTimestamp(discord.updatedAt, "discord.updatedAt"),
  };
}

function objectWithKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalidRecord();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || !keys.every((key) => key in record)) {
    invalidRecord();
  }
  return record;
}

function requireApplicantId(value: unknown): string {
  return requireNonEmptyString(value, "applicantId");
}

function requireFingerprint(value: unknown): string {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value)) invalidRecord();
  return value;
}

function nullableString(value: unknown, field: string): string | null {
  return value === null ? null : requireNonEmptyString(value, field);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") invalidRecord();
  return value.trim();
}

function requireTimestamp(value: unknown, field: string): string {
  const timestamp = requireNonEmptyString(value, field);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(timestamp);
  if (match === null) invalidRecord();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) invalidRecord();
  const normalized = match[7] === undefined ? `${timestamp.slice(0, -1)}.000Z` : timestamp;
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString() !== normalized) invalidRecord();
  return timestamp;
}

function requireDate(value: unknown, field: string): string {
  const date = requireNonEmptyString(value, field);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) invalidRecord();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) invalidRecord();
  return date;
}

function requireTime(value: unknown, field: string): string {
  const time = requireNonEmptyString(value, field);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) invalidRecord();
  return time;
}

function isNotFound(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT";
}

function invalidRecord(): never {
  throw new Error("INVALID_APPOINTMENT_STATUS_RECORD");
}
