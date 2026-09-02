import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const persistenceOperations = new Map<string, Promise<void>>();
const MAX_PENDING_EVENTS = 10_000;
const RESERVED_PENDING_OVERFLOW_SLOT = 1;
const MAX_ACTIVE_BATCH_SENT_KEYS = 100_000;

export interface DiscordStatusTransport {
  createJson(url: string, payload: Record<string, unknown>): Promise<{ id: string }>;
  editJson(url: string, messageId: string, payload: Record<string, unknown>): Promise<void>;
  postJson(url: string, payload: Record<string, unknown>): Promise<void>;
  editPdf?(url: string, messageId: string, payload: Record<string, unknown>, attachment: { fileName: string; data: Uint8Array }): Promise<void>;
}

export type RemoteAttemptOutcome =
  | "CONFIRMED" | "NO_SLOTS" | "PROXY_NO_RESPONSE" | "PAGE_REJECTED"
  | "SHADOW_BAN"
  | "RATE_LIMITED" | "TARGET_TIMEOUT" | "ACTION_REQUIRED" | "OTHER_FAILURE"
  | "PROFILE_IN_USE" | "EXISTING_APPOINTMENT" | "STOPPED_AT_CHECKPOINT";

interface ApplicantIdentity {
  readonly id: string;
  readonly fullName: string;
  readonly documentNumber: string;
}

type ConfirmationDeliveryStatus = "PENDING" | "SENT" | "FAILED";
type PdfDeliveryStatus = "PENDING" | "SAVED" | "FAILED";

interface PendingPdfReference {
  relativePath: string;
  fileName: string;
  sha256: string;
  byteLength: number;
}

/**
 * Delivery state for one authoritative appointment locator. Keeping this
 * separate from the applicant's live status card prevents a later continuous
 * booking from replacing an earlier appointment's message or PDF retry.
 */
interface AppointmentNotificationStatus {
  locator: string;
  confirmationKey: string;
  pdfKey: string;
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

interface ApplicantStatus extends ApplicantIdentity {
  messageId?: string;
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
  latestResult: string;
  needsAction: boolean;
  confirmed: boolean;
  anomalyStreak: number;
  anomalyAlerted: boolean;
  deliveryOverflow?: number;
  pdfAttached?: boolean;
  pendingPdf?: PendingPdfReference;
  /** Locator-keyed confirmation/PDF delivery state for continuous booking. */
  appointments?: Record<string, AppointmentNotificationStatus>;
  /** Applicant-card event keys are kept apart from the batch outbox keys. */
  dedupeKeys?: string[];
}

interface PendingEvent {
  key: string;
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

const STEP_LABELS: Record<string, { label: string; rank: number }> = {
  STARTING: { label: "准备浏览器", rank: 0 },
  PROVINCE: { label: "选择省份", rank: 1 },
  OFFICE: { label: "选择办公室和手续", rank: 2 },
  ACCESS_BRANCH: { label: "选择访问方式", rank: 3 },
  IDENTITY: { label: "填写身份资料", rank: 4 },
  OPTIONS: { label: "检查可预约时段", rank: 5 },
  SLOT: { label: "选择日期和时间", rank: 6 },
  OCR: { label: "自动识别验证码", rank: 7 },
  SMS: { label: "自动等待短信 API", rank: 8 },
  REVIEW: { label: "核对预约资料", rank: 9 },
  SUBMIT: { label: "提交预约", rank: 10 },
  CONFIRMED: { label: "网站已确认", rank: 11 },
};

export class DiscordRemoteStatus {
  readonly #webhookUrl: string;
  readonly #statePath: string;
  readonly #pdfRoot: string;
  readonly #transport: DiscordStatusTransport;
  readonly #clock: () => Date;
  readonly #identityRotationCounts = new Map<string, number>();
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
      const resume = prior?.active === true;
      const statuses: Record<string, ApplicantStatus> = {};
      for (const identity of applicants) {
        const previous = prior?.applicants[identity.id];
        statuses[identity.id] = resume && previous !== undefined ? {
          ...previous,
          ...identity,
          ...(previous.appointments === undefined
            ? {}
            : { appointments: structuredClone(previous.appointments) }),
        } : {
          ...identity,
          ...(previous?.messageId === undefined ? {} : { messageId: previous.messageId }),
          ...(previous?.pdfAttached === undefined ? {} : { pdfAttached: previous.pdfAttached }),
          ...(previous?.pendingPdf === undefined
            ? {}
            : { pendingPdf: structuredClone(previous.pendingPdf) }),
          ...(previous?.appointments === undefined
            ? {}
            : { appointments: structuredClone(previous.appointments) }),
          status: "正常运行",
          currentStep: "准备浏览器",
          furthestStep: "准备浏览器",
          startedAt: now,
          lastHeartbeat: now,
          lastProgressAt: now,
          nextAttemptAt: null,
          attempts: 0,
          noSlots: 0,
          temporaryFailures: 0,
          pageFailures: 0,
          rejections: 0,
          recent: [],
          latestResult: "尚未开始",
          needsAction: false,
          confirmed: false,
          anomalyStreak: 0,
          anomalyAlerted: false,
        };
      }
      this.#state = {
        version: 1,
        active: true,
        batchStartedAt: resume ? prior!.batchStartedAt : now,
        ...(prior?.batchMessageId === undefined ? {} : { batchMessageId: prior.batchMessageId }),
        applicants: statuses,
        pending: prior?.pending ?? [],
        sentKeys: resume ? prior?.sentKeys ?? [] : [],
      };
      await this.#persist();
    });
  }

  finishBatch(message: string): Promise<void> {
    return this.#serialize(async () => {
      if (this.#state === null) return;
      const key = `batch-end:${this.#state.batchStartedAt}`;
      if (!this.#state.sentKeys.includes(key) && !this.#state.pending.some((item) => item.key === key)) {
        this.#state.pending.push({
          key,
          applicantId: null,
          booked: false,
          payload: safeEventPayload("BATCH_COMPLETE", undefined, message, "无需操作"),
        });
      }
      this.#state.active = false;
      await this.#persist();
      void this.#backgroundFlush();
    });
  }

  enqueueMajorEvent(
    applicantId: string | null,
    type: string,
    message: string,
    options: { needsAction?: boolean; booked?: boolean; dedupeKey?: string } = {},
  ): Promise<void> {
    return this.#serialize(async () => {
      await this.#enqueue(applicantId, type, message, options);
      await this.#persist();
      void this.#backgroundFlush();
    });
  }

  attemptStarted(applicantId: string): Promise<void> {
    return this.#update(applicantId, (item) => {
      item.status = "正常运行";
      item.currentStep = "准备浏览器";
      item.attempts += 1;
      item.lastHeartbeat = this.#now();
      item.needsAction = false;
    });
  }

  attemptFinished(
    applicantId: string,
    outcome: RemoteAttemptOutcome,
    retryAfterMs?: number,
    shadowBanEvidence?: { readonly operationCode: string; readonly occurredAt: string },
    shadowBanRotationFailed = false,
  ): Promise<void> {
    let alert = false;
    let recovered = false;
    return this.#update(applicantId, (item) => {
      item.latestResult = outcomeLabel(outcome);
      item.recent = [...item.recent, outcome].slice(-20);
      item.lastHeartbeat = this.#now();
      item.nextAttemptAt = retryAfterMs === undefined
        ? null
        : new Date(this.#clock().getTime() + retryAfterMs).toISOString();
      if (outcome === "NO_SLOTS") item.noSlots += 1;
      else if (outcome === "SHADOW_BAN") {
        item.pageFailures += 1;
        if (shadowBanRotationFailed) {
          item.status = "需要人工处理";
          item.currentStep = "身份轮换失败，已停止重试";
          item.needsAction = true;
          item.nextAttemptAt = null;
          if (shadowBanEvidence !== undefined) {
            item.latestResult = boundedLatestResult(`Shadow Ban｜Cod. Oper. ${shadowBanEvidence.operationCode}｜身份轮换失败`);
          }
        } else {
          this.#identityRotationCounts.set(
            applicantId,
            (this.#identityRotationCounts.get(applicantId) ?? 0) + 1,
          );
          item.status = "自动恢复中";
          item.currentStep = "身份已自动轮换，等待下一次尝试";
          item.needsAction = false;
          if (shadowBanEvidence !== undefined) {
            item.latestResult = boundedLatestResult(`Shadow Ban｜Cod. Oper. ${shadowBanEvidence.operationCode}｜${shadowBanEvidence.occurredAt}`);
          }
        }
      }
      else if (["PROXY_NO_RESPONSE", "RATE_LIMITED", "TARGET_TIMEOUT", "PROFILE_IN_USE"].includes(outcome)) {
        item.temporaryFailures += 1;
        item.status = "自动恢复中";
      } else if (outcome === "PAGE_REJECTED") {
        item.rejections += 1;
        item.status = "自动恢复中";
      } else if (["ACTION_REQUIRED", "OTHER_FAILURE"].includes(outcome)) {
        item.pageFailures += 1;
        item.status = outcome === "ACTION_REQUIRED" ? "需要处理" : "自动恢复中";
        item.needsAction = outcome === "ACTION_REQUIRED";
      } else if (outcome === "CONFIRMED" || outcome === "EXISTING_APPOINTMENT") {
        item.confirmed = true;
        item.status = "已确认";
        item.currentStep = "网站已确认";
        item.furthestStep = "网站已确认";
      } else item.status = "正常运行";
      const anomaly = ["PROXY_NO_RESPONSE", "RATE_LIMITED", "TARGET_TIMEOUT", "PAGE_REJECTED", "ACTION_REQUIRED", "OTHER_FAILURE"].includes(outcome);
      if (outcome === "SHADOW_BAN" && shadowBanRotationFailed) {
        item.anomalyStreak = 0;
        item.anomalyAlerted = false;
      } else if (anomaly) {
        item.anomalyStreak = (item.anomalyStreak ?? 0) + 1;
        if (item.anomalyStreak >= 3 && !item.anomalyAlerted) {
          item.anomalyAlerted = true;
          alert = true;
        }
      } else {
        recovered = item.anomalyAlerted === true;
        item.anomalyStreak = 0;
        item.anomalyAlerted = false;
      }
    }, (item) => {
      this.#queueAttemptOutcome(item, outcome, shadowBanEvidence, shadowBanRotationFailed);
      return Promise.resolve();
    }).then(async () => {
      await this.#flushPending();
      if (alert) {
        await this.majorEvent(applicantId, "CONSECUTIVE_ANOMALY", "连续异常达到3次，程序仍会自动恢复并继续尝试。", {
          needsAction: false,
          dedupeKey: `anomaly:${applicantId}:${this.#now()}`,
        });
      } else if (recovered) {
        await this.majorEvent(applicantId, "AUTOMATIC_RECOVERY", "程序已自动恢复并继续正常尝试。", {
          needsAction: false,
          dedupeKey: `recovered:${applicantId}:${this.#now()}`,
        });
      }
    });
  }

  observeStep(applicantId: string, step: string, _unsafeDetail?: string): Promise<void> {
    return this.#update(applicantId, (item) => {
      const observed = STEP_LABELS[step] ?? { label: "预约页面处理中", rank: 0 };
      item.currentStep = observed.label;
      const oldRank = Object.values(STEP_LABELS).find(({ label }) => label === item.furthestStep)?.rank ?? 0;
      if (observed.rank > oldRank) {
        item.furthestStep = observed.label;
        item.lastProgressAt = this.#now();
      }
      item.lastHeartbeat = this.#now();
    });
  }

  heartbeat(): Promise<void> {
    return this.#serialize(async () => {
      if (this.#state === null) return;
      const now = this.#now();
      for (const item of Object.values(this.#state.applicants)) item.lastHeartbeat = now;
      await this.#persist();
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
      if (locator !== undefined) {
        const appointment = ensureAppointmentNotification(item, locator, message);
        appointment.confirmationStatus = "PENDING";
        appointment.confirmationFailureReason = null;
      }
      item.confirmed = true;
      item.needsAction = false;
      item.status = "网站已确认";
      item.currentStep = "网站已确认";
      item.furthestStep = "网站已确认";
      item.latestResult = boundedLatestResult(message);
      item.lastProgressAt = this.#now();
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
        const appointment = ensureAppointmentNotification(item, locator, "网站已确认预约");
        const existing = appointment.pendingPdf ?? appointment.pdfEvidence;
        if (existing !== undefined) {
          if (!samePdfReference(existing, trusted)) {
            throw new Error("DISCORD_APPOINTMENT_PDF_CONFLICT");
          }
          if (appointment.pdfStatus === "SAVED") return;
        }
        appointment.pendingPdf = trusted;
        delete appointment.pdfEvidence;
        appointment.pdfStatus = "PENDING";
        appointment.pdfFailureReason = null;
        appointment.pdfAttached = false;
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
      await this.#enqueue(applicantId, type, message, options);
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
  ): Promise<void> {
    if (this.#state === null) throw new Error("DISCORD_STATUS_NOT_INITIALIZED");
    const key = options.dedupeKey ?? `${type}:${applicantId ?? "batch"}:${this.#now()}`;
    if (this.#state.sentKeys.includes(key) || this.#state.pending.some((item) => item.key === key)) return;
    const applicant = applicantId === null ? undefined : this.#state.applicants[applicantId];
    if (applicant !== undefined) {
      applicant.dedupeKeys ??= [];
      if (applicant.dedupeKeys.includes(key)) return;
      if (applicant.dedupeKeys.length >= MAX_ACTIVE_BATCH_SENT_KEYS) {
        this.#markDedupeCapacity(applicant);
        return;
      }
      applicant.latestResult = message.slice(0, 1_024);
      applicant.lastHeartbeat = this.#now();
      if (options.needsAction === true) {
        applicant.needsAction = true;
        applicant.status = "需要处理";
      }
      applicant.dedupeKeys = [...applicant.dedupeKeys, key];
      return;
    }
    const action = options.needsAction === true ? "需要操作" : "无需操作";
    this.#state.pending.push({
      key,
      applicantId,
      booked: options.booked === true,
      payload: safeEventPayload(type, applicant, message, action, key),
    });
  }

  #queueAttemptOutcome(
    applicant: ApplicantStatus,
    outcome: RemoteAttemptOutcome,
    shadowBanEvidence: { readonly operationCode: string; readonly occurredAt: string } | undefined,
    shadowBanRotationFailed: boolean,
  ): void {
    if (this.#state === null) return;
    const evidenceKey = outcome === "SHADOW_BAN" && shadowBanEvidence !== undefined
      ? `:${safeEventKeyPart(shadowBanEvidence.operationCode)}`
      : "";
    const key = `attempt:${outcome}:${applicant.id}${evidenceKey}`;
    if (this.#state.sentKeys.includes(key) || this.#state.pending.some((item) => item.key === key)) return;
    if (this.#state.sentKeys.length >= MAX_ACTIVE_BATCH_SENT_KEYS) {
      this.#markDedupeCapacity(applicant);
      return;
    }
    const details = attemptOutcomeMessage(outcome, shadowBanEvidence, shadowBanRotationFailed);
    const needsAction = outcome === "ACTION_REQUIRED" || shadowBanRotationFailed;
    if (this.#state.pending.length >= MAX_PENDING_EVENTS - RESERVED_PENDING_OVERFLOW_SLOT) {
      const overflowKey = `attempt-overflow:${this.#state.batchStartedAt}:${applicant.id}`;
      const existing = this.#state.pending.find((item) => item.key === overflowKey);
      const count = (applicant.deliveryOverflow ?? 0) + 1;
      applicant.deliveryOverflow = count;
      applicant.latestResult = boundedLatestResult(`${applicant.latestResult}｜Discord 通知队列已满，${count} 条结果已合并`);
      const overflowPayload = safeEventPayload(
        "ATTEMPT_DELIVERY_OVERFLOW",
        applicant,
        `${count} 项尝试结果已合并到状态卡；请检查状态卡中的最近结果和累计分布。`,
        "需要操作",
        overflowKey,
      );
      if (existing !== undefined) existing.payload = overflowPayload;
      else if (this.#state.pending.length < MAX_PENDING_EVENTS) {
        this.#state.pending.push({
          key: overflowKey,
          applicantId: applicant.id,
          booked: false,
          payload: overflowPayload,
        });
      }
      return;
    }
    this.#state.pending.push({
      key,
      applicantId: applicant.id,
      booked: false,
      payload: safeEventPayload("ATTEMPT_FINISHED", applicant, details, needsAction ? "需要操作" : "无需操作", key),
    });
  }

  async #backgroundFlush(): Promise<void> {
    await this.#serialize(async () => {
      await this.#flushCards();
      await this.#flushPending();
    }).catch(() => undefined);
  }

  async #update(
    applicantId: string,
    change: (item: ApplicantStatus) => void,
    beforeTransport?: (item: ApplicantStatus) => Promise<void>,
  ): Promise<void> {
    return this.#serialize(async () => {
      const item = this.#state?.applicants[applicantId];
      if (item === undefined) return;
      change(item);
      await beforeTransport?.(item);
      await this.#persist();
      await this.#upsertApplicant(item);
      await this.#upsertBatch();
    });
  }

  async #flushCards(): Promise<void> {
    if (this.#state === null) return;
    await this.#upsertBatch();
    for (const item of Object.values(this.#state.applicants)) await this.#upsertApplicant(item);
    await this.#persist();
  }

  async #upsertApplicant(item: ApplicantStatus): Promise<void> {
    const payload = applicantPayload(
      item,
      this.#clock(),
      this.#identityRotationCounts.get(item.id) ?? 0,
    );
    if (item.messageId === undefined) {
      try { item.messageId = (await this.#transport.createJson(this.#webhookUrl, payload)).id; } catch { return; }
    } else {
      try {
        await this.#transport.editJson(this.#webhookUrl, item.messageId, payload);
      } catch (error) {
        if (httpStatus(error) !== 404) return;
        try { item.messageId = (await this.#transport.createJson(this.#webhookUrl, payload)).id; } catch { /* retry later */ }
      }
    }
    await this.#flushApplicantPdf(item);
    await this.#flushAppointmentNotifications(item);
  }

  async #upsertBatch(): Promise<void> {
    if (this.#state === null) return;
    const payload = batchPayload(this.#state, this.#clock());
    if (this.#state.batchMessageId === undefined) {
      try { this.#state.batchMessageId = (await this.#transport.createJson(this.#webhookUrl, payload)).id; } catch { return; }
      return;
    }
    try {
      await this.#transport.editJson(this.#webhookUrl, this.#state.batchMessageId, payload);
    } catch (error) {
      if (httpStatus(error) !== 404) return;
      try { this.#state.batchMessageId = (await this.#transport.createJson(this.#webhookUrl, payload)).id; } catch { /* retry later */ }
    }
  }

  async #flushApplicantPdf(item: ApplicantStatus): Promise<void> {
    if (item.pendingPdf === undefined || item.messageId === undefined || this.#transport.editPdf === undefined) return;
    let bytes: Buffer;
    try {
      const root = await realpath(this.#pdfRoot);
      const candidate = resolve(root, item.pendingPdf.relativePath);
      const actual = await realpath(candidate);
      if (!isContained(root, actual)) throw new Error("DISCORD_PDF_OUTSIDE_ROOT");
      bytes = await readFile(actual);
      if (
        bytes.length !== item.pendingPdf.byteLength ||
        `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== item.pendingPdf.sha256
      ) throw new Error("DISCORD_PDF_INVALID");
      await this.#transport.editPdf(
        this.#webhookUrl,
        item.messageId,
        {
          ...applicantPayload(
            item,
            this.#clock(),
            this.#identityRotationCounts.get(item.id) ?? 0,
          ),
          attachments: [{ id: 0, filename: item.pendingPdf.fileName, description: "预约回执 PDF" }],
        },
        { fileName: item.pendingPdf.fileName, data: bytes },
      );
    } catch {
      item.latestResult = "网站已确认，但 PDF 回执附加失败，需要人工检查";
      return;
    }
    delete item.pendingPdf;
    item.pdfAttached = true;
    item.latestResult = "网站已确认，PDF 回执已附加";
    await this.#persist();
  }

  async #flushAppointmentNotifications(item: ApplicantStatus): Promise<void> {
    if (item.appointments === undefined) return;
    for (const appointment of Object.values(item.appointments)) {
      if (appointment.messageId === undefined) {
        try {
          appointment.messageId = (await this.#transport.createJson(
            this.#webhookUrl,
            appointmentPayload(
              item,
              appointment,
              this.#clock(),
              this.#identityRotationCounts.get(item.id) ?? 0,
            ),
          )).id;
          appointment.confirmationStatus = "SENT";
          appointment.confirmationFailureReason = null;
          await this.#persist();
        } catch (error) {
          appointment.confirmationStatus = "FAILED";
          appointment.confirmationFailureReason = deliveryFailureReason(error, "DISCORD_CONFIRMATION_FAILED");
          await this.#persist();
          continue;
        }
      } else if (appointment.confirmationStatus !== "SENT") {
        try {
          await this.#transport.editJson(
            this.#webhookUrl,
            appointment.messageId,
            appointmentPayload(
              item,
              appointment,
              this.#clock(),
              this.#identityRotationCounts.get(item.id) ?? 0,
            ),
          );
          appointment.confirmationStatus = "SENT";
          appointment.confirmationFailureReason = null;
          await this.#persist();
        } catch (error) {
          if (httpStatus(error) === 404) {
            delete appointment.messageId;
          }
          appointment.confirmationStatus = "FAILED";
          appointment.confirmationFailureReason = deliveryFailureReason(error, "DISCORD_CONFIRMATION_FAILED");
          await this.#persist();
          continue;
        }
      }
      await this.#flushAppointmentPdf(item, appointment);
    }
  }

  async #flushAppointmentPdf(
    item: ApplicantStatus,
    appointment: AppointmentNotificationStatus,
  ): Promise<void> {
    if (
      appointment.pendingPdf === undefined ||
      appointment.messageId === undefined ||
      this.#transport.editPdf === undefined
    ) return;
    const pending = appointment.pendingPdf;
    let bytes: Buffer;
    try {
      const root = await realpath(this.#pdfRoot);
      const candidate = resolve(root, pending.relativePath);
      const actual = await realpath(candidate);
      if (!isContained(root, actual)) throw new Error("DISCORD_PDF_OUTSIDE_ROOT");
      bytes = await readFile(actual);
      if (
        bytes.length !== pending.byteLength ||
        `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== pending.sha256
      ) throw new Error("DISCORD_PDF_INVALID");
      await this.#transport.editPdf(
        this.#webhookUrl,
        appointment.messageId,
        {
          ...appointmentPayload(
            item,
            appointment,
            this.#clock(),
            this.#identityRotationCounts.get(item.id) ?? 0,
          ),
          attachments: [{ id: 0, filename: pending.fileName, description: "预约回执 PDF" }],
        },
        { fileName: pending.fileName, data: bytes },
      );
    } catch (error) {
      appointment.pdfStatus = "FAILED";
      appointment.pdfFailureReason = deliveryFailureReason(error, "DISCORD_PDF_FAILED");
      item.latestResult = "网站已确认，但 PDF 回执附加失败，需要人工检查";
      await this.#persist();
      return;
    }
    delete appointment.pendingPdf;
    appointment.pdfEvidence = pending;
    appointment.pdfStatus = "SAVED";
    appointment.pdfFailureReason = null;
    appointment.pdfAttached = true;
    item.latestResult = "网站已确认，PDF 回执已附加";
    await this.#persist();
  }

  async #flushPending(): Promise<void> {
    if (this.#state === null) return;
    for (const item of [...this.#state.pending]) {
      if (this.#state.sentKeys.length >= MAX_ACTIVE_BATCH_SENT_KEYS) {
        const applicant = item.applicantId === null
          ? undefined
          : this.#state.applicants[item.applicantId];
        if (applicant !== undefined) this.#markDedupeCapacity(applicant);
        await this.#persist();
        return;
      }
      try {
        await this.#transport.postJson(this.#webhookUrl, item.payload);
      } catch { return; }
      this.#state.pending = this.#state.pending.filter(({ key }) => key !== item.key);
      this.#state.sentKeys = [...this.#state.sentKeys, item.key];
      await this.#persist();
    }
  }

  #markDedupeCapacity(applicant: ApplicantStatus): void {
    applicant.needsAction = true;
    applicant.status = "需要人工处理";
    applicant.latestResult = "Discord 去重记录已达到本批次上限，需要人工检查通知状态";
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
    await persistState(this.#statePath, JSON.stringify(this.#state));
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

function applicantPayload(
  item: ApplicantStatus,
  now: Date,
  identityRotationCount: number,
): Record<string, unknown> {
  const recentCounts = counts(item.recent);
  return { embeds: [{ title: `${item.fullName} · ${item.documentNumber}`, color: item.needsAction ? 0xe74c3c : item.confirmed ? 0x2ecc71 : 0x3498db, fields: [
    field("状态", item.status, true), field("是否需要操作", item.needsAction ? "是" : "否", true),
    field("当前步骤", item.currentStep, true), field("最远步骤", item.furthestStep, true),
    field("开始时间 / 运行时长", `${time(item.startedAt)} / ${duration(new Date(item.startedAt), now)}`, false),
    field("最后心跳", time(item.lastHeartbeat), true), field("下次尝试", item.nextAttemptAt === null ? "等待调度" : time(item.nextAttemptAt), true),
    field("总尝试", String(item.attempts), true),
    ...(identityRotationCount === 0 ? [] : [field("身份轮换次数", String(identityRotationCount), true)]),
    ...(item.deliveryOverflow === undefined ? [] : [field("Discord 通知合并", `${item.deliveryOverflow} 项`, true)]),
    field("累计分布", `无号 ${item.noSlots}｜临时失败 ${item.temporaryFailures}｜页面异常 ${item.pageFailures}｜明确拒绝 ${item.rejections}`, false),
    field("最近20次", recentCounts, false), field("最近结果", item.latestResult, true),
    field("最近推进", time(item.lastProgressAt), true),
  ] }], allowed_mentions: { parse: [] } };
}

function appointmentPayload(
  item: ApplicantStatus,
  appointment: AppointmentNotificationStatus,
  now: Date,
  identityRotationCount: number,
): Record<string, unknown> {
  const payload = applicantPayload(item, now, identityRotationCount);
  const embeds = payload.embeds;
  if (!Array.isArray(embeds) || embeds.length === 0 || !record(embeds[0])) return payload;
  const first = embeds[0];
  const fields = Array.isArray(first.fields) ? first.fields : [];
  return {
    ...payload,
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

function batchPayload(state: PersistedState, now: Date): Record<string, unknown> {
  const all = Object.values(state.applicants);
  return { embeds: [{ title: "预约程序总状态", color: 0x5865f2, fields: [
    field("启动时间 / 运行时长", `${time(state.batchStartedAt)} / ${duration(new Date(state.batchStartedAt), now)}`, false),
    field("最后心跳", time(now.toISOString()), true), field("申请人数", String(all.length), true),
    field("状态", `正常 ${all.filter((x) => x.status === "正常运行").length}｜自动恢复 ${all.filter((x) => x.status === "自动恢复中").length}｜需要处理 ${all.filter((x) => x.needsAction).length}｜已确认 ${all.filter((x) => x.confirmed).length}`, false),
    field("总尝试和分类", `总计 ${all.reduce((n, x) => n + x.attempts, 0)}｜无号 ${all.reduce((n, x) => n + x.noSlots, 0)}｜临时失败 ${all.reduce((n, x) => n + x.temporaryFailures, 0)}｜页面异常 ${all.reduce((n, x) => n + x.pageFailures, 0)}｜明确拒绝 ${all.reduce((n, x) => n + x.rejections, 0)}`, false),
  ] }], allowed_mentions: { parse: [] } };
}

function safeEventPayload(type: string, applicant: ApplicantStatus | undefined, message: string, action: string, eventKey?: string): Record<string, unknown> {
  return { content: type === "CONFIRMED" ? "✅ 网站已明确确认预约" : "⚠️ 预约程序重要状态", embeds: [{ title: applicant === undefined ? "程序状态" : `${applicant.fullName} · ${applicant.documentNumber}`, description: message.slice(0, 1_500), fields: [field("是否需要操作", action, false)], footer: { text: `event:${(eventKey ?? type).slice(0, 128)}` } }], allowed_mentions: { parse: [] } };
}

function attemptOutcomeMessage(
  outcome: RemoteAttemptOutcome,
  shadowBanEvidence: { readonly operationCode: string; readonly occurredAt: string } | undefined,
  shadowBanRotationFailed: boolean,
): string {
  if (outcome === "NO_SLOTS") return "本次尝试未发现可预约时段，程序会按调度继续检查。";
  if (outcome === "SHADOW_BAN") {
    const evidence = shadowBanEvidence === undefined
      ? "检测到 Shadow Ban。"
      : `检测到 Shadow Ban｜Cod. Oper. ${shadowBanEvidence.operationCode}｜${shadowBanEvidence.occurredAt}。`;
    return shadowBanRotationFailed
      ? `${evidence} 身份轮换失败，需要人工处理。`
      : `${evidence} 身份已自动轮换，程序将继续尝试。`;
  }
  return ({
    PROXY_NO_RESPONSE: "代理连接失败，关键网页资源未加载，程序将切换路线后重试。",
    PAGE_REJECTED: "网站明确拒绝了本次请求，程序将按调度继续尝试。",
    RATE_LIMITED: "网站触发限流，程序将等待后继续尝试。",
    TARGET_TIMEOUT: "目标页面响应超时，程序将按调度继续尝试。",
    ACTION_REQUIRED: "本次运行需要人工处理，请检查状态卡。",
    OTHER_FAILURE: "本次运行发生页面异常，程序将按调度继续尝试。",
    PROFILE_IN_USE: "浏览器档案正在使用中，程序将等待后继续尝试。",
    STOPPED_AT_CHECKPOINT: "已按设置停止在检查点。",
    CONFIRMED: "网站已确认预约。",
    EXISTING_APPOINTMENT: "网站显示已有预约，请勿重复提交。",
  } as Partial<Record<RemoteAttemptOutcome, string>>)[outcome] ?? "本次运行状态已更新。";
}

function safeEventKeyPart(value: string): string {
  if (/^[A-Za-z0-9_.-]{1,128}$/.test(value)) return value;
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function requireLocator(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("DISCORD_APPOINTMENT_LOCATOR_REQUIRED");
  }
  const locator = value.trim();
  if (locator.length > 512 || /[\u0000-\u001f\u007f]/.test(locator)) {
    throw new Error("DISCORD_APPOINTMENT_LOCATOR_INVALID");
  }
  return locator;
}

function requireOptionalLocator(value: unknown): string | undefined {
  return value === undefined ? undefined : requireLocator(value);
}

function ensureAppointmentNotification(
  item: ApplicantStatus,
  locator: string,
  message: string,
): AppointmentNotificationStatus {
  const normalizedLocator = requireLocator(locator);
  const normalizedMessage = boundedLatestResult(message.trim() || "网站已确认预约");
  item.appointments ??= {};
  const current = item.appointments[normalizedLocator];
  if (current !== undefined) {
    if (current.confirmationMessage !== normalizedMessage) {
      current.confirmationMessage = normalizedMessage;
      current.confirmationStatus = "PENDING";
      current.confirmationFailureReason = null;
    }
    return current;
  }
  const appointment: AppointmentNotificationStatus = {
    locator: normalizedLocator,
    confirmationKey: `confirmed:${item.id}:${safeEventKeyPart(normalizedLocator)}`,
    pdfKey: `pdf:${item.id}:${safeEventKeyPart(normalizedLocator)}`,
    confirmationMessage: normalizedMessage,
    confirmationStatus: "PENDING",
    confirmationFailureReason: null,
    pdfStatus: "PENDING",
    pdfFailureReason: null,
    pdfAttached: false,
  };
  item.appointments[normalizedLocator] = appointment;
  return appointment;
}

function samePdfReference(
  left: PendingPdfReference,
  right: PendingPdfReference,
): boolean {
  return left.relativePath === right.relativePath &&
    left.fileName === right.fileName &&
    left.sha256 === right.sha256 &&
    left.byteLength === right.byteLength;
}

function deliveryFailureReason(error: unknown, fallback: string): string {
  void error;
  return fallback;
}

function boundedLatestResult(value: string): string {
  return value.length <= 2_048 ? value : value.slice(0, 2_047) + "…";
}

function field(name: string, value: string, inline: boolean): Record<string, unknown> { return { name, value: value || "—", inline }; }
function time(value: string): string { const ms = Date.parse(value); return Number.isFinite(ms) ? `<t:${Math.floor(ms / 1000)}:F>` : "—"; }
function duration(start: Date, end: Date): string { const minutes = Math.max(0, Math.floor((end.getTime() - start.getTime()) / 60_000)); return `${Math.floor(minutes / 60)}小时${minutes % 60}分`; }
function counts(values: readonly string[]): string { if (values.length === 0) return "暂无"; const map = new Map<string, number>(); for (const value of values) map.set(outcomeLabel(value), (map.get(outcomeLabel(value)) ?? 0) + 1); return [...map].map(([key, value]) => `${key} ${value}`).join("｜"); }
function outcomeLabel(value: string): string { return ({ NO_SLOTS: "无号", SHADOW_BAN: "Shadow Ban", PROXY_NO_RESPONSE: "代理临时失败", PAGE_REJECTED: "明确拒绝", RATE_LIMITED: "限流", TARGET_TIMEOUT: "页面超时", ACTION_REQUIRED: "需要处理", OTHER_FAILURE: "页面异常", CONFIRMED: "已确认", EXISTING_APPOINTMENT: "已有预约", STOPPED_AT_CHECKPOINT: "按设置停止", PROFILE_IN_USE: "档案使用中" } as Record<string, string>)[value] ?? "运行中"; }
function httpStatus(error: unknown): number | undefined { return typeof error === "object" && error !== null && "status" in error && typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : undefined; }

async function trustedPdfReference(
  pdfRoot: string,
  attachment: { filePath: string; fileName: string; sha256: string; byteLength: number },
): Promise<{ relativePath: string; fileName: string; sha256: string; byteLength: number }> {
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

function isContained(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return fromRoot !== "" && !isAbsolute(fromRoot) && !fromRoot.startsWith("..");
}

function validatePersistedState(value: unknown): asserts value is PersistedState {
  if (!record(value) || value.version !== 1 || typeof value.active !== "boolean") throw new Error();
  validDate(value.batchStartedAt);
  if (value.batchMessageId !== undefined) validMessageId(value.batchMessageId);
  if (!record(value.applicants) || Array.isArray(value.applicants)) throw new Error();
  for (const [id, candidate] of Object.entries(value.applicants)) {
    if (!safeText(id, 256) || !record(candidate)) throw new Error();
    for (const field of ["id", "fullName", "documentNumber", "status", "currentStep", "furthestStep", "latestResult"] as const) {
      if (!safeText(candidate[field], field === "latestResult" ? 2_048 : 1_024)) throw new Error();
    }
    if (candidate.id !== id) throw new Error();
    for (const field of ["startedAt", "lastHeartbeat", "lastProgressAt"] as const) validDate(candidate[field]);
    if (candidate.nextAttemptAt !== null) validDate(candidate.nextAttemptAt);
    for (const field of ["attempts", "noSlots", "temporaryFailures", "pageFailures", "rejections", "anomalyStreak"] as const) {
      if (!nonNegative(candidate[field])) throw new Error();
    }
    for (const field of ["needsAction", "confirmed", "anomalyAlerted"] as const) if (typeof candidate[field] !== "boolean") throw new Error();
    if (candidate.deliveryOverflow !== undefined && !nonNegative(candidate.deliveryOverflow)) throw new Error();
    if (!Array.isArray(candidate.recent) || candidate.recent.length > 20 || candidate.recent.some((item) => !safeText(item, 128))) throw new Error();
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

function validateAppointmentNotifications(value: unknown, applicantId: string): void {
  if (!record(value) || Array.isArray(value)) throw new Error();
  for (const [key, candidate] of Object.entries(value)) {
    if (!safeText(key, 512) || !record(candidate)) throw new Error();
    if (candidate.locator !== key || !safeText(candidate.locator, 512)) throw new Error();
    if (!safeText(candidate.confirmationKey, 512) ||
      candidate.confirmationKey !== `confirmed:${applicantId}:${safeEventKeyPart(candidate.locator)}`) throw new Error();
    if (!safeText(candidate.pdfKey, 512) ||
      candidate.pdfKey !== `pdf:${applicantId}:${safeEventKeyPart(candidate.locator)}`) throw new Error();
    if (!safeText(candidate.confirmationMessage, 2_048)) throw new Error();
    if (![
      "PENDING", "SENT", "FAILED",
    ].includes(candidate.confirmationStatus as string)) throw new Error();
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

function validatePendingPdf(value: unknown): void {
  if (!record(value) || !safeText(value.relativePath, 1_024) || isAbsolute(value.relativePath as string)) throw new Error();
  const normalized = value.relativePath as string;
  if (normalized === "" || normalized.startsWith("..") || normalized.includes("\0")) throw new Error();
  if (!safeText(value.fileName, 255) || value.fileName !== basename(value.fileName as string) || extname(value.fileName as string).toLowerCase() !== ".pdf") throw new Error();
  if (typeof value.sha256 !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.sha256)) throw new Error();
  if (!Number.isSafeInteger(value.byteLength) || (value.byteLength as number) <= 0) throw new Error();
}

function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function safeText(value: unknown, maximum: number): value is string { return typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value); }
function nonNegative(value: unknown): boolean { return Number.isSafeInteger(value) && (value as number) >= 0; }
function validMessageId(value: unknown): void { if (typeof value !== "string" || !/^\d{1,32}$/.test(value)) throw new Error(); }
function validDate(value: unknown): void { if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || value.length > 64) throw new Error(); }
