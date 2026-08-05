import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import type {
  ConsoleMessage,
  Frame,
  Page,
  Request,
  Response,
} from "playwright";

import type { PageState } from "../domain/index.js";
import { templatePagePath, type PageCapabilities } from "../recognition/index.js";

export interface PageChangeObservation {
  readonly phase: "BEFORE" | "AFTER";
  readonly transition: number;
  readonly state: PageState;
  readonly page: Page;
  readonly capabilities: PageCapabilities;
}

export interface PageChangeObserver {
  observe(input: PageChangeObservation): Promise<void>;
}

export interface RunTimelineRoute {
  readonly routeId: string;
  readonly routeKind: "DIRECT" | "PROXY";
}

export interface RunTimelineOutcome {
  readonly outcome: string;
  readonly state: PageState;
  readonly reason: string;
}

interface PageStructure {
  readonly path: string;
  readonly elements: readonly string[];
  readonly capabilities: Readonly<Record<string, readonly string[]>>;
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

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

function screenshotAllowed(state: PageState): boolean {
  return [
    "PROVINCE",
    "PROCEDURE",
    "INFORMATION",
    "ACCESS_BRANCH",
    "OPTIONS",
    "OFFICE",
    "SLOT",
    "NO_SLOTS",
    "NO_AVAILABILITY",
    "INTERACTION_GATE",
    "INTERACTION_REQUIRED",
    "BLOCKED",
    "SITE_ERROR",
  ].includes(state);
}

function errorDigest(error: unknown): string {
  return digest(error instanceof Error ? error.name : typeof error);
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
  readonly #outputPath: string;
  readonly #screenshotsDirectory: string;
  readonly #screenshotReference: string;
  readonly #runRef: string;
  #previous: PageStructure | null = null;
  #write = Promise.resolve();
  #page: Page | null = null;
  #route: RunTimelineRoute | null = null;
  #sequence = 0;
  #observerErrors = 0;
  #closed = false;

  readonly #onRequest = (request: Request): void => {
    try {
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
      this.#enqueue({
        event: "REQUEST_FAILED",
        method: request.method(),
        resourceType: request.resourceType(),
        ...safeRequestTarget(request.url()),
        failure: safeToken(request.failure()?.errorText ?? null),
      });
    } catch (error) {
      this.#recordObserverError("REQUEST_FAILED", error);
    }
  };

  readonly #onFrameNavigated = (frame: Frame): void => {
    try {
      if (this.#page === null || frame !== this.#page.mainFrame()) return;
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
      this.#enqueue({
        event: "CONSOLE",
        level: message.type(),
        messageHash: digest(message.text()),
      });
    } catch (error) {
      this.#recordObserverError("CONSOLE", error);
    }
  };

  readonly #onPageError = (error: Error): void => {
    try {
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
  }) {
    const runRef = digest(`${options.caseId}\u0000${options.runId}`).slice(7);
    this.#runRef = runRef;
    this.#outputPath = resolve(options.outputDirectory, `${runRef}.jsonl`);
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
      const current = await captureStructure(input.page, input.capabilities);
      const previousElements = new Set(this.#previous?.elements ?? []);
      const currentElements = new Set(current.elements);
      const screenshotName = `${String(input.transition).padStart(3, "0")}-${input.phase.toLowerCase()}.png`;
      const screenshot = screenshotAllowed(input.state)
        ? `${this.#screenshotReference}/${screenshotName}`
        : null;
      if (screenshot !== null) {
        await mkdir(this.#screenshotsDirectory, { recursive: true });
        await input.page.screenshot({
          path: resolve(this.#screenshotsDirectory, screenshotName),
          fullPage: true,
          animations: "disabled",
          mask: [input.page.locator("input, textarea, select, [contenteditable=true]")],
        });
      }
      const record = {
        event: "PAGE_STATE",
        phase: input.phase,
        transition: input.transition,
        state: input.state,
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
        screenshotSkipped: screenshot === null ? "SENSITIVE_STATE" : null,
      };
      this.#previous = current;
      this.#enqueue(record);
      await this.#write;
    } catch (error) {
      this.#recordObserverError("PAGE_STATE", error);
    }
  }

  public async recordOutcome(input: RunTimelineOutcome): Promise<void> {
    this.#enqueue({ event: "OUTCOME", ...input });
    await this.#write;
  }

  public async recordFailure(error: unknown): Promise<void> {
    const candidate = error instanceof Error
      ? error as Error & { readonly code?: unknown }
      : null;
    const code = candidate?.code ?? candidate?.message;
    this.#enqueue({
      event: "ATTEMPT_ERROR",
      errorName: safeToken(candidate?.name ?? typeof error),
      errorCode:
        typeof code === "string" && /^[A-Z][A-Z0-9_:-]{1,79}$/.test(code)
          ? code
          : null,
      messageHash: digest(candidate?.message ?? String(error)),
    });
    await this.#write;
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
  }

  #enqueue(record: Readonly<Record<string, unknown>>): void {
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
      await mkdir(resolve(this.#outputPath, ".."), { recursive: true });
      await appendFile(this.#outputPath, `${JSON.stringify(envelope)}\n`, "utf8");
    }).catch((error: unknown) => {
      this.#observerErrors += 1;
      void error;
    });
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
