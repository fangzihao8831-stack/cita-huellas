import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";

export interface DiscordStatusTransport {
  createJson(url: string, payload: Record<string, unknown>): Promise<{ id: string }>;
  editJson(url: string, messageId: string, payload: Record<string, unknown>): Promise<void>;
  postJson(url: string, payload: Record<string, unknown>): Promise<void>;
  editPdf?(url: string, messageId: string, payload: Record<string, unknown>, attachment: { fileName: string; data: Uint8Array }): Promise<void>;
}

export type ConfirmationDeliveryStatus = "PENDING" | "SENT" | "FAILED";
export type PdfDeliveryStatus = "PENDING" | "SAVED" | "FAILED";

export interface PendingPdfReference {
  relativePath: string;
  fileName: string;
  sha256: string;
  byteLength: number;
}

/** Delivery state for one authoritative appointment locator. */
export interface AppointmentNotificationStatus {
  locator: string;
  confirmationKey: string;
  confirmationMessage: string;
  confirmationStatus: ConfirmationDeliveryStatus;
  confirmationFailureReason: string | null;
  messageId?: string;
  pdfStatus: PdfDeliveryStatus;
  pdfFailureReason: string | null;
  pdfAttached: boolean;
  pdfEvidence?: PendingPdfReference;
  pendingPdf?: PendingPdfReference;
}

export interface AppointmentDeliveryApplicant {
  id: string;
  fullName: string;
  documentNumber: string;
  latestResult: string;
  messageId?: string;
  pdfAttached?: boolean;
  pendingPdf?: PendingPdfReference;
  appointments?: Record<string, AppointmentNotificationStatus>;
}

export interface ApplicantIdentity {
  readonly id: string;
  readonly fullName: string;
  readonly documentNumber: string;
}

export interface DiscordApplicantStatus extends AppointmentDeliveryApplicant {
  status: string;
  currentStep: string;
  furthestStep: string;
  startedAt: string;
  lastHeartbeat: string;
  lastProgressAt: string;
  nextAttemptAt: string | null;
  attempts: number;
  noSlots: number;
  temporaryFailures: number;
  pageFailures: number;
  rejections: number;
  recent: string[];
  needsAction: boolean;
  confirmed: boolean;
  anomalyStreak: number;
  anomalyAlerted: boolean;
  deliveryOverflow?: number;
  dedupeKeys?: string[];
}

export interface AppointmentDeliveryFlushOptions<TItem extends AppointmentDeliveryApplicant> {
  item: TItem;
  webhookUrl: string;
  pdfRoot: string;
  transport: DiscordStatusTransport;
  now: Date;
  identityRotationCount: number;
  buildApplicantPayload: (
    item: TItem,
    now: Date,
    identityRotationCount: number,
  ) => Record<string, unknown>;
  persist: () => Promise<void>;
}

export async function trustedPdfReference(
  pdfRoot: string,
  attachment: { filePath: string; fileName: string; sha256: string; byteLength: number },
): Promise<PendingPdfReference> {
  if (!/^sha256:[a-f0-9]{64}$/.test(attachment.sha256)) throw new Error("DISCORD_PDF_HASH_INVALID");
  if (!Number.isSafeInteger(attachment.byteLength) || attachment.byteLength <= 0) throw new Error("DISCORD_PDF_LENGTH_INVALID");
  if (
    attachment.fileName !== basename(attachment.fileName) ||
    attachment.fileName.length === 0 || attachment.fileName.length > 255 ||
    extname(attachment.fileName).toLowerCase() !== ".pdf" ||
    /[\u0000-\u001f\u007f]/.test(attachment.fileName)
  ) throw new Error("DISCORD_PDF_FILE_NAME_INVALID");
  const root = await realpath(pdfRoot);
  const actual = await realpath(resolve(attachment.filePath));
  if (!isContained(root, actual)) throw new Error("DISCORD_PDF_OUTSIDE_ROOT");
  const fromRoot = relative(root, actual);
  if (isAbsolute(fromRoot) || fromRoot === "" || fromRoot.startsWith("..")) throw new Error("DISCORD_PDF_OUTSIDE_ROOT");
  const bytes = await readFile(actual);
  if (
    bytes.length !== attachment.byteLength ||
    `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== attachment.sha256 ||
    !bytes.subarray(0, 5).equals(Buffer.from("%PDF-", "ascii")) ||
    !bytes.subarray(Math.max(0, bytes.length - 128)).toString("ascii").includes("%%EOF")
  ) throw new Error("DISCORD_PDF_INVALID");
  return { relativePath: fromRoot, fileName: attachment.fileName, sha256: attachment.sha256, byteLength: attachment.byteLength };
}

export async function flushApplicantPdf<TItem extends AppointmentDeliveryApplicant>(
  options: AppointmentDeliveryFlushOptions<TItem>,
): Promise<void> {
  const { item } = options;
  if (item.pendingPdf === undefined || item.messageId === undefined || options.transport.editPdf === undefined) return;
  let bytes: Buffer;
  try {
    const root = await realpath(options.pdfRoot);
    const candidate = resolve(root, item.pendingPdf.relativePath);
    const actual = await realpath(candidate);
    if (!isContained(root, actual)) throw new Error("DISCORD_PDF_OUTSIDE_ROOT");
    bytes = await readFile(actual);
    if (
      bytes.length !== item.pendingPdf.byteLength ||
      `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== item.pendingPdf.sha256
    ) throw new Error("DISCORD_PDF_INVALID");
    await options.transport.editPdf(
      options.webhookUrl,
      item.messageId,
      {
        ...options.buildApplicantPayload(item, options.now, options.identityRotationCount),
        attachments: [{ id: 0, filename: item.pendingPdf.fileName, description: "预约回执 PDF" }],
      },
      { fileName: item.pendingPdf.fileName, data: bytes },
    );
  } catch (error) {
    item.latestResult = "网站已确认，但 PDF 回执附加失败，需要人工检查";
    if (httpStatus(error) === 404) {
      // The pending PDF remains durable; the next flush recreates its message.
      delete item.messageId;
      await options.persist();
    }
    return;
  }
  delete item.pendingPdf;
  item.pdfAttached = true;
  item.latestResult = "网站已确认，PDF 回执已附加";
  await options.persist();
}

export function markAppointmentConfirmed(
  item: AppointmentDeliveryApplicant,
  locator: string,
  message: string,
): void {
  const appointment = ensureAppointmentNotification(item, locator, message);
  if (!(appointment.confirmationStatus === "SENT" && appointment.messageId !== undefined)) {
    appointment.confirmationStatus = "PENDING";
    appointment.confirmationFailureReason = null;
  }
}

export function queueAppointmentPdf(
  item: AppointmentDeliveryApplicant,
  locator: string,
  trusted: PendingPdfReference,
): boolean {
  const appointment = ensureAppointmentNotification(item, locator, "网站已确认预约");
  const existing = appointment.pendingPdf ?? appointment.pdfEvidence;
  if (existing !== undefined) {
    if (!samePdfReference(existing, trusted)) throw new Error("DISCORD_APPOINTMENT_PDF_CONFLICT");
    if (appointment.pdfStatus === "SAVED") return false;
  }
  appointment.pendingPdf = trusted;
  delete appointment.pdfEvidence;
  appointment.pdfStatus = "PENDING";
  appointment.pdfFailureReason = null;
  appointment.pdfAttached = false;
  return true;
}

export function cloneAppointmentState(
  appointments: Record<string, AppointmentNotificationStatus> | undefined,
): { appointments?: Record<string, AppointmentNotificationStatus> } {
  return appointments === undefined ? {} : { appointments: structuredClone(appointments) };
}

export function safeEventKeyPart(value: string): string {
  if (/^[A-Za-z0-9_.-]{1,128}$/.test(value)) return value;
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function requireLocator(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("DISCORD_APPOINTMENT_LOCATOR_REQUIRED");
  }
  const locator = value.trim();
  if (locator.length > 512 || /[\u0000-\u001f\u007f]/.test(locator)) {
    throw new Error("DISCORD_APPOINTMENT_LOCATOR_INVALID");
  }
  return locator;
}

export function requireOptionalLocator(value: unknown): string | undefined {
  return value === undefined ? undefined : requireLocator(value);
}

export function ensureAppointmentNotification(
  item: AppointmentDeliveryApplicant,
  locator: string,
  message: string,
): AppointmentNotificationStatus {
  const normalizedLocator = requireLocator(locator);
  const normalizedMessage = boundedConfirmationMessage(message.trim() || "网站已确认预约");
  const appointments = safeAppointmentMap(item);
  const current = Object.prototype.hasOwnProperty.call(appointments, normalizedLocator)
    ? appointments[normalizedLocator]
    : undefined;
  if (current !== undefined) {
    if (
      current.confirmationMessage !== normalizedMessage &&
      !(current.confirmationStatus === "SENT" && current.messageId !== undefined)
    ) {
      current.confirmationMessage = normalizedMessage;
    }
    return current;
  }
  const appointment: AppointmentNotificationStatus = {
    locator: normalizedLocator,
    confirmationKey: `confirmed:${item.id}:${safeEventKeyPart(normalizedLocator)}`,
    confirmationMessage: normalizedMessage,
    confirmationStatus: "PENDING",
    confirmationFailureReason: null,
    pdfStatus: "PENDING",
    pdfFailureReason: null,
    pdfAttached: false,
  };
  Object.defineProperty(appointments, normalizedLocator, {
    value: appointment,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return appointment;
}

export function samePdfReference(
  left: PendingPdfReference,
  right: PendingPdfReference,
): boolean {
  return left.relativePath === right.relativePath &&
    left.fileName === right.fileName &&
    left.sha256 === right.sha256 &&
    left.byteLength === right.byteLength;
}

export function httpStatus(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
    ? (error as { status: number }).status
    : undefined;
}

export async function flushAppointmentNotifications<TItem extends AppointmentDeliveryApplicant>(
  options: AppointmentDeliveryFlushOptions<TItem>,
): Promise<void> {
  const { item } = options;
  if (item.appointments === undefined) return;
  for (const appointment of Object.values(item.appointments)) {
    if (appointment.messageId === undefined) {
      try {
        appointment.messageId = (await options.transport.createJson(
          options.webhookUrl,
          appointmentPayload(options.buildApplicantPayload(item, options.now, options.identityRotationCount), item, appointment),
        )).id;
        appointment.confirmationStatus = "SENT";
        appointment.confirmationFailureReason = null;
        await options.persist();
      } catch (error) {
        appointment.confirmationStatus = "FAILED";
        appointment.confirmationFailureReason = deliveryFailureReason(error, "DISCORD_CONFIRMATION_FAILED");
        await options.persist();
        continue;
      }
    } else if (appointment.confirmationStatus !== "SENT") {
      try {
        await options.transport.editJson(
          options.webhookUrl,
          appointment.messageId,
          appointmentPayload(options.buildApplicantPayload(item, options.now, options.identityRotationCount), item, appointment),
        );
        appointment.confirmationStatus = "SENT";
        appointment.confirmationFailureReason = null;
        await options.persist();
      } catch (error) {
        if (httpStatus(error) === 404) {
          delete appointment.messageId;
          appointment.confirmationStatus = "PENDING";
          appointment.confirmationFailureReason = null;
        } else {
          appointment.confirmationStatus = "FAILED";
          appointment.confirmationFailureReason = deliveryFailureReason(error, "DISCORD_CONFIRMATION_FAILED");
        }
        await options.persist();
        continue;
      }
    }
    await flushAppointmentPdf(options, appointment);
  }
}

export function appointmentPayload(
  basePayload: Record<string, unknown>,
  item: Pick<AppointmentDeliveryApplicant, "fullName" | "documentNumber">,
  appointment: AppointmentNotificationStatus,
): Record<string, unknown> {
  const embeds = basePayload.embeds;
  if (!Array.isArray(embeds) || embeds.length === 0 || !record(embeds[0])) return basePayload;
  const first = embeds[0];
  const fields = Array.isArray(first.fields) ? first.fields : [];
  return {
    ...basePayload,
    embeds: [{
      ...first,
      title: `${item.fullName} · ${item.documentNumber} · 预约 ${appointment.locator}`,
      description: appointment.confirmationMessage.slice(0, 1_500),
      fields: [
        ...fields,
        field("预约编号", appointment.locator, false),
      ],
      footer: { text: `confirmation:${appointment.confirmationKey}` },
    }],
  };
}

export function validateAppointmentNotifications(value: unknown, applicantId: string): void {
  if (!record(value) || Array.isArray(value)) throw new Error();
  for (const [key, candidate] of Object.entries(value)) {
    if (!safeText(key, 512) || !record(candidate)) throw new Error();
    if (candidate.locator !== key || !safeText(candidate.locator, 512)) throw new Error();
    if (!safeText(candidate.confirmationKey, 512) ||
      candidate.confirmationKey !== `confirmed:${applicantId}:${safeEventKeyPart(candidate.locator)}`) throw new Error();
    if (!safeText(candidate.confirmationMessage, 2_048)) throw new Error();
    if (!["PENDING", "SENT", "FAILED"].includes(candidate.confirmationStatus as string)) throw new Error();
    if (candidate.confirmationFailureReason !== null &&
      !safeText(candidate.confirmationFailureReason, 2_048)) throw new Error();
    if (candidate.messageId !== undefined) validMessageId(candidate.messageId);
    if (!["PENDING", "SAVED", "FAILED"].includes(candidate.pdfStatus as string)) throw new Error();
    if (candidate.pdfFailureReason !== null && !safeText(candidate.pdfFailureReason, 2_048)) throw new Error();
    if (typeof candidate.pdfAttached !== "boolean") throw new Error();
    if (candidate.pdfEvidence !== undefined) validatePendingPdf(candidate.pdfEvidence);
    if (candidate.pendingPdf !== undefined) validatePendingPdf(candidate.pendingPdf);
    if (candidate.pdfStatus === "SAVED" &&
      (candidate.pdfAttached !== true || candidate.pdfEvidence === undefined || candidate.pendingPdf !== undefined)) throw new Error();
    if (candidate.pdfStatus !== "SAVED" && candidate.pdfAttached === true) throw new Error();
  }
}

export function validatePendingPdf(value: unknown): void {
  if (!record(value) || !safeText(value.relativePath, 1_024) || isAbsolute(value.relativePath as string)) throw new Error();
  const normalized = value.relativePath as string;
  if (normalized === "" || normalized.startsWith("..") || normalized.includes("\0")) throw new Error();
  if (!safeText(value.fileName, 255) || value.fileName !== basename(value.fileName as string) ||
    extname(value.fileName as string).toLowerCase() !== ".pdf") throw new Error();
  if (typeof value.sha256 !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.sha256)) throw new Error();
  if (!Number.isSafeInteger(value.byteLength) || (value.byteLength as number) <= 0) throw new Error();
}

function safeAppointmentMap(item: AppointmentDeliveryApplicant): Record<string, AppointmentNotificationStatus> {
  const current = item.appointments;
  if (current === undefined) {
    const fresh = Object.create(null) as Record<string, AppointmentNotificationStatus>;
    item.appointments = fresh;
    return fresh;
  }
  if (Object.getPrototypeOf(current) === null) return current;
  const fresh = Object.create(null) as Record<string, AppointmentNotificationStatus>;
  for (const key of Object.keys(current)) {
    Object.defineProperty(fresh, key, {
      value: current[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  item.appointments = fresh;
  return fresh;
}

async function flushAppointmentPdf<TItem extends AppointmentDeliveryApplicant>(
  options: AppointmentDeliveryFlushOptions<TItem>,
  appointment: AppointmentNotificationStatus,
): Promise<void> {
  if (
    appointment.pendingPdf === undefined ||
    appointment.messageId === undefined ||
    options.transport.editPdf === undefined
  ) return;
  const pending = appointment.pendingPdf;
  let bytes: Buffer;
  try {
    const root = await realpath(options.pdfRoot);
    const candidate = resolve(root, pending.relativePath);
    const actual = await realpath(candidate);
    if (!isContained(root, actual)) throw new Error("DISCORD_PDF_OUTSIDE_ROOT");
    bytes = await readFile(actual);
    if (
      bytes.length !== pending.byteLength ||
      `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== pending.sha256
    ) throw new Error("DISCORD_PDF_INVALID");
    await options.transport.editPdf(
      options.webhookUrl,
      appointment.messageId,
      {
        ...appointmentPayload(options.buildApplicantPayload(options.item, options.now, options.identityRotationCount), options.item, appointment),
        attachments: [{ id: 0, filename: pending.fileName, description: "预约回执 PDF" }],
      },
      { fileName: pending.fileName, data: bytes },
    );
  } catch (error) {
    if (httpStatus(error) === 404) {
      delete appointment.messageId;
      appointment.confirmationStatus = "PENDING";
      appointment.confirmationFailureReason = null;
    }
    appointment.pdfStatus = "FAILED";
    appointment.pdfFailureReason = deliveryFailureReason(error, "DISCORD_PDF_FAILED");
    options.item.latestResult = "网站已确认，但 PDF 回执附加失败，需要人工检查";
    await options.persist();
    return;
  }
  delete appointment.pendingPdf;
  appointment.pdfEvidence = pending;
  appointment.pdfStatus = "SAVED";
  appointment.pdfFailureReason = null;
  appointment.pdfAttached = true;
  options.item.latestResult = "网站已确认，PDF 回执已附加";
  await options.persist();
}

function field(name: string, value: string, inline: boolean): Record<string, unknown> {
  return { name, value: value || "—", inline };
}

function deliveryFailureReason(error: unknown, fallback: string): string {
  void error;
  return fallback;
}

function boundedConfirmationMessage(value: string): string {
  return value.length <= 2_048 ? value : value.slice(0, 2_047) + "…";
}

function isContained(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return fromRoot !== "" && !isAbsolute(fromRoot) && !fromRoot.startsWith("..");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
}

function validMessageId(value: unknown): void {
  if (typeof value !== "string" || !/^\d{1,32}$/.test(value)) throw new Error();
}
