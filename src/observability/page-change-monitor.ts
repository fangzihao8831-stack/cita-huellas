import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, open, readdir, unlink } from "node:fs/promises";
import { resolve } from "node:path";

import type {
  ConsoleMessage,
  Frame,
  Page,
  Request,
  Response,
} from "playwright";

import { PageState } from "../domain/index.js";
import type { AppointmentSelectionMetadata } from "../runtime/run-browser-context.js";
import {
  hasCapability,
  templatePagePath,
  type PageCapabilities,
} from "../recognition/index.js";

interface PageDiagnostics {
  readonly finalUrl: string;
  readonly matchedText: readonly string[];
  readonly cssFailureCount: number;
  readonly jsErrorCount: number;
  readonly rejectionPage: boolean;
  readonly classification: PageState;
}

export interface PageChangeObservation {
  readonly phase: "BEFORE" | "AFTER";
  readonly transition: number;
  readonly state: PageState;
  readonly page: Page;
  readonly capabilities: PageCapabilities;
  readonly diagnostics?: PageDiagnostics;
}

export type ActionScreenshotLabel =
  | "province-filled"
  | "procedure-filled"
  | "information-ready"
  | "access-branch-ready"
  | "identity-filled"
  | "options-ready"
  | "office-options-expanded"
  | "office-filled"
  | "contact-filled"
  | "slot-options-visible"
  | "slot-filled"
  | "slot-confirmation-ready"
  | "verification-filled"
  | "verification-advanced"
  | "verification-advance-failed"
  | "verification-failed"
  | "review-filled"
  | "confirmed-ready";

export interface PageChangeObserver {
  observe(input: PageChangeObservation): Promise<void>;
  captureFilled?(page: Page, label: ActionScreenshotLabel): Promise<void>;
  recordAppointmentSelection?(
    selection: AppointmentSelectionMetadata,
  ): Promise<void> | void;
}

export interface RunTimelineRoute {
  readonly routeId: string;
  readonly routeKind: "DIRECT" | "PROXY";
}

export interface RunTimelineOutcome {
  readonly outcome: string;
  readonly state: PageState;
  readonly reason: string;
  readonly shadowBanEvidence?: {
    readonly operationCode: string;
    readonly occurredAt: string;
  };
}

interface PageStructure {
  readonly path: string;
  readonly elements: readonly string[];
  readonly capabilities: Readonly<Record<string, readonly string[]>>;
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function screenshotWaitsForCompletedForm(state: PageState): boolean {
  return state === "PROVINCE" ||
    state === "PROCEDURE" ||
    state === "INFORMATION" ||
    state === "ACCESS_BRANCH" ||
    state === "IDENTITY" ||
    state === "OPTIONS" ||
    state === "OFFICE" ||
    state === "CONTACT" ||
    state === "SLOT" ||
    state === "INTERACTION_GATE" ||
    state === "REVIEW";
}

const WORKFLOW_STEP_LABELS: Readonly<Record<PageState, {
  readonly stepId: string;
  readonly stepLabel: string;
}>> = {
  [PageState.PROVINCE]: { stepId: "01", stepLabel: "选择省份" },
  [PageState.PROCEDURE]: { stepId: "02A", stepLabel: "选择业务类型" },
  [PageState.OFFICE]: { stepId: "02B", stepLabel: "选择警局" },
  [PageState.INFORMATION]: { stepId: "03", stepLabel: "阅读预约说明" },
  [PageState.ACCESS_BRANCH]: { stepId: "04", stepLabel: "选择办理入口" },
  [PageState.IDENTITY]: { stepId: "05", stepLabel: "填写申请人身份" },
  [PageState.OPTIONS]: { stepId: "06", stepLabel: "选择预约操作" },
  [PageState.CONTACT]: { stepId: "07", stepLabel: "填写联系方式" },
  [PageState.SLOT]: { stepId: "08", stepLabel: "选择日期和时间" },
  [PageState.INTERACTION_GATE]: { stepId: "09", stepLabel: "填写验证码" },
  [PageState.REVIEW]: { stepId: "10", stepLabel: "最终确认" },
  [PageState.SUBMITTING]: { stepId: "11", stepLabel: "正在提交预约" },
  [PageState.CONFIRMED]: { stepId: "12", stepLabel: "预约成功" },
  [PageState.CONFIRMATION]: { stepId: "12", stepLabel: "预约成功" },
  [PageState.RECEIPT]: { stepId: "13", stepLabel: "保存预约凭证" },
  [PageState.NO_SLOTS]: { stepId: "X01", stepLabel: "暂无可预约时段" },
  [PageState.NO_AVAILABILITY]: { stepId: "X01", stepLabel: "暂无可预约时段" },
  [PageState.FLAGGED]: { stepId: "X02", stepLabel: "网站限制当前身份或路线" },
  [PageState.BLOCKED]: { stepId: "X03", stepLabel: "访问被阻止" },
  [PageState.SITE_ERROR]: { stepId: "X04", stepLabel: "网站错误" },
  [PageState.INTERACTION_REQUIRED]: { stepId: "X05", stepLabel: "需要人工处理" },
  [PageState.AMBIGUOUS_PAGE]: { stepId: "X06", stepLabel: "页面状态不明确" },
  [PageState.UNKNOWN_PAGE]: { stepId: "X07", stepLabel: "无法识别当前页面" },
  [PageState.UNKNOWN]: { stepId: "X07", stepLabel: "无法识别当前页面" },
};

export function workflowStepLabel(state: PageState): {
  readonly stepId: string;
  readonly stepLabel: string;
} {
  return WORKFLOW_STEP_LABELS[state];
}

const REQUIRED_EVIDENCE_SCREENSHOTS = new Set<ActionScreenshotLabel>([
  "office-options-expanded",
  "office-filled",
  "slot-options-visible",
  "slot-filled",
  "slot-confirmation-ready",
  "verification-filled",
  "verification-advanced",
  "verification-advance-failed",
  "verification-failed",
]);

function safeToken(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.trim();
  if (!normalized || normalized.length > 80) return "{dynamic}";
  if (/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/i.test(normalized)) return "{dynamic}";
  if (/[A-Za-z0-9+/=_-]{32,}/.test(normalized)) return "{dynamic}";
  return normalized.replace(/\d{4,}/g, "{number}");
}

function safeRequestTarget(value: string): { origin: string; path: string } {
  try {
    const url = new URL(value);
    return {
      origin: url.origin,
      path: templatePagePath(url.pathname),
    };
  } catch {
    return { origin: "{invalid}", path: "{invalid}" };
  }
}

function safeSourceTarget(value: string): { origin: string; path: string } {
  try {
    const url = new URL(value);
    return {
      origin: url.origin,
      path: url.pathname
        .split("/")
        .map((part) => safeToken(part) ?? "")
        .join("/")
        .slice(0, 500),
    };
  } catch {
    return { origin: "{invalid}", path: "{invalid}" };
  }
}

function requestCookieNames(value: string | undefined): string[] {
  if (!value) return [];
  return [...new Set(value.split(";").map((part) =>
    safeToken(part.split("=", 1)[0]?.trim() ?? "")
  ).filter((name): name is string => name !== null && name !== ""))].sort();
}

function responseCookieNames(value: string | undefined): string[] {
  if (!value) return [];
  return [...new Set(value
    .split(/\r?\n|,(?=\s*[^;,=\s]+\s*=)/)
    .map((cookie) => safeToken(cookie.split(";", 1)[0]?.split("=", 1)[0]?.trim() ?? ""))
    .filter((name): name is string => name !== null && name !== ""))].sort();
}

function errorDigest(error: unknown): string {
  return digest(error instanceof Error ? error.name : typeof error);
}

async function reserveScreenshotPath(
  directory: string,
  label: string,
  firstSequence: number,
): Promise<{ name: string; path: string; sequence: number }> {
  for (let sequence = firstSequence; ; sequence += 1) {
    const name = `${String(sequence).padStart(6, "0")}-${label}.png`;
    const path = resolve(directory, name);
    try {
      const reservation = await open(path, "wx", 0o600);
      await reservation.close();
      return { name, path, sequence };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // mkdir's mode is ignored when the directory already exists. chmod is a
  // best-effort hardening step on Windows, where ACLs are authoritative.
  await chmod(directory, 0o700).catch(() => undefined);
}

async function ensurePrivateFile(path: string): Promise<void> {
  await chmod(path, 0o600).catch(() => undefined);
}

async function captureStructure(
  page: Page,
  capabilities: PageCapabilities,
): Promise<PageStructure> {
  const raw = await page.evaluate(() => {
    const elements = Array.from(
      document.querySelectorAll(
        "html, body, main, header, footer, nav, section, form, fieldset, legend, h1, h2, h3, label, input, select, option, textarea, button, a, table, thead, tbody, tr, th, td",
      ),
    ).slice(0, 2_000);
    return {
      path: location.pathname,
      elements: elements.map((element) => ({
        tag: element.tagName.toLowerCase(),
        id: element.getAttribute("id"),
        name: element.getAttribute("name"),
        type: element.getAttribute("type"),
        role: element.getAttribute("role"),
        classes: Array.from(element.classList).slice(0, 12),
        attributes: element
          .getAttributeNames()
          .filter((name) => !["value", "href", "action", "style"].includes(name))
          .sort(),
      })),
    };
  });

  const elements = raw.elements.map((element) =>
    JSON.stringify({
      tag: element.tag,
      id: safeToken(element.id),
      name: safeToken(element.name),
      type: safeToken(element.type),
      role: safeToken(element.role),
      classes: element.classes.map((value) => safeToken(value)).filter(Boolean),
      attributes: element.attributes,
    }),
  );
  return {
    path: templatePagePath(raw.path),
    elements,
    capabilities: capabilities.evidence,
  };
}

/** Records a privacy-safe run timeline without changing the appointment flow. */
export class JsonlPageChangeMonitor implements PageChangeObserver {
  readonly #persist: boolean;
  readonly #outputPath: string;
  readonly #evidencePath: string;
  readonly #screenshotsDirectory: string;
  readonly #screenshotReference: string;
  readonly #runRef: string;
  #previous: PageStructure | null = null;
  #write = Promise.resolve();
  #evidenceWrite = Promise.resolve();
  #page: Page | null = null;
  #route: RunTimelineRoute | null = null;
  #sequence = 0;
  #screenshotSequence = 0;
  #screenshotReservations = Promise.resolve();
  #observerErrors = 0;
  #closed = false;
  #lastDiagnostics: PageChangeObservation["diagnostics"];
  #lastObservedPageUrl: string | null = null;
  #lastObservedContentHash: string | null = null;
  #documentGeneration = 0;
  #cssFailureCount = 0;
  #jsErrorCount = 0;
  #lastNetworkFailure: Record<string, unknown> | null = null;
  readonly #requestGeneration = new WeakMap<Request, number>();

  readonly #onRequest = (request: Request): void => {
    try {
      this.#requestGeneration.set(request, this.#documentGeneration);
      const body = request.postData() ?? "";
      const headers = request.headers();
      this.#enqueue({
        event: "REQUEST",
        method: request.method(),
        resourceType: request.resourceType(),
        ...safeRequestTarget(request.url()),
        headerNames: Object.keys(headers).map((name) => name.toLowerCase()).sort(),
        cookieNames: requestCookieNames(headers.cookie),
        bodyLength: Buffer.byteLength(body),
        bodyHash: body === "" ? null : digest(body),
      });
    } catch (error) {
      this.#recordObserverError("REQUEST", error);
    }
  };

  readonly #onResponse = (response: Response): void => {
    try {
      const headers = response.headers();
      if (
        this.#requestGeneration.get(response.request()) === this.#documentGeneration &&
        response.request().resourceType() === "stylesheet" &&
        response.status() >= 400
      ) this.#cssFailureCount += 1;
      this.#enqueue({
        event: "RESPONSE",
        method: response.request().method(),
        resourceType: response.request().resourceType(),
        ...safeRequestTarget(response.url()),
        status: response.status(),
        contentType: safeToken(headers["content-type"] ?? null),
        contentLength: safeToken(headers["content-length"] ?? null),
        retryAfter: safeToken(headers["retry-after"] ?? null),
        setCookieNames: responseCookieNames(headers["set-cookie"]),
      });
    } catch (error) {
      this.#recordObserverError("RESPONSE", error);
    }
  };

  readonly #onRequestFailed = (request: Request): void => {
    try {
      if (
        this.#requestGeneration.get(request) === this.#documentGeneration &&
        request.resourceType() === "stylesheet"
      ) this.#cssFailureCount += 1;
      const failure = {
        event: "REQUEST_FAILED",
        method: request.method(),
        resourceType: request.resourceType(),
        ...safeRequestTarget(request.url()),
        failure: safeToken(request.failure()?.errorText ?? null),
      };
      this.#lastNetworkFailure = {
        method: failure.method,
        resourceType: failure.resourceType,
        origin: failure.origin,
        path: failure.path,
        failure: failure.failure,
      };
      this.#enqueue(failure);
    } catch (error) {
      this.#recordObserverError("REQUEST_FAILED", error);
    }
  };

  readonly #onFrameNavigated = (frame: Frame): void => {
    try {
      if (this.#page === null || frame !== this.#page.mainFrame()) return;
      this.#documentGeneration += 1;
      this.#cssFailureCount = 0;
      this.#jsErrorCount = 0;
      this.#lastNetworkFailure = null;
      this.#enqueue({
        event: "MAIN_FRAME_NAVIGATED",
        ...safeRequestTarget(frame.url()),
      });
    } catch (error) {
      this.#recordObserverError("MAIN_FRAME_NAVIGATED", error);
    }
  };

  readonly #onConsole = (message: ConsoleMessage): void => {
    try {
      if (message.type() !== "error" && message.type() !== "warning") return;
      const text = message.text();
      const location = message.location();
      this.#enqueue({
        event: "CONSOLE",
        level: message.type(),
        messageHash: digest(text),
        source: location.url === ""
          ? null
          : {
              ...safeSourceTarget(location.url),
              lineNumber: location.lineNumber,
              columnNumber: location.columnNumber,
            },
      });
    } catch (error) {
      this.#recordObserverError("CONSOLE", error);
    }
  };

  readonly #onPageError = (error: Error): void => {
    try {
      this.#jsErrorCount += 1;
      this.#enqueue({
        event: "PAGE_ERROR",
        errorName: safeToken(error.name),
        messageHash: digest(error.message),
      });
    } catch (observerError) {
      this.#recordObserverError("PAGE_ERROR", observerError);
    }
  };

  public constructor(options: {
    readonly outputDirectory: string;
    readonly caseId: string;
    readonly runId: string;
    readonly persist?: boolean;
  }) {
    this.#persist = options.persist ?? true;
    const runRef = digest(`${options.caseId}\u0000${options.runId}`).slice(7);
    this.#runRef = runRef;
    this.#outputPath = resolve(options.outputDirectory, `${runRef}.jsonl`);
    this.#evidencePath = resolve(
      options.outputDirectory,
      `${runRef}.evidence.jsonl`,
    );
    this.#screenshotReference = `${runRef}-screens`;
    this.#screenshotsDirectory = resolve(
      options.outputDirectory,
      this.#screenshotReference,
    );
  }

  public start(page: Page, route: RunTimelineRoute): void {
    if (this.#page !== null || this.#closed) {
      throw new Error("RUN_TIMELINE_ALREADY_STARTED");
    }
    this.#page = page;
    this.#route = route;
    if (!this.#persist) return;
    page.on("request", this.#onRequest);
    page.on("response", this.#onResponse);
    page.on("requestfailed", this.#onRequestFailed);
    page.on("framenavigated", this.#onFrameNavigated);
    page.on("console", this.#onConsole);
    page.on("pageerror", this.#onPageError);
    this.#enqueue({ event: "RUN_STARTED" });
  }

  public async observe(input: PageChangeObservation): Promise<void> {
    try {
      const diagnostics = input.diagnostics === undefined
        ? {
            finalUrl: input.capabilities.path,
            matchedText: input.capabilities.semanticText,
            cssFailureCount: this.#cssFailureCount,
            jsErrorCount: this.#jsErrorCount,
            rejectionPage: hasCapability(input.capabilities, "blockedPage"),
            classification: input.state,
          }
        : {
            ...input.diagnostics,
            cssFailureCount: Math.max(
              input.diagnostics.cssFailureCount,
              this.#cssFailureCount,
            ),
            jsErrorCount: Math.max(
              input.diagnostics.jsErrorCount,
              this.#jsErrorCount,
            ),
          };
      this.#lastDiagnostics = diagnostics;
      this.#lastObservedPageUrl = input.page.url();
      this.#lastObservedContentHash = digest(await input.page.content());
      if (!this.#persist) return;
      const current = await captureStructure(input.page, input.capabilities);
      const previousElements = new Set(this.#previous?.elements ?? []);
      const currentElements = new Set(current.elements);
      const screenshotDeferredUntilFilled = screenshotWaitsForCompletedForm(
        input.state,
      );
      let screenshot: string | null = null;
      if (!screenshotDeferredUntilFilled) {
        await ensurePrivateDirectory(this.#screenshotsDirectory);
        const reservedScreenshot = await this.#reserveScreenshot(
          `page-state-${input.phase.toLowerCase()}`,
        );
        screenshot = `${this.#screenshotReference}/${reservedScreenshot.name}`;
        try {
          await input.page.screenshot({
            path: reservedScreenshot.path,
            fullPage: true,
            animations: "disabled",
          });
          await ensurePrivateFile(reservedScreenshot.path);
        } catch (error) {
          await unlink(reservedScreenshot.path).catch(() => undefined);
          throw error;
        }
      }
      const record = {
        event: "PAGE_STATE",
        phase: input.phase,
        transition: input.transition,
        state: input.state,
        ...workflowStepLabel(input.state),
        path: current.path,
        structureHash: digest(JSON.stringify(current)),
        changed: this.#previous === null ||
          JSON.stringify(this.#previous) !== JSON.stringify(current),
        added: current.elements.filter((value) => !previousElements.has(value)),
        removed: (this.#previous?.elements ?? []).filter(
          (value) => !currentElements.has(value),
        ),
        elementCount: current.elements.length,
        capabilities: current.capabilities,
        screenshot,
        ...(screenshotDeferredUntilFilled
          ? { screenshotDeferredUntilFilled: true }
          : {}),
        diagnostics,
      };
      this.#previous = current;
      this.#enqueue(record);
      await this.#write;
    } catch (error) {
      this.#recordObserverError("PAGE_STATE", error);
    }
  }

  public async captureFilled(
    page: Page,
    label: ActionScreenshotLabel,
  ): Promise<void> {
    if (!this.#persist && !REQUIRED_EVIDENCE_SCREENSHOTS.has(label)) return;
    try {
      await ensurePrivateDirectory(this.#screenshotsDirectory);
      const reserved = await this.#reserveScreenshot(label);
      const screenshot = `${this.#screenshotReference}/${reserved.name}`;
      try {
        await page.screenshot({
          path: reserved.path,
          fullPage: true,
          animations: "disabled",
        });
        await ensurePrivateFile(reserved.path);
      } catch (error) {
        await unlink(reserved.path).catch(() => undefined);
        throw error;
      }
      if (this.#persist) {
        this.#enqueue({ event: "FILLED_SCREENSHOT", label, screenshot });
        await this.#write;
      } else {
        this.#enqueueEvidence({
          event: "REQUIRED_SCREENSHOT",
          label,
          screenshot,
        });
        await this.#evidenceWrite;
      }
    } catch (error) {
      this.#recordObserverError("FILLED_SCREENSHOT", error);
      if (!this.#persist) {
        this.#enqueueEvidence({
          event: "REQUIRED_SCREENSHOT_FAILED",
          label,
          error: errorDigest(error),
        });
        await this.#evidenceWrite;
      }
    }
  }

  public async recordOutcome(input: RunTimelineOutcome): Promise<void> {
    this.#enqueue({
      event: "OUTCOME",
      ...input,
      ...workflowStepLabel(input.state),
      finalUrl: this.#lastDiagnostics?.finalUrl ?? null,
      matchedText: this.#lastDiagnostics?.matchedText ?? [],
      cssFailureCount: this.#lastDiagnostics?.cssFailureCount ?? 0,
      jsErrorCount: this.#lastDiagnostics?.jsErrorCount ?? 0,
      rejectionPage: this.#lastDiagnostics?.rejectionPage ?? false,
      classification: this.#lastDiagnostics?.classification ?? input.state,
    });
    await this.#write;
  }

  public async recordAppointmentSelection(
    selection: AppointmentSelectionMetadata,
  ): Promise<void> {
    this.#enqueue({
      event: "APPOINTMENT_SELECTION",
      date: selection.date,
      time: selection.time,
      preferenceTier: selection.preferenceTier,
      idealDate: selection.idealDate,
      idealTime: selection.idealTime,
      ...(selection.slotId === undefined ? {} : { slotId: safeToken(selection.slotId) }),
    });
    await this.#write;
  }

  public async recordFailure(error: unknown): Promise<void> {
    const candidate = error instanceof Error
      ? error as Error & { readonly code?: unknown }
      : null;
    const code = candidate?.code ?? candidate?.message;
    let screenshot: string | null = null;
    let finalUrl: string | null = this.#lastDiagnostics?.finalUrl ?? null;
    const failureState = this.#lastDiagnostics?.classification;
    let currentContentHash: string | null = null;
    if (this.#page !== null && !this.#page.isClosed()) {
      try {
        currentContentHash = digest(await this.#page.content());
      } catch {
        currentContentHash = null;
      }
    }
    if (
      this.#page !== null &&
      !this.#page.isClosed() &&
      failureState !== undefined &&
      this.#page.url() === this.#lastObservedPageUrl &&
      currentContentHash !== null &&
      currentContentHash === this.#lastObservedContentHash
    ) {
      finalUrl = safeRequestTarget(this.#page.url()).path;
      let reservedPath: string | null = null;
      try {
        await ensurePrivateDirectory(this.#screenshotsDirectory);
        const reserved = await this.#reserveScreenshot("failure");
        reservedPath = reserved.path;
        screenshot = `${this.#screenshotReference}/${reserved.name}`;
        await this.#page.screenshot({
          path: reserved.path,
          fullPage: true,
          animations: "disabled",
        });
        await ensurePrivateFile(reserved.path);
      } catch {
        if (reservedPath !== null) {
          await unlink(reservedPath).catch(() => undefined);
        }
        screenshot = null;
      }
    }
    this.#enqueue({
      event: "ATTEMPT_ERROR",
      errorName: safeToken(candidate?.name ?? typeof error),
      errorCode:
        typeof code === "string" && /^[A-Z][A-Z0-9_:-]{1,79}$/.test(code)
          ? code
          : null,
      messageHash: digest(candidate?.message ?? String(error)),
      finalUrl,
      networkFailure: this.#lastNetworkFailure,
      screenshot,
    });
    await this.#write;
    await this.#evidenceWrite;
  }

  public async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#page !== null) {
      this.#page.off("request", this.#onRequest);
      this.#page.off("response", this.#onResponse);
      this.#page.off("requestfailed", this.#onRequestFailed);
      this.#page.off("framenavigated", this.#onFrameNavigated);
      this.#page.off("console", this.#onConsole);
      this.#page.off("pageerror", this.#onPageError);
    }
    this.#enqueue({
      event: "RUN_FINISHED",
      observerErrors: this.#observerErrors,
    });
    await this.#write;
    await this.#evidenceWrite;
  }

  #enqueue(record: Readonly<Record<string, unknown>>): void {
    if (!this.#persist) return;
    const envelope = {
      schemaVersion: 2,
      sequence: this.#sequence += 1,
      capturedAt: new Date().toISOString(),
      runRef: this.#runRef,
      routeId: this.#route?.routeId ?? null,
      routeKind: this.#route?.routeKind ?? null,
      ...record,
    };
    this.#write = this.#write.then(async () => {
      await ensurePrivateDirectory(resolve(this.#outputPath, ".."));
      await appendFile(this.#outputPath, `${JSON.stringify(envelope)}\n`, "utf8");
    }).catch((error: unknown) => {
      this.#observerErrors += 1;
      void error;
    });
  }

  #enqueueEvidence(record: Readonly<Record<string, unknown>>): void {
    const envelope = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      runRef: this.#runRef,
      routeId: this.#route?.routeId ?? null,
      routeKind: this.#route?.routeKind ?? null,
      ...record,
    };
    this.#evidenceWrite = this.#evidenceWrite.then(async () => {
      await ensurePrivateDirectory(resolve(this.#evidencePath, ".."));
      await appendFile(this.#evidencePath, `${JSON.stringify(envelope)}\n`, "utf8");
      await ensurePrivateFile(this.#evidencePath);
    }).catch((error: unknown) => {
      this.#observerErrors += 1;
      void error;
    });
  }

  async #reserveScreenshot(label: string): Promise<{
    name: string;
    path: string;
    sequence: number;
  }> {
    let result: { name: string; path: string; sequence: number } | undefined;
    const reservation = this.#screenshotReservations.then(async () => {
      const existing = await readdir(this.#screenshotsDirectory).catch(() => []);
      const highestExisting = existing.reduce((highest, name) => {
        const match = /^(\d{6})-/.exec(name);
        return match === null ? highest : Math.max(highest, Number(match[1]));
      }, 0);
      result = await reserveScreenshotPath(
        this.#screenshotsDirectory,
        label,
        Math.max(this.#screenshotSequence, highestExisting) + 1,
      );
      this.#screenshotSequence = result.sequence;
    });
    this.#screenshotReservations = reservation.catch(() => undefined);
    await reservation;
    return result!;
  }

  #recordObserverError(operation: string, error: unknown): void {
    this.#observerErrors += 1;
    this.#enqueue({
      event: "OBSERVER_ERROR",
      operation,
      error: errorDigest(error),
    });
  }
}
