import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const persistenceOperations = new Map<string, Promise<void>>();

export interface DiscordStatusTransport {
  createJson(url: string, payload: Record<string, unknown>): Promise<{ id: string }>;
  editJson(url: string, messageId: string, payload: Record<string, unknown>): Promise<void>;
  postJson(url: string, payload: Record<string, unknown>): Promise<void>;
  editPdf?(url: string, messageId: string, payload: Record<string, unknown>, attachment: { fileName: string; data: Uint8Array }): Promise<void>;
}

export type RemoteAttemptOutcome =
  | "CONFIRMED" | "NO_SLOTS" | "PROXY_NO_RESPONSE" | "PAGE_REJECTED"
  | "NIE_SHADOW_BANNED"
  | "RATE_LIMITED" | "TARGET_TIMEOUT" | "ACTION_REQUIRED" | "OTHER_FAILURE"
  | "PROFILE_IN_USE" | "EXISTING_APPOINTMENT" | "STOPPED_AT_CHECKPOINT";

interface ApplicantIdentity {
  readonly id: string;
  readonly fullName: string;
  readonly documentNumber: string;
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
  pdfAttached?: boolean;
  pendingPdf?: { relativePath: string; fileName: string; sha256: string; byteLength: number };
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
  readonly #nieReplacementCounts = new Map<string, number>();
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
        } : {
          ...identity,
          ...(previous?.messageId === undefined ? {} : { messageId: previous.messageId }),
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
        sentKeys: prior?.sentKeys ?? [],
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
      else if (outcome === "NIE_SHADOW_BANNED") {
        this.#nieReplacementCounts.set(
          applicantId,
          (this.#nieReplacementCounts.get(applicantId) ?? 0) + 1,
        );
        item.pageFailures += 1;
        item.status = "自动恢复中";
        item.currentStep = "NIE 已自动更换，等待下一次尝试";
        item.needsAction = false;
        if (shadowBanEvidence !== undefined) {
          item.latestResult = `NIE Shadow Ban｜Cod. Oper. ${shadowBanEvidence.operationCode}｜${shadowBanEvidence.occurredAt}`;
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
      if (anomaly) {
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
    }).then(async () => {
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

  markConfirmed(applicantId: string, message: string): Promise<void> {
    return this.#serialize(async () => {
      const item = this.#state?.applicants[applicantId];
      if (item === undefined) throw new Error("DISCORD_APPLICANT_STATUS_MISSING");
      item.confirmed = true;
      item.needsAction = false;
      item.status = "网站已确认";
      item.currentStep = "网站已确认";
      item.furthestStep = "网站已确认";
      item.latestResult = message;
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
  }): Promise<void> {
    return this.#serialize(async () => {
      const item = this.#state?.applicants[applicantId];
      if (item === undefined) throw new Error("DISCORD_APPLICANT_STATUS_MISSING");
      const trusted = await trustedPdfReference(this.#pdfRoot, attachment);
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
      applicant.latestResult = message.slice(0, 1_024);
      applicant.lastHeartbeat = this.#now();
      if (options.needsAction === true) {
        applicant.needsAction = true;
        applicant.status = "需要处理";
      }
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

  async #backgroundFlush(): Promise<void> {
    await this.#serialize(async () => {
      await this.#flushCards();
      await this.#flushPending();
    }).catch(() => undefined);
  }

  async #update(applicantId: string, change: (item: ApplicantStatus) => void): Promise<void> {
    return this.#serialize(async () => {
      const item = this.#state?.applicants[applicantId];
      if (item === undefined) return;
      change(item);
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
      this.#nieReplacementCounts.get(item.id) ?? 0,
    );
    if (item.messageId === undefined) {
      try { item.messageId = (await this.#transport.createJson(this.#webhookUrl, payload)).id; } catch { return; }
      return;
    }
    try {
      await this.#transport.editJson(this.#webhookUrl, item.messageId, payload);
    } catch (error) {
      if (httpStatus(error) !== 404) return;
      try { item.messageId = (await this.#transport.createJson(this.#webhookUrl, payload)).id; } catch { /* retry later */ }
    }
    await this.#flushApplicantPdf(item);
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
            this.#nieReplacementCounts.get(item.id) ?? 0,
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

  async #flushPending(): Promise<void> {
    if (this.#state === null) return;
    for (const item of [...this.#state.pending]) {
      try {
        await this.#transport.postJson(this.#webhookUrl, item.payload);
      } catch { continue; }
      this.#state.pending = this.#state.pending.filter(({ key }) => key !== item.key);
      this.#state.sentKeys = [...this.#state.sentKeys, item.key].slice(-2_000);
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
  nieReplacementCount: number,
): Record<string, unknown> {
  const recentCounts = counts(item.recent);
  return { embeds: [{ title: `${item.fullName} · ${item.documentNumber}`, color: item.needsAction ? 0xe74c3c : item.confirmed ? 0x2ecc71 : 0x3498db, fields: [
    field("状态", item.status, true), field("是否需要操作", item.needsAction ? "是" : "否", true),
    field("当前步骤", item.currentStep, true), field("最远步骤", item.furthestStep, true),
    field("开始时间 / 运行时长", `${time(item.startedAt)} / ${duration(new Date(item.startedAt), now)}`, false),
    field("最后心跳", time(item.lastHeartbeat), true), field("下次尝试", item.nextAttemptAt === null ? "等待调度" : time(item.nextAttemptAt), true),
    field("总尝试", String(item.attempts), true),
    ...(nieReplacementCount === 0 ? [] : [field("NIE 更换次数", String(nieReplacementCount), true)]),
    field("累计分布", `无号 ${item.noSlots}｜临时失败 ${item.temporaryFailures}｜页面异常 ${item.pageFailures}｜明确拒绝 ${item.rejections}`, false),
    field("最近20次", recentCounts, false), field("最近结果", item.latestResult, true),
    field("最近推进", time(item.lastProgressAt), true),
  ] }], allowed_mentions: { parse: [] } };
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

function field(name: string, value: string, inline: boolean): Record<string, unknown> { return { name, value: value || "—", inline }; }
function time(value: string): string { const ms = Date.parse(value); return Number.isFinite(ms) ? `<t:${Math.floor(ms / 1000)}:F>` : "—"; }
function duration(start: Date, end: Date): string { const minutes = Math.max(0, Math.floor((end.getTime() - start.getTime()) / 60_000)); return `${Math.floor(minutes / 60)}小时${minutes % 60}分`; }
function counts(values: readonly string[]): string { if (values.length === 0) return "暂无"; const map = new Map<string, number>(); for (const value of values) map.set(outcomeLabel(value), (map.get(outcomeLabel(value)) ?? 0) + 1); return [...map].map(([key, value]) => `${key} ${value}`).join("｜"); }
function outcomeLabel(value: string): string { return ({ NO_SLOTS: "无号", NIE_SHADOW_BANNED: "NIE Shadow Ban", PROXY_NO_RESPONSE: "代理临时失败", PAGE_REJECTED: "明确拒绝", RATE_LIMITED: "限流", TARGET_TIMEOUT: "页面超时", ACTION_REQUIRED: "需要处理", OTHER_FAILURE: "页面异常", CONFIRMED: "已确认", EXISTING_APPOINTMENT: "已有预约", STOPPED_AT_CHECKPOINT: "按设置停止", PROFILE_IN_USE: "档案使用中" } as Record<string, string>)[value] ?? "运行中"; }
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
    if (!Array.isArray(candidate.recent) || candidate.recent.length > 20 || candidate.recent.some((item) => !safeText(item, 128))) throw new Error();
    if (candidate.messageId !== undefined) validMessageId(candidate.messageId);
    if (candidate.pdfAttached !== undefined && typeof candidate.pdfAttached !== "boolean") throw new Error();
    if (candidate.pendingPdf !== undefined) validatePendingPdf(candidate.pendingPdf);
  }
  if (!Array.isArray(value.pending) || value.pending.length > 10_000) throw new Error();
  for (const item of value.pending) {
    if (!record(item) || !safeText(item.key, 512) || (item.applicantId !== null && !safeText(item.applicantId, 256)) || typeof item.booked !== "boolean" || !record(item.payload)) throw new Error();
  }
  if (!Array.isArray(value.sentKeys) || value.sentKeys.length > 2_000 || value.sentKeys.some((item) => !safeText(item, 512))) throw new Error();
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
