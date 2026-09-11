import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import { AppointmentPreferenceTier, PageState } from "../../src/domain/index.js";
import { JsonlPageChangeMonitor } from "../../src/observability/page-change-monitor.js";
import { emptyCapabilities } from "../../src/recognition/capabilities.js";

class FakePage extends EventEmitter {
  public screenshotCount = 0;
  public screenshotOptions: unknown[] = [];
  public screenshotError: Error | null = null;
  public currentUrl = "https://example.test/icpplus/index.html?secret=hidden";
  public documentVersion = 0;

  public mainFrame(): object {
    return this;
  }

  public url(): string {
    return this.currentUrl;
  }

  public isClosed(): boolean {
    return false;
  }

  public evaluate(): Promise<{ path: string; elements: never[] }> {
    return Promise.resolve({ path: "/citar", elements: [] });
  }

  public content(): Promise<string> {
    return Promise.resolve(`<main data-version="${this.documentVersion}"></main>`);
  }

  public locator(): object {
    return {};
  }

  public async screenshot(options?: unknown): Promise<void> {
    this.screenshotCount += 1;
    this.screenshotOptions.push(options);
    if (this.screenshotError !== null) throw this.screenshotError;
    const path = (options as { path?: unknown } | undefined)?.path;
    if (typeof path === "string") await writeFile(path, "fake screenshot");
  }
}

async function readTimeline(directory: string): Promise<Record<string, unknown>[]> {
  const file = (await readdir(directory)).find((name) => name.endsWith(".jsonl"));
  if (!file) throw new Error("timeline file was not written");
  return (await readFile(join(directory, file), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("JsonlPageChangeMonitor diagnostics", () => {
  test("adds stable numbered Chinese labels to page-state and outcome events", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-step-label",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });
    await monitor.observe({
      page: page as never,
      phase: "AFTER",
      transition: 1,
      state: PageState.OFFICE,
      capabilities: emptyCapabilities({ path: "/citar" }),
    });
    await monitor.recordOutcome({
      outcome: "RETRY_SCHEDULED",
      state: PageState.NO_SLOTS,
      reason: "NO_SLOTS",
    });
    await monitor.close();

    const timeline = await readTimeline(outputDirectory);
    expect(timeline.find((entry) => entry.event === "PAGE_STATE")).toMatchObject({
      state: "OFFICE",
      stepId: "02B",
      stepLabel: "选择警局",
    });
    expect(timeline.find((entry) => entry.event === "OUTCOME")).toMatchObject({
      state: "NO_SLOTS",
      stepId: "X01",
      stepLabel: "暂无可预约时段",
    });
  });

  test("records selected appointment preference metadata in the run timeline", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-selection-metadata",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });

    await monitor.recordAppointmentSelection({
      date: "2026-10-06",
      time: "14:00",
      preferenceTier: AppointmentPreferenceTier.IDEAL_DATE_OTHER_TIME,
      idealDate: true,
      idealTime: false,
      slotId: "HUECO1",
    });
    await monitor.close();

    expect((await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "APPOINTMENT_SELECTION",
    )).toMatchObject({
      date: "2026-10-06",
      time: "14:00",
      preferenceTier: AppointmentPreferenceTier.IDEAL_DATE_OTHER_TIME,
      idealDate: true,
      idealTime: false,
      slotId: "HUECO1",
    });
  });

  test("keeps both screenshots when a later workflow stage reuses a transition", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-reused-transition",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });

    for (const state of ["UNKNOWN_PAGE", "NO_SLOTS"] as const) {
      await monitor.observe({
        page: page as never,
        phase: "AFTER",
        transition: 2,
        state: state as never,
        capabilities: emptyCapabilities({ path: "/citar" }),
      });
    }
    await monitor.close();

    const pageStates = (await readTimeline(outputDirectory)).filter(
      (entry) => entry.event === "PAGE_STATE",
    );
    const references = pageStates.map((entry) => entry.screenshot);
    const screenshotsDirectory = (await readdir(outputDirectory)).find(
      (name) => name.endsWith("-screens"),
    );
    if (!screenshotsDirectory) throw new Error("screenshots directory was not written");

    expect(new Set(references).size).toBe(2);
    expect(references).toEqual([
      expect.stringMatching(/-screens\/000001-page-state-after\.png$/),
      expect.stringMatching(/-screens\/000002-page-state-after\.png$/),
    ]);
    expect(await readdir(join(outputDirectory, screenshotsDirectory))).toHaveLength(2);
    if (process.platform !== "win32") {
      const directoryInfo = await stat(join(outputDirectory, screenshotsDirectory));
      const screenshotInfo = await stat(join(
        outputDirectory,
        screenshotsDirectory,
        "000001-page-state-after.png",
      ));
      expect(directoryInfo.mode & 0o777).toBe(0o700);
      expect(screenshotInfo.mode & 0o777).toBe(0o600);
    }
  });

  test("does not overwrite a screenshot when the same run is resumed", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();

    for (const state of ["UNKNOWN_PAGE", "NO_SLOTS"] as const) {
      const monitor = new JsonlPageChangeMonitor({
        outputDirectory,
        caseId: "case",
        runId: "run-resumed-transition",
      });
      monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });
      await monitor.observe({
        page: page as never,
        phase: "AFTER",
        transition: 2,
        state: state as never,
        capabilities: emptyCapabilities({ path: "/citar" }),
      });
      await monitor.close();
    }

    const pageStates = (await readTimeline(outputDirectory)).filter(
      (entry) => entry.event === "PAGE_STATE",
    );
    const references = pageStates.map((entry) => entry.screenshot);
    const screenshotsDirectory = (await readdir(outputDirectory)).find(
      (name) => name.endsWith("-screens"),
    );
    if (!screenshotsDirectory) throw new Error("screenshots directory was not written");

    expect(new Set(references).size).toBe(2);
    expect(references).toEqual([
      expect.stringMatching(/-screens\/000001-page-state-after\.png$/),
      expect.stringMatching(/-screens\/000002-page-state-after\.png$/),
    ]);
    expect(await readdir(join(outputDirectory, screenshotsDirectory))).toHaveLength(2);
  });

  test("resumes after the highest sequence even when the screenshot label changes", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const first = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-resumed-label",
    });
    first.start(page as never, { routeId: "route", routeKind: "PROXY" });
    await first.observe({
      page: page as never,
      phase: "AFTER",
      transition: 1,
      state: "UNKNOWN_PAGE" as never,
      capabilities: emptyCapabilities({ path: "/office" }),
    });
    await first.close();

    const resumed = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-resumed-label",
    });
    resumed.start(page as never, { routeId: "route", routeKind: "PROXY" });
    await resumed.captureFilled(page as never, "identity-filled");
    await resumed.close();

    const filled = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "FILLED_SCREENSHOT",
    );
    expect(filled?.screenshot).toMatch(/-screens\/000002-identity-filled\.png$/);
  });

  test("records page errors without changing the business classification", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });

    page.emit("pageerror", new Error("runtime failed"));

    await monitor.observe({
      page: page as never,
      phase: "AFTER",
      transition: 1,
      state: "NO_SLOTS" as never,
      capabilities: emptyCapabilities({ path: "/citar" }),
      diagnostics: {
        finalUrl: "/citar",
        matchedText: [],
        cssFailureCount: 0,
        jsErrorCount: 0,
        rejectionPage: false,
        classification: "NO_SLOTS" as never,
      },
    });
    await monitor.close();
    const pageState = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "PAGE_STATE",
    );
    expect(pageState?.diagnostics).toMatchObject({
      jsErrorCount: 1,
      classification: "NO_SLOTS",
    });
  });

  test("ignores a late stylesheet error response from the previous document", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });
    const oldRequests = Array.from({ length: 3 }, (_, index) => ({
      resourceType: () => "stylesheet",
      method: () => "GET",
      url: () => `https://example.test/old-${index}.css`,
      postData: () => null,
      headers: () => ({}),
    }));
    for (const request of oldRequests) page.emit("request", request);
    page.emit("framenavigated", page);
    for (const request of oldRequests) {
      page.emit("response", {
        request: () => request,
        url: request.url,
        status: () => 403,
        headers: () => ({}),
      });
    }

    await monitor.observe({
      page: page as never,
      phase: "AFTER",
      transition: 1,
      state: "NO_SLOTS" as never,
      capabilities: emptyCapabilities({ path: "/citar" }),
    });
    await monitor.close();
    const pageState = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "PAGE_STATE",
    );
    expect(pageState?.diagnostics).toMatchObject({ cssFailureCount: 0 });
  });

  test.each(["net::ERR_BLOCKED_BY_CLIENT", "net::ERR_FAILED"])(
    "records stylesheet transport failure %s without changing classification",
    async (failure) => {
      const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
      const page = new FakePage();
      const monitor = new JsonlPageChangeMonitor({
        outputDirectory,
        caseId: "case",
        runId: "run",
      });
      monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });

      for (let index = 0; index < 3; index += 1) {
        const request = {
          resourceType: () => "stylesheet",
          failure: () => ({ errorText: failure }),
          method: () => "GET",
          url: () => `https://example.test/style-${index}.css`,
          postData: () => null,
          headers: () => ({}),
        };
        page.emit("request", request);
        page.emit("requestfailed", request);
      }

      await monitor.observe({
        page: page as never,
        phase: "AFTER",
        transition: 1,
        state: "NO_SLOTS" as never,
        capabilities: emptyCapabilities({ path: "/citar" }),
      });
      await monitor.close();
      const pageState = (await readTimeline(outputDirectory)).find(
        (entry) => entry.event === "PAGE_STATE",
      );
      expect(pageState?.diagnostics).toMatchObject({
        cssFailureCount: 3,
        classification: "NO_SLOTS",
      });
    },
  );

  test("records repeated HTTP stylesheet errors without changing classification", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });

    for (let index = 0; index < 3; index += 1) {
      const request = {
        resourceType: () => "stylesheet",
        method: () => "GET",
        url: () => `https://example.test/style-${index}.css`,
        postData: () => null,
        headers: () => ({}),
      };
      page.emit("request", request);
      page.emit("response", {
        request: () => request,
        url: () => `https://example.test/style-${index}.css`,
        status: () => 403,
        headers: () => ({}),
      });
    }

    await monitor.observe({
      page: page as never,
      phase: "AFTER",
      transition: 1,
      state: "NO_SLOTS" as never,
      capabilities: emptyCapabilities({ path: "/citar" }),
    });
    await monitor.close();
    const pageState = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "PAGE_STATE",
    );
    expect(pageState?.diagnostics).toMatchObject({
      cssFailureCount: 3,
      classification: "NO_SLOTS",
    });
  });

  test("records readable console warning text and source location with its hash", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });

    page.emit("console", {
      type: () => "warning",
      text: () => "Appointment validation failed: session expired",
      location: () => ({
        url: "https://example.test/assets/app.js?token=secret",
        lineNumber: 42,
        columnNumber: 7,
      }),
    });
    await monitor.close();

    const record = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "CONSOLE",
    );
    expect(record).toMatchObject({
      level: "warning",
      source: {
        origin: "https://example.test",
        path: "/assets/app.js",
        lineNumber: 42,
        columnNumber: 7,
      },
    });
    expect(record).not.toHaveProperty("message");
    expect(record?.messageHash).toMatch(/^sha256:/);
  });

  test("records readable bounded page error details with its hash", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });
    const error = new Error(`Submission crashed ${"x".repeat(10_000)}`);
    error.stack = "Error: Submission crashed\n    at submit (https://example.test/app.js:9:3)";

    page.emit("pageerror", error);
    await monitor.close();

    const record = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "PAGE_ERROR",
    );
    expect(record).not.toHaveProperty("message");
    expect(record).not.toHaveProperty("stack");
    expect(record?.messageHash).toMatch(/^sha256:/);
  });

  test("captures the current page and latest network failure when an attempt fails", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-failure-snapshot",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });
    const request = {
      resourceType: () => "document",
      failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
      method: () => "POST",
      url: () => "https://example.test/icpplus/index.html?token=secret",
      postData: () => "secret-body",
      headers: () => ({}),
    };
    page.emit("request", request);
    page.emit("requestfailed", request);

    await monitor.observe({
      page: page as never,
      phase: "BEFORE",
      transition: 1,
      state: "PROVINCE" as never,
      capabilities: emptyCapabilities({ path: "/icpplus/index.html" }),
    });
    page.screenshotCount = 0;

    await monitor.recordFailure(Object.assign(new Error("navigation failed"), {
      code: "NAVIGATION_FAILED",
    }));
    await monitor.close();

    const failure = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "ATTEMPT_ERROR",
    );
    expect(page.screenshotCount).toBe(1);
    expect(failure).toMatchObject({
      errorCode: "NAVIGATION_FAILED",
      finalUrl: "/icpplus/index.html",
      networkFailure: {
        method: "POST",
        resourceType: "document",
        path: "/icpplus/index.html",
        failure: "net::ERR_TUNNEL_CONNECTION_FAILED",
      },
    });
    expect(failure?.screenshot).toMatch(/-screens\/000001-failure\.png$/);
  });

  test("orders page, filled and failure screenshots with one run-wide sequence", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-shared-screenshot-sequence",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });

    await monitor.observe({
      page: page as never,
      phase: "AFTER",
      transition: 9,
      state: "UNKNOWN_PAGE" as never,
      capabilities: emptyCapabilities({ path: "/office" }),
    });
    await monitor.captureFilled(page as never, "identity-filled");
    await monitor.recordFailure(new Error("later failure"));
    await monitor.close();

    const timeline = await readTimeline(outputDirectory);
    expect(timeline.find((entry) => entry.event === "PAGE_STATE")?.screenshot)
      .toMatch(/-screens\/000001-page-state-after\.png$/);
    expect(timeline.find((entry) => entry.event === "FILLED_SCREENSHOT")?.screenshot)
      .toMatch(/-screens\/000002-identity-filled\.png$/);
    expect(timeline.find((entry) => entry.event === "ATTEMPT_ERROR")?.screenshot)
      .toMatch(/-screens\/000003-failure\.png$/);
  });

  test("a filled screenshot failure never rejects the business flow", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    page.screenshotError = new Error("screenshot write failed");
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-filled-failure",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });

    await expect(monitor.captureFilled(page as never, "contact-filled"))
      .resolves.toBeUndefined();
    await monitor.close();
  });

  test("captures required evidence screenshots when verbose timeline persistence is off", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-required-evidence",
      persist: false,
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });

    await monitor.captureFilled(page as never, "slot-options-visible");
    await monitor.close();

    expect(page.screenshotCount).toBe(1);
    const manifest = (await readdir(outputDirectory)).find((name) =>
      name.endsWith(".evidence.jsonl")
    );
    expect(manifest).toBeDefined();
    expect(JSON.parse(await readFile(join(outputDirectory, manifest!), "utf8")))
      .toMatchObject({
        event: "REQUIRED_SCREENSHOT",
        label: "slot-options-visible",
        screenshot: expect.stringMatching(/-screens\/000001-slot-options-visible\.png$/),
      });
  });

  test("records a normal-mode required screenshot failure in the minimal manifest", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    page.screenshotError = new Error("screenshot write failed");
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-required-evidence-failure",
      persist: false,
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });

    await monitor.captureFilled(page as never, "office-options-expanded");
    await monitor.close();

    const manifest = (await readdir(outputDirectory)).find((name) =>
      name.endsWith(".evidence.jsonl")
    );
    expect(manifest).toBeDefined();
    expect(JSON.parse(await readFile(join(outputDirectory, manifest!), "utf8")))
      .toMatchObject({
        event: "REQUIRED_SCREENSHOT_FAILED",
        label: "office-options-expanded",
        error: expect.stringMatching(/^sha256:/),
      });
  });

  test("does not persist identity or contact screenshots in normal mode", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-private-fields",
      persist: false,
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });

    await monitor.captureFilled(page as never, "identity-filled");
    await monitor.captureFilled(page as never, "contact-filled");
    await monitor.close();

    expect(page.screenshotCount).toBe(0);
    expect((await readdir(outputDirectory)).filter((name) =>
      name.endsWith(".evidence.jsonl") || name.endsWith("-screens")
    )).toEqual([]);
  });

  test.each([
    "PROVINCE",
    "PROCEDURE",
    "INFORMATION",
    "ACCESS_BRANCH",
    "IDENTITY",
    "OPTIONS",
    "OFFICE",
    "CONTACT",
    "SLOT",
    "INTERACTION_GATE",
    "REVIEW",
  ])(
    "defers the %s screenshot until the form has been filled",
    async (state) => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-contact-screenshot",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });

    await monitor.observe({
      page: page as never,
      phase: "AFTER",
      transition: 2,
      state: state as never,
      capabilities: emptyCapabilities({ path: "/icpplustieb/acentrada" }),
    });
    await monitor.close();

    const pageState = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "PAGE_STATE",
    );
    expect(page.screenshotCount).toBe(0);
    expect(pageState).toMatchObject({
      state,
      screenshot: null,
      screenshotDeferredUntilFilled: true,
    });
    },
  );

  test("captures a failure screenshot after entering an IDENTITY state", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-sensitive-failure",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });
    await monitor.observe({
      page: page as never,
      phase: "AFTER",
      transition: 2,
      state: "IDENTITY" as never,
      capabilities: emptyCapabilities({ path: "/icpplustieb/acentrada" }),
    });
    page.screenshotCount = 0;
    page.screenshotOptions = [];

    await monitor.recordFailure(new Error("failed after applicant data was shown"));
    await monitor.close();

    const failure = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "ATTEMPT_ERROR",
    );
    expect(page.screenshotCount).toBe(1);
    expect(page.screenshotOptions).toEqual([
      expect.objectContaining({ fullPage: true, animations: "disabled" }),
    ]);
    expect(page.screenshotOptions[0]).not.toHaveProperty("mask");
    expect(failure?.screenshot).toMatch(/-screens\/000001-failure\.png$/);
  });

  test("does not save a failure screenshot when the page navigated after the safe observation", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-navigation-after-observation",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });
    await monitor.observe({
      page: page as never,
      phase: "BEFORE",
      transition: 1,
      state: "PROVINCE" as never,
      capabilities: emptyCapabilities({ path: "/icpplus/index.html" }),
    });
    page.screenshotCount = 0;
    page.currentUrl = "https://example.test/icpplustieb/acentrada?token=secret";

    await monitor.recordFailure(new Error("failure contains X1234567A token=secret"));
    await monitor.close();
    const failure = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "ATTEMPT_ERROR",
    );
    expect(page.screenshotCount).toBe(0);
    expect(failure?.screenshot).toBeNull();
    expect(JSON.stringify(failure)).not.toContain("X1234567A");
    expect(JSON.stringify(failure)).not.toContain("token=secret");
  });

  test("does not save a failure screenshot when same-url content changed after observation", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-same-url-sensitive-change",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });
    await monitor.observe({
      page: page as never,
      phase: "BEFORE",
      transition: 1,
      state: "PROVINCE" as never,
      capabilities: emptyCapabilities({ path: "/icpplus/index.html" }),
    });
    page.screenshotCount = 0;
    page.documentVersion = 1;

    await monitor.recordFailure(new Error("same URL now contains sensitive data"));
    await monitor.close();
    const failure = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "ATTEMPT_ERROR",
    );
    expect(page.screenshotCount).toBe(0);
    expect(failure?.screenshot).toBeNull();
  });

  test("does not attach a previous document network failure to a later attempt error", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run-stale-network-failure",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "PROXY" });
    const request = {
      resourceType: () => "script",
      failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
      method: () => "GET",
      url: () => "https://example.test/old.js",
      postData: () => null,
      headers: () => ({}),
    };
    page.emit("request", request);
    page.emit("requestfailed", request);
    page.emit("framenavigated", page);

    await monitor.recordFailure(new Error("later failure"));
    await monitor.close();
    const failure = (await readTimeline(outputDirectory)).find(
      (entry) => entry.event === "ATTEMPT_ERROR",
    );
    expect(failure?.networkFailure).toBeNull();
  });

  test("continues when a diagnostic screenshot cannot be saved", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const page = new FakePage();
    page.screenshotError = new Error("screenshot write failed");
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory,
      caseId: "case",
      runId: "run",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });

    await expect(monitor.observe({
      page: page as never,
      phase: "AFTER",
      transition: 1,
      state: "NO_SLOTS" as never,
      capabilities: emptyCapabilities({ path: "/citar" }),
    })).resolves.toBeUndefined();
    await expect(monitor.close()).resolves.toBeUndefined();
  });

  test("continues when timeline and console records cannot be written", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "cita-timeline-"));
    const blockingFile = join(workspace, "blocked");
    await writeFile(blockingFile, "not a directory");
    const page = new FakePage();
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory: join(blockingFile, "timeline"),
      caseId: "case",
      runId: "run",
    });
    monitor.start(page as never, { routeId: "route", routeKind: "DIRECT" });

    page.emit("console", {
      type: () => "warning",
      text: () => "diagnostic warning",
      location: () => ({ url: "", lineNumber: 0, columnNumber: 0 }),
    });

    await expect(monitor.close()).resolves.toBeUndefined();
  });
});
