import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  cloneAppointmentState,
  httpStatus,
  flushApplicantPdf,
  flushAppointmentNotifications,
  markAppointmentConfirmed,
  queueAppointmentPdf,
  requireLocator,
  requireOptionalLocator,
  trustedPdfReference,
  validateAppointmentNotifications,
  validatePendingPdf,
  type ApplicantIdentity,
  type DiscordStatusTransport,
  type AppointmentDeliveryApplicant,
  type PendingPdfReference,
} from "./discord-appointment-delivery.js";

export type { DiscordStatusTransport } from "./discord-appointment-delivery.js";

const persistenceOperations = new Map<string, Promise<void>>();
const MAX_PENDING_EVENTS = 10_000;
const MAX_ACTIVE_BATCH_SENT_KEYS = 100_000;

export type RemoteAttemptOutcome =
  | "CONFIRMED" | "NO_SLOTS" | "PROXY_NO_RESPONSE" | "PAGE_REJECTED"
  | "FLAGGED"
  | "FLAG_CODR"
  | "RATE_LIMITED" | "TARGET_TIMEOUT" | "ACTION_REQUIRED" | "OTHER_FAILURE"
  | "PROFILE_IN_USE" | "EXISTING_APPOINTMENT" | "STOPPED_AT_CHECKPOINT";

type ApplicantStatus = AppointmentDeliveryApplicant & { legacyConfirmed?: boolean; legacyConfirmationSent?: boolean; confirmed?: boolean };

interface PendingEvent {
  key: string;
  type?: string;
  applicantId: string | null;
  booked: boolean;
  payload: Record<string, unknown>;
}

interface PersistedState {
  version: 1;
  active: boolean;
  batchMessageId?: string;
  batchStartedAt: string;
  applicants: Record<string, ApplicantStatus>;
  pending: PendingEvent[];
  sentKeys: string[];
}

export class DiscordRemoteStatus {
  readonly #webhookUrl: string;
  readonly #statePath: string;
  readonly #pdfRoot: string;
  readonly #transport: DiscordStatusTransport;
  readonly #clock: () => Date;
  #state: PersistedState | null = null;
  #operation: Promise<void> = Promise.resolve();

  constructor(options: {
    webhookUrl: string;
    pdfRoot: string;
    statePath: string;
    transport: DiscordStatusTransport;
    clock?: () => Date;
  }) {
    this.#webhookUrl = options.webhookUrl;
    this.#statePath = resolve(options.statePath);
    this.#pdfRoot = resolve(options.pdfRoot);
    this.#transport = options.transport;
    this.#clock = options.clock ?? (() => new Date());
  }

  initialize(applicants: readonly ApplicantIdentity[]): Promise<void> {
    return this.#serialize(async () => {
      const now = this.#now();
      const prior = await this.#read();
      const statuses: Record<string, ApplicantStatus> = Object.create(null);
      for (const identity of applicants) {
        const previous = prior?.applicants[identity.id];
        statuses[identity.id] = {
          ...identity,
          ...((previous?.legacyConfirmed === true || previous?.confirmed === true) ? { legacyConfirmed: true } : {}),
          ...(previous?.legacyConfirmationSent === true ? { legacyConfirmationSent: true } : {}),
          latestResult: previous?.latestResult ?? "网站已确认预约",
          ...(previous?.messageId === undefined ? {} : { messageId: previous.messageId }),
          ...(previous?.pdfAttached === undefined ? {} : { pdfAttached: previous.pdfAttached }),
          ...(previous?.pendingPdf === undefined ? {} : { pendingPdf: previous.pendingPdf }),
          ...cloneAppointmentState(previous?.appointments),
        };
      }
      this.#state = {
        version: 1, active: true, batchStartedAt: now, applicants: statuses,
        pending: (prior?.pending ?? []).filter(isImportantPending),
        sentKeys: [],
      };
      await this.#persist();
    });
  }

  finishBatch(_message: string): Promise<void> {
    return this.heartbeat();
  }

  enqueueMajorEvent(
    applicantId: string | null,
    type: string,
    message: string,
    options: { needsAction?: boolean; booked?: boolean; dedupeKey?: string } = {},
  ): Promise<void> {
    return this.#serialize(async () => {
      if (!await this.#enqueue(applicantId, type, message, options)) return;
      await this.#persist();
      void this.#backgroundFlush();
    });
  }

  attemptStarted(_applicantId: string): Promise<void> { return Promise.resolve(); }

  attemptFinished(
    applicantId: string, outcome: RemoteAttemptOutcome, _retryAfterMs?: number,
    _shadowBanEvidence?: { readonly operationCode: string; readonly occurredAt: string },
    shadowBanRotationFailed = false,
  ): Promise<void> {
    if (outcome !== "ACTION_REQUIRED" && outcome !== "OTHER_FAILURE" && !shadowBanRotationFailed) return Promise.resolve();
    return this.majorEvent(applicantId, outcome,
      shadowBanRotationFailed ? "身份轮换失败，已停止重试，需要人工处理。" : "预约流程发生重要错误，需要检查。",
      { needsAction: true, dedupeKey: outcome + ":" + applicantId });
  }

  observeStep(_applicantId: string, _step: string, _unsafeDetail?: string): Promise<void> { return Promise.resolve(); }

  heartbeat(): Promise<void> {
    return this.#serialize(async () => {
      await this.#flushCards();
      await this.#flushPending();
    });
  }

  async testWebhooks(): Promise<void> {
    const payload = {
      content: "✅ Discord Webhook 测试成功",
      embeds: [{
        title: "Cita Huellas Assistant",
        description: "这是一条不包含申请人资料的连接测试消息。",
      }],
      allowed_mentions: { parse: [] },
    };
    await this.#transport.postJson(this.#webhookUrl, payload);
  }

  markConfirmed(applicantId: string, message: string): Promise<void>;
  markConfirmed(applicantId: string, locator: string, message: string): Promise<void>;
  markConfirmed(applicantId: string, confirmation: { locator: string; message: string }): Promise<void>;
  markConfirmed(
    applicantId: string,
    locatorOrMessage: string | { locator: string; message: string },
    maybeMessage?: string,
  ): Promise<void> {
    const objectInput = typeof locatorOrMessage === "object";
    const locator = objectInput
      ? requireLocator(locatorOrMessage.locator)
      : maybeMessage === undefined
        ? undefined
        : requireLocator(locatorOrMessage);
    const message = objectInput
      ? locatorOrMessage.message
      : maybeMessage ?? locatorOrMessage;
    return this.#serialize(async () => {
      const item = this.#state?.applicants[applicantId];
      if (item === undefined) throw new Error("DISCORD_APPLICANT_STATUS_MISSING");
      if (locator !== undefined) markAppointmentConfirmed(item, locator, message);
      else { item.legacyConfirmed = true; item.legacyConfirmationSent = false; }
      item.latestResult = message.slice(0, 2_048);
      await this.#persist();
      void this.#backgroundFlush();
    });
  }

  attachApplicantPdf(applicantId: string, attachment: {
    filePath: string;
    fileName: string;
    sha256: string;
    byteLength: number;
    locator?: string;
  }): Promise<void>;
  attachApplicantPdf(applicantId: string, locator: string, attachment: {
    filePath: string;
    fileName: string;
    sha256: string;
    byteLength: number;
  }): Promise<void>;
  attachApplicantPdf(applicantId: string, attachment: {
    filePath: string;
    fileName: string;
    sha256: string;
    byteLength: number;
  }, locator: string): Promise<void>;
  attachApplicantPdf(
    applicantId: string,
    locatorOrAttachment: string | {
      filePath: string;
      fileName: string;
      sha256: string;
      byteLength: number;
      locator?: string;
    },
    maybeAttachment?: {
      filePath: string;
      fileName: string;
      sha256: string;
      byteLength: number;
    } | string,
  ): Promise<void> {
    const inlineLocator = typeof locatorOrAttachment === "string"
      ? undefined
      : locatorOrAttachment.locator;
    const trailingLocator = typeof maybeAttachment === "string"
      ? maybeAttachment
      : undefined;
    const locator = locatorOrAttachment === undefined
      ? undefined
      : requireOptionalLocator(inlineLocator ?? (
        typeof locatorOrAttachment === "string" ? locatorOrAttachment : trailingLocator
      ));
    const attachment = typeof locatorOrAttachment === "string"
      ? typeof maybeAttachment === "string" ? undefined : maybeAttachment
      : locatorOrAttachment;
    if (attachment === undefined) throw new Error("DISCORD_PDF_ATTACHMENT_REQUIRED");
    return this.#serialize(async () => {
      const item = this.#state?.applicants[applicantId];
      if (item === undefined) throw new Error("DISCORD_APPLICANT_STATUS_MISSING");
      const trusted = await trustedPdfReference(this.#pdfRoot, attachment);
      if (locator !== undefined) {
        if (!queueAppointmentPdf(item, locator, trusted)) return;
        await this.#persist();
        void this.#backgroundFlush();
        return;
      }
      item.pendingPdf = trusted;
      item.pdfAttached = false;
      item.latestResult = "网站已确认，正在附加 PDF 回执";
      await this.#persist();
      void this.#backgroundFlush();
    });
  }

  majorEvent(
    applicantId: string | null,
    type: string,
    message: string,
    options: { needsAction?: boolean; booked?: boolean; dedupeKey?: string } = {},
  ): Promise<void> {
    return this.#serialize(async () => {
      if (!await this.#enqueue(applicantId, type, message, options)) return;
      await this.#persist();
      await this.#flushCards();
      await this.#flushPending();
    });
  }

  async #enqueue(
    applicantId: string | null,
    type: string,
    message: string,
    options: { needsAction?: boolean; booked?: boolean; dedupeKey?: string },
  ): Promise<boolean> {
    if (this.#state === null) throw new Error("DISCORD_STATUS_NOT_INITIALIZED");
    if (options.needsAction !== true && options.booked !== true && type !== "CONFIRMED" && !/ERROR|FAIL|ANOMALY|CRASH/.test(type)) return false;
    const key = options.dedupeKey ?? type + ":" + (applicantId ?? "batch");
    if (this.#state.sentKeys.includes(key) || this.#state.pending.some(item => item.key === key)) return false;
    if (this.#state.pending.length >= MAX_PENDING_EVENTS) throw new Error("DISCORD_PENDING_CAPACITY");
    const applicant = applicantId === null ? undefined : this.#state.applicants[applicantId];
    const action = options.needsAction === true ? "需要操作" : "无需操作";
    this.#state.pending.push({
      key,
      type,
      applicantId,
      booked: options.booked === true,
      payload: safeEventPayload(type, applicant, message, action, key),
    });
    return true;
  }

  async #backgroundFlush(): Promise<void> {
    await this.#serialize(async () => {
      await this.#flushCards();
      await this.#flushPending();
    }).catch(() => undefined);
  }

  async #flushCards(): Promise<void> {
    if (this.#state === null) return;
    for (const item of Object.values(this.#state.applicants)) await this.#upsertApplicant(item);
  }

  async #upsertApplicant(item: ApplicantStatus): Promise<void> {
    if ((item.legacyConfirmed === true && item.legacyConfirmationSent !== true) || (item.pendingPdf !== undefined && item.messageId === undefined)) {
      try {
        if (item.messageId !== undefined) {
          try { await this.#transport.editJson(this.#webhookUrl, item.messageId, applicantPayload(item)); }
          catch (error) {
            if (httpStatus(error) !== 404) return;
            item.messageId = (await this.#transport.createJson(this.#webhookUrl, applicantPayload(item))).id;
          }
        } else item.messageId = (await this.#transport.createJson(this.#webhookUrl, applicantPayload(item))).id;
        item.legacyConfirmationSent = true;
        await this.#persist();
      } catch { return; }
    }
    const now = this.#clock();
    const delivery = {
      item,
      webhookUrl: this.#webhookUrl,
      pdfRoot: this.#pdfRoot,
      transport: this.#transport,
      now,
      identityRotationCount: 0,
      buildApplicantPayload: applicantPayload,
      persist: () => this.#persist(),
    };
    await flushApplicantPdf(delivery);
    await flushAppointmentNotifications(delivery);
  }

  async #flushPending(): Promise<void> {
    if (this.#state === null) return;
    for (const item of [...this.#state.pending]) {
      try {
        await this.#transport.postJson(this.#webhookUrl, item.payload);
      } catch { return; }
      this.#state.pending = this.#state.pending.filter(({ key }) => key !== item.key);
      this.#state.sentKeys = [...this.#state.sentKeys, item.key].slice(-1_000);
      await this.#persist();
    }
  }

  #serialize(operation: () => Promise<void>): Promise<void> {
    const next = this.#operation.then(operation, operation);
    this.#operation = next.catch(() => undefined);
    return next;
  }

  async #read(): Promise<PersistedState | null> {
    let contents: string;
    try { contents = await readFile(this.#statePath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("DISCORD_STATE_READ_FAILED", { cause: error });
    }
    try {
      const parsed = JSON.parse(contents) as unknown;
      validatePersistedState(parsed);
      return parsed;
    } catch (error) {
      throw new Error("DISCORD_STATE_CORRUPT", { cause: error });
    }
  }

  async #persist(): Promise<void> {
    if (this.#state === null) return;
    await persistState(this.#statePath, JSON.stringify({ ...this.#state, sentKeys: [] }));
  }

  #now(): string { return this.#clock().toISOString(); }
}

async function persistState(statePath: string, contents: string): Promise<void> {
  const previous = persistenceOperations.get(statePath) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    await mkdir(dirname(statePath), { recursive: true });
    const temporary = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600 });
      await renameWithWindowsRetry(temporary, statePath);
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  });
  persistenceOperations.set(statePath, operation);
  try {
    await operation;
  } finally {
    if (persistenceOperations.get(statePath) === operation) persistenceOperations.delete(statePath);
  }
}

async function renameWithWindowsRetry(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "EPERM" && code !== "EBUSY") || attempt >= 9) throw error;
      await delay(10 * (attempt + 1));
    }
  }
}

function isImportantPending(item: PendingEvent): boolean {
  if (item.booked || /ERROR|FAIL|ANOMALY|CRASH|ACTION_REQUIRED|CONFIRMED/i.test(item.type ?? item.key)) return true;
  const embeds = item.payload.embeds;
  return Array.isArray(embeds) && embeds.some(embed => record(embed) && Array.isArray(embed.fields) &&
    embed.fields.some(field => record(field) && field.name === "是否需要操作" && field.value === "需要操作"));
}

function applicantPayload(item: ApplicantStatus): Record<string, unknown> {
  return { content: "✅ 网站已确认预约", embeds: [{ title: item.fullName, description: item.latestResult }], allowed_mentions: { parse: [] } };
}

function safeEventPayload(type: string, applicant: ApplicantStatus | undefined, message: string, action: string, eventKey?: string): Record<string, unknown> {
  return { content: type === "CONFIRMED" ? "✅ 网站已明确确认预约" : "⚠️ 预约程序重要状态", embeds: [{ title: applicant === undefined ? "程序状态" : `${applicant.fullName} · ${applicant.documentNumber}`, description: message.slice(0, 1_500), fields: [{ name: "是否需要操作", value: action, inline: false }], footer: { text: `event:${(eventKey ?? type).slice(0, 128)}` } }], allowed_mentions: { parse: [] } };
}

function validatePersistedState(value: unknown): asserts value is PersistedState {
  if (!record(value) || value.version !== 1 || typeof value.active !== "boolean") throw new Error();
  validDate(value.batchStartedAt);
  if (value.batchMessageId !== undefined) validMessageId(value.batchMessageId);
  if (!record(value.applicants) || Array.isArray(value.applicants)) throw new Error();
  for (const [id, candidate] of Object.entries(value.applicants)) {
    if (!safeText(id, 256) || !record(candidate)) throw new Error();
    for (const field of ["id", "fullName", "documentNumber", "latestResult"] as const) {
      if (!safeText(candidate[field], 2_048)) throw new Error();
    }
    if (candidate.id !== id) throw new Error();
    if (candidate.messageId !== undefined) validMessageId(candidate.messageId);
    if (candidate.pdfAttached !== undefined && typeof candidate.pdfAttached !== "boolean") throw new Error();
    if (candidate.pendingPdf !== undefined) validatePendingPdf(candidate.pendingPdf);
    if (candidate.appointments !== undefined) validateAppointmentNotifications(candidate.appointments, id);
    if (candidate.dedupeKeys !== undefined && (
      !Array.isArray(candidate.dedupeKeys) ||
      candidate.dedupeKeys.length > MAX_ACTIVE_BATCH_SENT_KEYS ||
      candidate.dedupeKeys.some((key) => !safeText(key, 512))
    )) throw new Error();
  }
  if (!Array.isArray(value.pending) || value.pending.length > MAX_PENDING_EVENTS) throw new Error();
  for (const item of value.pending) {
    if (!record(item) || !safeText(item.key, 512) || (item.applicantId !== null && !safeText(item.applicantId, 256)) || typeof item.booked !== "boolean" || !record(item.payload)) throw new Error();
  }
  if (!Array.isArray(value.sentKeys) || value.sentKeys.length > MAX_ACTIVE_BATCH_SENT_KEYS || value.sentKeys.some((item) => !safeText(item, 512))) throw new Error();
}

function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function safeText(value: unknown, maximum: number): value is string { return typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value); }
function nonNegative(value: unknown): boolean { return Number.isSafeInteger(value) && (value as number) >= 0; }
function validMessageId(value: unknown): void { if (typeof value !== "string" || !/^\d{1,32}$/.test(value)) throw new Error(); }
function validDate(value: unknown): void { if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || value.length > 64) throw new Error(); }
