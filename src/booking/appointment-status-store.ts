import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { acquireFileLease } from "../browser/persistence/persistent-profile-lease.js";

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

/**
 * All post-confirmation state belongs to the appointment that produced it.
 * The locator in `confirmation` is the immutable history key.
 */
export interface AppointmentHistoryEntry {
  readonly confirmation: ConfirmedAppointment;
  readonly pdf: PdfDeliveryState;
  readonly discord: DiscordDeliveryState;
}

/** Backwards-compatible name for consumers that call an entry an appointment. */
export type AppointmentRecord = AppointmentHistoryEntry;

interface AppointmentStatusRecordCore {
  readonly schemaVersion: 2;
  readonly applicantId: string;
  readonly fingerprint: string;
  readonly latestAttempt: AppointmentAttempt;
  readonly appointments: readonly AppointmentHistoryEntry[];
  /** Present only while a result is awaiting authoritative reconciliation. */
  readonly appointmentState?: AppointmentState;
  readonly updatedAt: string;
}

interface LegacyAppointmentView {
  readonly state: AppointmentState;
  readonly confirmation: ConfirmedAppointment | null;
}

/**
 * Schema-v2 records expose the ordered history. The enumerable legacy views
 * keep the first recovery implementation source-compatible; the writer
 * strips them so on-disk JSON contains only the v2 shape.
 */
export interface AppointmentStatusRecord extends AppointmentStatusRecordCore {
  /** @deprecated Use `appointments` and `latestAppointment`. */
  readonly appointment: LegacyAppointmentView;
  /** @deprecated Use `appointmentByLocator(record, locator)?.pdf`. */
  readonly pdf: PdfDeliveryState;
  /** @deprecated Use `appointmentByLocator(record, locator)?.discord`. */
  readonly discord: DiscordDeliveryState;
}

export interface AppointmentStatusIdentity {
  readonly applicantId: string;
  readonly fingerprint: string;
  readonly updatedAt: string;
}

export interface AppointmentConfirmationInput extends ConfirmedAppointment {}

/** A PDF update may carry its locator inline for explicit scoping. */
export interface PdfStatusUpdate extends PdfDeliveryState {
  readonly locator?: string;
}

/** A Discord update may carry its locator inline for explicit scoping. */
export interface DiscordStatusUpdate extends DiscordDeliveryState {
  readonly locator?: string;
}

export interface AppointmentStatusStoreFileSystem {
  readonly mkdir?: typeof mkdir;
  readonly writeFile?: typeof writeFile;
  readonly rename?: typeof rename;
  readonly rm?: typeof rm;
}

export type AppointmentStatusUpdater = (
  current: AppointmentStatusRecord | null,
) => AppointmentStatusRecord | Promise<AppointmentStatusRecord>;

const APPOINTMENT_STATUS_LEASE_SECRET = createHash("sha256")
  .update("cita-huellas-appointment-status-lease-v1\0", "utf8")
  .digest();
const APPOINTMENT_STATUS_LEASE_WAIT_MS = 60_000;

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
    return this.#withFileLease(file, () => this.#read(file, applicantId, fingerprint));
  }

  /**
   * Atomically reads the current snapshot, applies an updater, and writes the
   * resulting snapshot while holding the same per-file queue as `save()`.
   * Callers must derive their result from the callback's current value so
   * concurrent locator appends cannot overwrite one another.
   */
  public async update(
    applicantId: string,
    fingerprint: string,
    updater: AppointmentStatusUpdater,
  ): Promise<AppointmentStatusRecord> {
    const file = appointmentStatusFile(this.directory, applicantId, fingerprint);
    if (typeof updater !== "function") {
      throw new Error("APPOINTMENT_STATUS_UPDATER_REQUIRED");
    }
    return this.#enqueue(file, () => this.#withFileLease(file, async () => {
        const current = await this.#read(file, applicantId, fingerprint);
        const next = await updater(current);
        const validated = validateRecord(next);
        if (validated.applicantId !== applicantId || validated.fingerprint !== fingerprint) {
          throw new Error("APPOINTMENT_STATUS_IDENTITY_MISMATCH");
        }
        await this.#write(file, validated);
        return cloneRecord(validated);
      }));
  }

  /** Alias for integrations that name this operation a read-modify-write. */
  public async mutate(
    applicantId: string,
    fingerprint: string,
    updater: AppointmentStatusUpdater,
  ): Promise<AppointmentStatusRecord> {
    return this.update(applicantId, fingerprint, updater);
  }

  /** Explicit alias for callers that prefer the operation's persistence name. */
  public async updateRecord(
    applicantId: string,
    fingerprint: string,
    updater: AppointmentStatusUpdater,
  ): Promise<AppointmentStatusRecord> {
    return this.update(applicantId, fingerprint, updater);
  }

  async #read(
    file: string,
    applicantId: string,
    fingerprint: string,
  ): Promise<AppointmentStatusRecord | null> {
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
    return cloneRecord(record);
  }

  /**
   * Validation accepts unknown input deliberately: persisted data is an
   * untrusted boundary and malformed records must fail closed at runtime.
   */
  public async save(record: unknown): Promise<void> {
    const validated = validateRecord(record);
    const file = appointmentStatusFile(
      this.directory,
      validated.applicantId,
      validated.fingerprint,
    );
    await this.#enqueue(file, () => this.#withFileLease(file, () => this.#write(file, validated)));
  }

  #enqueue<T>(file: string, work: () => Promise<T>): Promise<T> {
    const previous = AppointmentStatusStore.#tails.get(file) ?? Promise.resolve();
    const queued = previous.then(work);
    const retained = queued.then(() => undefined, () => undefined);
    AppointmentStatusStore.#tails.set(file, retained);
    return queued.finally(() => {
      if (AppointmentStatusStore.#tails.get(file) === retained) {
        AppointmentStatusStore.#tails.delete(file);
      }
    });
  }

  async #withFileLease<T>(file: string, work: () => Promise<T>): Promise<T> {
    const lease = await acquireFileLease(resolve(file), {
      busyError: "APPOINTMENT_STATUS_LOCK_BUSY",
      endpointSecret: APPOINTMENT_STATUS_LEASE_SECRET,
      waitMilliseconds: APPOINTMENT_STATUS_LEASE_WAIT_MS,
    });
    try {
      return await work();
    } finally {
      await lease.release();
    }
  }

  async #write(file: string, record: AppointmentStatusRecord): Promise<void> {
    await this.#fileSystem.mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await this.#fileSystem.writeFile(temporary, `${JSON.stringify(coreRecord(record), null, 2)}\n`, {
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
  return decorateRecord({
    schemaVersion: 2,
    applicantId,
    fingerprint,
    latestAttempt: {
      outcome: "NOT_STARTED",
      reason: null,
      province: null,
      route: null,
      updatedAt,
    },
    appointments: [],
    updatedAt,
  });
}

/** Returns a defensive copy of the newest appointment history entry. */
export function latestAppointment(
  record: AppointmentStatusRecord,
): AppointmentHistoryEntry | null {
  const current = validateRecord(record);
  const latest = current.appointments.at(-1);
  return latest === undefined ? null : structuredClone(latest);
}

/** Returns a defensive copy of the appointment identified by its locator. */
export function appointmentByLocator(
  record: AppointmentStatusRecord,
  locator: string,
): AppointmentHistoryEntry | null {
  const current = validateRecord(record);
  const key = requireNonEmptyString(locator, "locator");
  const found = current.appointments.find(({ confirmation }) => confirmation.locator === key);
  return found === undefined ? null : structuredClone(found);
}

/** A public read-time normalizer for callers that receive raw status JSON. */
export function normalizeAppointmentStatusRecord(value: unknown): AppointmentStatusRecord {
  return validateRecord(value);
}

/** Returns a new record with the latest website-attempt outcome. */
export function withAttemptOutcome(
  record: AppointmentStatusRecord,
  attempt: AppointmentAttempt,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  const latestAttempt = validateAttempt(attempt);
  return decorateRecord({
    ...coreRecord(current),
    latestAttempt,
    updatedAt: latestAttempt.updatedAt,
  });
}

/** Marks a submission result as unknown until authoritative reconciliation. */
export function withAppointmentResultUnknown(
  record: AppointmentStatusRecord,
  updatedAt: string,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  if (current.appointmentState === "CONFIRMED") {
    throw new Error("CONFIRMED_APPOINTMENT_CANNOT_BECOME_UNKNOWN");
  }
  return decorateRecord({
    ...coreRecord(current),
    appointmentState: "RESULT_UNKNOWN",
    updatedAt: requireTimestamp(updatedAt, "updatedAt"),
  });
}

/**
 * Appends a confirmation by locator, or returns an unchanged clone when the
 * exact locator and immutable facts have already been observed.
 */
export function withAppointmentConfirmation(
  record: AppointmentStatusRecord,
  confirmation: AppointmentConfirmationInput,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  const validated = validateConfirmation(confirmation);
  const existing = current.appointments.find(
    ({ confirmation: item }) => item.locator === validated.locator,
  );
  if (existing !== undefined) {
    if (!sameConfirmation(existing.confirmation, validated)) {
      throw new Error("APPOINTMENT_LOCATOR_CONFLICT");
    }
    return cloneRecord(current);
  }

  const { appointmentState: _appointmentState, ...withoutState } = coreRecord(current);
  const entry: AppointmentHistoryEntry = {
    confirmation: validated,
    pdf: pendingPdfStatus(validated.confirmedAt),
    discord: pendingDiscordStatus(validated.confirmedAt),
  };
  return decorateRecord({
    ...withoutState,
    appointments: [...current.appointments.map((item) => structuredClone(item)), entry],
    updatedAt: validated.confirmedAt,
  });
}

/**
 * Reconciles one locator with facts freshly read from the authoritative site.
 * A stale local date/time must not win over that observation. Delivery state is
 * reset because a changed confirmation needs a freshly verified receipt.
 */
export function withAuthoritativeAppointmentConfirmation(
  record: AppointmentStatusRecord,
  confirmation: AppointmentConfirmationInput,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  const validated = validateConfirmation(confirmation);
  const existingIndex = current.appointments.findIndex(
    ({ confirmation: item }) => item.locator === validated.locator,
  );
  if (existingIndex < 0) return withAppointmentConfirmation(current, validated);
  const existing = current.appointments[existingIndex]!;
  if (sameConfirmation(existing.confirmation, validated)) return cloneRecord(current);
  const { appointmentState: _appointmentState, ...withoutState } = coreRecord(current);
  const appointments = current.appointments.map((entry, index) =>
    index === existingIndex
      ? {
          confirmation: validated,
          pdf: pendingPdfStatus(validated.confirmedAt),
          discord: pendingDiscordStatus(validated.confirmedAt),
        }
      : structuredClone(entry),
  );
  return decorateRecord({
    ...withoutState,
    appointments,
    updatedAt: validated.confirmedAt,
  });
}

export function withPdfStatus(
  record: AppointmentStatusRecord,
  pdf: PdfStatusUpdate,
): AppointmentStatusRecord;
export function withPdfStatus(
  record: AppointmentStatusRecord,
  locator: string,
  pdf: PdfDeliveryState,
): AppointmentStatusRecord;
export function withPdfStatus(
  record: AppointmentStatusRecord,
  pdf: PdfDeliveryState,
  locator: string,
): AppointmentStatusRecord;
export function withPdfStatus(
  record: AppointmentStatusRecord,
  locatorOrPdf: string | PdfStatusUpdate,
  pdfOrLocator?: PdfDeliveryState | string,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  if (current.appointments.length === 0) {
    throw new Error("PDF_STATUS_REQUIRES_CONFIRMED_APPOINTMENT");
  }
  const { locator, update } = scopedUpdate(locatorOrPdf, pdfOrLocator, "pdf");
  const validated = validatePdfStatus(stripScopeLocator(update));
  return updateAppointmentEntry(current, locator, {
    pdf: validated,
    updatedAt: validated.updatedAt,
  });
}

export function withDiscordStatus(
  record: AppointmentStatusRecord,
  discord: DiscordStatusUpdate,
): AppointmentStatusRecord;
export function withDiscordStatus(
  record: AppointmentStatusRecord,
  locator: string,
  discord: DiscordDeliveryState,
): AppointmentStatusRecord;
export function withDiscordStatus(
  record: AppointmentStatusRecord,
  discord: DiscordDeliveryState,
  locator: string,
): AppointmentStatusRecord;
export function withDiscordStatus(
  record: AppointmentStatusRecord,
  locatorOrDiscord: string | DiscordStatusUpdate,
  discordOrLocator?: DiscordDeliveryState | string,
): AppointmentStatusRecord {
  const current = validateRecord(record);
  if (current.appointments.length === 0) {
    throw new Error("DISCORD_STATUS_REQUIRES_CONFIRMED_APPOINTMENT");
  }
  const { locator, update } = scopedUpdate(locatorOrDiscord, discordOrLocator, "discord");
  const validated = validateDiscordStatus(stripScopeLocator(update));
  return updateAppointmentEntry(current, locator, {
    discord: validated,
    updatedAt: validated.updatedAt,
  });
}

function scopedUpdate(
  locatorOrUpdate: string | PdfStatusUpdate | DiscordStatusUpdate,
  updateOrLocator: PdfDeliveryState | DiscordDeliveryState | string | undefined,
  kind: "pdf" | "discord",
): { readonly locator: string; readonly update: PdfDeliveryState | DiscordDeliveryState } {
  let locator: string | undefined;
  let update: PdfDeliveryState | DiscordDeliveryState;
  if (typeof locatorOrUpdate === "string") {
    locator = requireNonEmptyString(locatorOrUpdate, "locator");
    if (typeof updateOrLocator === "string" || updateOrLocator === undefined) {
      throw new Error(`${kind.toUpperCase()}_STATUS_UPDATE_REQUIRED`);
    }
    update = updateOrLocator;
    if (isObject(update) && "locator" in update && update.locator !== undefined) {
      const normalizedInline = requireNonEmptyString(update.locator, "locator");
      if (locator !== normalizedInline) {
        throw new Error("APPOINTMENT_LOCATOR_CONFLICT");
      }
    }
  } else {
    update = locatorOrUpdate;
    if (typeof updateOrLocator === "string") {
      locator = requireNonEmptyString(updateOrLocator, "locator");
    }
    const inlineLocator = isObject(locatorOrUpdate) && "locator" in locatorOrUpdate
      ? locatorOrUpdate.locator
      : undefined;
    if (inlineLocator !== undefined) {
      const normalizedInline = requireNonEmptyString(inlineLocator, "locator");
      if (locator !== undefined && locator !== normalizedInline) {
        throw new Error("APPOINTMENT_LOCATOR_CONFLICT");
      }
      locator = normalizedInline;
    }
  }
  return {
    locator: locator ?? "",
    update,
  };
}

function stripScopeLocator(
  update: PdfDeliveryState | DiscordDeliveryState,
): PdfDeliveryState | DiscordDeliveryState {
  if (!isObject(update)) invalidRecord();
  if (!("locator" in update)) return update as PdfDeliveryState | DiscordDeliveryState;
  const { locator: _locator, ...status } = update;
  return status;
}

function updateAppointmentEntry(
  current: AppointmentStatusRecord,
  locator: string,
  update: {
    readonly pdf?: PdfDeliveryState;
    readonly discord?: DiscordDeliveryState;
    readonly updatedAt: string;
  },
): AppointmentStatusRecord {
  if (locator === "") {
    const latest = current.appointments.at(-1);
    if (latest === undefined) {
      throw new Error("PDF_STATUS_REQUIRES_CONFIRMED_APPOINTMENT");
    }
    locator = latest.confirmation.locator;
  }
  let found = false;
  const appointments = current.appointments.map((entry) => {
    if (entry.confirmation.locator !== locator) return structuredClone(entry);
    found = true;
    return {
      confirmation: structuredClone(entry.confirmation),
      pdf: update.pdf === undefined ? structuredClone(entry.pdf) : update.pdf,
      discord: update.discord === undefined ? structuredClone(entry.discord) : update.discord,
    };
  });
  if (!found) throw new Error("APPOINTMENT_LOCATOR_NOT_FOUND");
  return decorateRecord({
    ...coreRecord(current),
    appointments,
    updatedAt: requireTimestamp(update.updatedAt, "updatedAt"),
  });
}

function parseRecord(raw: string): AppointmentStatusRecord {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("INVALID_APPOINTMENT_STATUS_RECORD");
  }
  try {
    return normalizeAppointmentStatusRecord(value);
  } catch {
    throw new Error("INVALID_APPOINTMENT_STATUS_RECORD");
  }
}

function validateRecord(value: unknown): AppointmentStatusRecord {
  if (!isObject(value)) invalidRecord();
  const schemaVersion = (value as Record<string, unknown>).schemaVersion;
  if (schemaVersion === 1) return migrateLegacyRecord(value);
  if (schemaVersion === 2) return validateV2Record(value);
  invalidRecord();
}

function migrateLegacyRecord(value: unknown): AppointmentStatusRecord {
  const legacy = validateLegacyRecord(value);
  const core = {
    schemaVersion: 2 as const,
    applicantId: legacy.applicantId,
    fingerprint: legacy.fingerprint,
    latestAttempt: legacy.latestAttempt,
    appointments: legacy.appointment.state === "CONFIRMED"
      ? [{
          confirmation: legacy.appointment.confirmation!,
          pdf: legacy.pdf,
          discord: legacy.discord,
        }]
      : [],
    updatedAt: legacy.updatedAt,
  };
  if (legacy.appointment.state === "RESULT_UNKNOWN") {
    return decorateRecord({ ...core, appointmentState: "RESULT_UNKNOWN" });
  }
  return decorateRecord(core);
}

function validateLegacyRecord(value: unknown): {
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
} {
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

function validateV2Record(value: unknown): AppointmentStatusRecord {
  const record = objectWithKeys(value, [
    "schemaVersion", "applicantId", "fingerprint", "latestAttempt", "appointments", "updatedAt",
  ], ["appointmentState", "appointment", "pdf", "discord"]);
  if (record.schemaVersion !== 2 || !Array.isArray(record.appointments)) invalidRecord();
  const appointments = record.appointments.map(validateAppointmentHistoryEntry);
  const locators = new Set<string>();
  for (const entry of appointments) {
    if (locators.has(entry.confirmation.locator)) invalidRecord();
    locators.add(entry.confirmation.locator);
  }
  const appointmentState = record.appointmentState;
  if (
    appointmentState !== undefined &&
    appointmentState !== "NONE" &&
    appointmentState !== "RESULT_UNKNOWN" &&
    appointmentState !== "CONFIRMED"
  ) {
    invalidRecord();
  }
  if (appointmentState === "NONE" && appointments.length > 0) invalidRecord();
  if (appointmentState === "CONFIRMED" && appointments.length === 0) invalidRecord();
  const core: AppointmentStatusRecordCore = {
    schemaVersion: 2,
    applicantId: requireApplicantId(record.applicantId),
    fingerprint: requireFingerprint(record.fingerprint),
    latestAttempt: validateAttempt(record.latestAttempt),
    appointments,
    updatedAt: requireTimestamp(record.updatedAt, "updatedAt"),
  };
  const normalized: AppointmentStatusRecordCore = appointmentState === undefined
    ? core
    : { ...core, appointmentState: appointmentState as AppointmentState };
  validateCompatibilityViews(record, normalized);
  return decorateRecord(normalized);
}

/**
 * A structured clone turns the compatibility accessors into data properties.
 * Accept them only when they describe the v2 history exactly; stale or
 * hand-edited legacy views must still fail closed.
 */
function validateCompatibilityViews(
  record: Record<string, unknown>,
  core: AppointmentStatusRecordCore,
): void {
  const latest = core.appointments.at(-1) ?? null;
  const expectedState = core.appointmentState ?? (
    latest === null
      ? (isUnknownAttempt(core.latestAttempt) ? "RESULT_UNKNOWN" : "NONE")
      : "CONFIRMED"
  );
  if (Object.prototype.hasOwnProperty.call(record, "appointment")) {
    const view = objectWithKeys(record.appointment, ["state", "confirmation"]);
    if (view.state !== expectedState) invalidRecord();
    if (view.confirmation === null) {
      if (latest !== null && expectedState !== "RESULT_UNKNOWN") invalidRecord();
    } else {
      if (latest === null || !sameConfirmationValue(
        latest.confirmation,
        validateConfirmation(view.confirmation),
      )) invalidRecord();
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, "pdf")) {
    const expected = latest?.pdf ?? pendingPdfStatus(core.updatedAt);
    if (!samePdfStatus(expected, validatePdfStatus(record.pdf))) invalidRecord();
  }
  if (Object.prototype.hasOwnProperty.call(record, "discord")) {
    const expected = latest?.discord ?? pendingDiscordStatus(core.updatedAt);
    if (!sameDiscordStatus(expected, validateDiscordStatus(record.discord))) invalidRecord();
  }
}

function validateAppointmentHistoryEntry(value: unknown): AppointmentHistoryEntry {
  const entry = objectWithKeys(value, ["confirmation", "pdf", "discord"]);
  return {
    confirmation: validateConfirmation(entry.confirmation),
    pdf: validatePdfStatus(entry.pdf),
    discord: validateDiscordStatus(entry.discord),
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

function validateAppointment(value: unknown): {
  readonly state: AppointmentState;
  readonly confirmation: ConfirmedAppointment | null;
} {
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

function objectWithKeys(
  value: unknown,
  keys: readonly string[],
  optionalKeys: readonly string[] = [],
  compatibilityKeys: readonly string[] = [],
): Record<string, unknown> {
  if (!isObject(value)) invalidRecord();
  const record = value as Record<string, unknown>;
  const allowed = new Set([...keys, ...optionalKeys]);
  const compatibility = new Set(compatibilityKeys);
  if (
    Object.keys(record).some((key) => !allowed.has(key)) ||
    Object.keys(record).some((key) => compatibility.has(key) && !isGetterProperty(record, key)) ||
    !keys.every((key) => key in record)
  ) {
    invalidRecord();
  }
  return record;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGetterProperty(value: Record<string, unknown>, key: string): boolean {
  return Object.getOwnPropertyDescriptor(value, key)?.get !== undefined;
}

function coreRecord(record: AppointmentStatusRecord): AppointmentStatusRecordCore {
  const { appointment: _appointment, pdf: _pdf, discord: _discord, ...core } = record;
  return core;
}

function cloneRecord(record: AppointmentStatusRecord): AppointmentStatusRecord {
  return decorateRecord(structuredClone(coreRecord(record)));
}

function decorateRecord(core: AppointmentStatusRecordCore): AppointmentStatusRecord {
  const record = core as AppointmentStatusRecord;
  Object.defineProperties(record, {
    appointment: {
      configurable: false,
      enumerable: true,
      get: () => legacyAppointmentView(record),
    },
    pdf: {
      configurable: false,
      enumerable: true,
      get: () => latestAppointmentView(record)?.pdf ?? pendingPdfStatus(record.updatedAt),
    },
    discord: {
      configurable: false,
      enumerable: true,
      get: () => latestAppointmentView(record)?.discord ?? pendingDiscordStatus(record.updatedAt),
    },
  });
  return record;
}

function legacyAppointmentView(record: AppointmentStatusRecord): LegacyAppointmentView {
  const latest = latestAppointmentView(record);
  return {
    state: record.appointmentState ?? (
      latest === null
        ? (isUnknownAttempt(record.latestAttempt) ? "RESULT_UNKNOWN" : "NONE")
        : "CONFIRMED"
    ),
    confirmation: latest === null ? null : latest.confirmation,
  };
}

function latestAppointmentView(record: AppointmentStatusRecord): AppointmentHistoryEntry | null {
  return record.appointments.at(-1) ?? null;
}

function isUnknownAttempt(attempt: AppointmentAttempt): boolean {
  return attempt.outcome === "SUBMIT_RESULT_UNKNOWN" || attempt.outcome === "RESULT_UNKNOWN";
}

function pendingPdfStatus(updatedAt: string): PdfDeliveryState {
  return { status: "PENDING", evidence: null, failureReason: null, updatedAt };
}

function pendingDiscordStatus(updatedAt: string): DiscordDeliveryState {
  return { status: "PENDING", failureReason: null, updatedAt };
}

function sameConfirmation(left: ConfirmedAppointment, right: ConfirmedAppointment): boolean {
  return left.locator === right.locator &&
    left.date === right.date &&
    left.time === right.time &&
    left.office === right.office &&
    left.procedure === right.procedure &&
    left.province === right.province &&
    left.documentNumber === right.documentNumber;
}

function sameConfirmationValue(left: ConfirmedAppointment, right: ConfirmedAppointment): boolean {
  return sameConfirmation(left, right) && left.confirmedAt === right.confirmedAt;
}

function samePdfStatus(left: PdfDeliveryState, right: PdfDeliveryState): boolean {
  if (
    left.status !== right.status ||
    left.failureReason !== right.failureReason ||
    left.updatedAt !== right.updatedAt
  ) return false;
  if (left.evidence === null || right.evidence === null) return left.evidence === right.evidence;
  return left.evidence.uri === right.evidence.uri &&
    left.evidence.sha256 === right.evidence.sha256 &&
    left.evidence.byteLength === right.evidence.byteLength;
}

function sameDiscordStatus(left: DiscordDeliveryState, right: DiscordDeliveryState): boolean {
  return left.status === right.status &&
    left.failureReason === right.failureReason &&
    left.updatedAt === right.updatedAt;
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
