import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Page, Request, Route } from "playwright";

import {
  LiveAppointmentNavigator,
  LiveNavigationError,
  PUBLIC_ENTRY_URL,
} from "../src/browser/index.js";
import { TomaDeHuellasAdapter } from "../src/adapters/index.js";
import { launchHeadedChrome } from "../src/app/index.js";
import { PageState, type BookingCase } from "../src/domain/index.js";
import { findEarliestSlot } from "../src/handlers/index.js";
import {
  discardVerification,
  verification,
  VerificationStorage,
} from "../src/interaction/index.js";
import { CapabilityExtractor, PageRecognizer } from "../src/recognition/index.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
  bindPreloadedRunContext,
  type BrowserActionTimingEvent,
  type FinalSubmitCommand,
} from "../src/runtime/index.js";
import { EncryptedJsonStore } from "../src/security/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
}

const inspectionHoldMs = configuredInspectionHold(
  process.env.CITA_LIVE_INSPECTION_HOLD_MS,
);
const keepBrowserOpen = process.env.CITA_LIVE_KEEP_BROWSER_OPEN === "1";
const exerciseAnyOfficeFlow = process.argv.includes("--any-office") ||
  process.argv.includes("--random-office") ||
  process.argv.includes("--to-captcha");
const continueToCaptcha = process.argv.includes("--to-captcha");
const verificationStorage = new VerificationStorage({
  workspaceRoot: process.cwd(),
});

const localAppData = requireEnvironment("LOCALAPPDATA");
const configPath = join(
  localAppData,
  "cita-huellas-assistant",
  "live",
  "run-config.json",
);
const config = JSON.parse(await readFile(configPath, "utf8")) as LiveRunConfig;
const key = Buffer.from(
  (await readFile(config.bookingCaseKeyPath, "utf8")).trim(),
  "base64",
);
const envelope = await new EncryptedJsonStore(key).read<{
  readonly cases: readonly BookingCase[];
}>(config.bookingCaseUri);
key.fill(0);
const matches = envelope.cases.filter(({ caseId }) => caseId === config.caseId);
if (matches.length !== 1) throw new Error("prepared live case is missing");

const browser = await launchHeadedChrome({
  initialUrl: PUBLIC_ENTRY_URL,
  preConnectDelayMs: 10_000,
});
const defaultContexts = browser.contexts();
if (defaultContexts.length !== 1 || defaultContexts[0]!.pages().length !== 1) {
  await browser.close().catch(() => undefined);
  throw new Error("LIVE_DEFAULT_CONTEXT_UNAVAILABLE");
}
const defaultContext = defaultContexts[0]!;
const session = await bindPreloadedRunContext(
  defaultContext,
  {
    caseId: config.caseId,
    runId: `live-navigation-${Date.now()}`,
  },
  defaultContext.pages()[0]!,
  PUBLIC_ENTRY_URL,
).catch(async (error: unknown) => {
  await browser.close().catch(() => undefined);
  throw error;
});
const actionTimingEvents: BrowserActionTimingEvent[] = [];
let procedureFormSnapshot: ProcedureFormSnapshot | null = null;
const navigationTrace: NavigationTraceEntry[] = [];
const navigationRequests = new Map<Request, number>();
const tracePage = await session.page();
tracePage.on("request", (request) => {
  if (!request.isNavigationRequest() || request.frame() !== tracePage.mainFrame()) return;
  const entry = navigationTraceEntry(request);
  navigationRequests.set(request, navigationTrace.push(entry) - 1);
});
tracePage.on("response", (response) => {
  const index = navigationRequests.get(response.request());
  if (index === undefined) return;
  navigationTrace[index]!.status = response.status();
});
try {
  const bookingCase: BookingCase = exerciseAnyOfficeFlow
    ? { ...structuredClone(matches[0]!), acceptableOffices: [] }
    : matches[0]!;
  const actions = new BrowserActionSequence({
    delayMs: LIVE_BROWSER_ACTION_DELAY_MS,
    jitterMs: LIVE_BROWSER_ACTION_JITTER_MS,
    initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS,
    targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS,
    targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
    onTimingEvent: (event) => actionTimingEvents.push(event),
  });
  const proof = await new LiveAppointmentNavigator({
    publicEntryUrl: PUBLIC_ENTRY_URL,
    actionSequence: actions,
    beforeProcedureSubmit: async (page, procedure) => {
      const chosen = await procedure.evaluate((element) => {
        const select = element as HTMLSelectElement;
        return {
          id: select.id,
          name: select.name,
          selectedIndex: select.selectedIndex,
        };
      });
      const controls = await page.locator("select").evaluateAll((elements) =>
        elements.map((element) => {
          const select = element as HTMLSelectElement;
          const selected = select.selectedOptions[0];
          const style = getComputedStyle(select);
          return {
            id: select.id,
            name: select.name,
            visible: select.getClientRects().length > 0 &&
              style.display !== "none" && style.visibility !== "hidden",
            disabled: select.disabled,
            selectedIndex: select.selectedIndex,
            selectedLabel: (selected?.textContent ?? "")
              .replace(/\s+/g, " ").trim().slice(0, 120),
            selectedValue: selected?.value ?? "",
            optionCount: select.options.length,
          };
        })
      );
      procedureFormSnapshot = {
        chosen,
        controls: controls.map(({ selectedValue, ...control }) => ({
          ...control,
          selectedValueClass: formValueClass(selectedValue),
        })),
      };
    },
  }).navigateToOptions({
    session,
    bookingCase,
    runId: session.binding.runId,
    preloadedEntry: true,
  });
  console.log(JSON.stringify({
    schemaVersion: 1,
    executable: true,
    finalState: proof.state,
    transitions: proof.transitions,
  }));
  if (exerciseAnyOfficeFlow) {
    let finalSubmitCalls = 0;
    let earliestSlotSelected = false;
    let verificationCaptured = false;
    let verificationPreviewOpened = false;
    let verificationStored = false;
    const adapter = new TomaDeHuellasAdapter({
      session,
      bookingCase,
      actionSequence: actions,
      finalSubmitDispatcher: {
        binding: {
          caseId: bookingCase.caseId,
          runId: session.binding.runId,
        },
        dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
          finalSubmitCalls += 1;
          throw new Error("DRY_RUN_FINAL_SUBMIT_FORBIDDEN");
        },
      },
      verification: async (page) => {
        const radios = page.getByRole("radio");
        if ((await radios.count()) > 0) {
          const slot = await findEarliestSlot(radios, bookingCase);
          await actions.performAt(
            page,
            slot,
            async () => {
              if (!(await slot.isChecked())) {
                await slot.click();
              }
              if (!(await slot.isChecked())) {
                throw new Error("earliest slot selection was not committed");
              }
            },
            "check",
          );
          earliestSlotSelected = true;
        }
        const result = await verification(page);
        verificationCaptured = result !== null;
        try {
          if (result) {
            verificationStored =
              (await verificationStorage.store(result)) !== null;
            await openVerificationPreview(page, result.image);
            verificationPreviewOpened = true;
          }
        } finally {
          discardVerification(result);
        }
      },
      stopAtAvailableSlot: !continueToCaptcha,
    });
    const result = await adapter.run({
      maxTransitions: 12,
      deadlineMs: 180_000,
      maxStateDwellMs: 30_000,
      maxNoProgress: 3,
    });
    if (finalSubmitCalls !== 0) throw new Error("DRY_RUN_SUBMIT_GUARD_FAILED");
    console.log(JSON.stringify({
      schemaVersion: 1,
      anyOffice: true,
      captchaReached: result.finalState === PageState.INTERACTION_GATE,
      contactAdvanced: ["contact-entered", "slot-selected"].includes(
        result.lastMarker ?? "",
      ),
      finalState: result.finalState,
      reason: result.reason ?? null,
      earliestSlotSelected,
      verificationCaptured,
      verificationPreviewOpened,
      verificationStored,
      submitted: false,
    }));
    if (
      continueToCaptcha &&
      result.finalState !== PageState.INTERACTION_GATE
    ) throw new Error(`CAPTCHA_NOT_REACHED:${result.finalState}`);
  }
} catch (error) {
  if (error instanceof LiveNavigationError && error.code === "NO_SLOTS") {
    console.log(JSON.stringify({
      schemaVersion: 1,
      executable: true,
      finalState: "NO_SLOTS",
    }));
    process.exitCode = 0;
  } else {
  let observedState = "UNOBSERVED";
  let observedPath = "UNOBSERVED";
  let observedCapabilities: string[] = [];
  let observedControls: Array<Record<string, string | boolean>> = [];
  let diagnosticImage: string | null = null;
  try {
    const page = await session.page();
    const capabilities = await new CapabilityExtractor().extract(page);
    observedState = new PageRecognizer().recognize(capabilities);
    observedPath = capabilities.path;
    observedCapabilities = Object.entries(capabilities.evidence)
      .filter(([, evidence]) => evidence.length > 0)
      .map(([name]) => name);
    observedControls = await page.locator(
      "button, input:not([type=hidden]), select, a[role=button]",
    ).evaluateAll((elements) => elements.slice(0, 50).map((element) => {
      const control = element as HTMLButtonElement | HTMLInputElement |
        HTMLSelectElement | HTMLAnchorElement;
      const style = getComputedStyle(control);
      return {
        tag: control.tagName.toLocaleLowerCase("en"),
        type: control.getAttribute("type") ?? "",
        name: control.getAttribute("name") ?? "",
        id: control.id,
        role: control.getAttribute("role") ?? "",
        text: (control.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
        visible: control.getClientRects().length > 0 &&
          style.display !== "none" && style.visibility !== "hidden",
        disabled: "disabled" in control && Boolean(control.disabled),
        selected: control instanceof HTMLSelectElement
          ? (control.selectedOptions[0]?.textContent ?? "")
            .replace(/\s+/g, " ").trim().slice(0, 80)
          : "",
      };
    }));
    if ([
      "/icpplus/index.html",
      "/icpplus/citar",
      "/icpplus/acinfo",
      "/icpplus/acvalidarentrada",
    ].includes(observedPath)) {
      diagnosticImage = join(
        tmpdir(),
        `cita-huellas-${observedPath.split("/").at(-1)}-debug.png`,
      );
      await (await session.page()).screenshot({ path: diagnosticImage, fullPage: true });
    }
  } catch {
    // Keep diagnostic output value-free when the page is between documents.
  }
  const category = error instanceof LiveNavigationError
    ? error.code
    : error instanceof Error
      ? `${error.name}:${error.message.split("\n", 1)[0]}`
      : "UNEXPECTED_ERROR";
  console.log(JSON.stringify({
    schemaVersion: 1,
    executable: false,
    reason: category,
    observedState,
    observedPath,
    observedCapabilities,
    observedControls,
    diagnosticImage,
  }));
  process.exitCode = 1;
  }
} finally {
  const timing = summarizeActionTiming(actionTimingEvents);
  console.log(JSON.stringify({
    schemaVersion: 1,
    actionTiming: timing,
  }));
  console.log(JSON.stringify({
    schemaVersion: 1,
    navigationTrace,
    contextCookieCount: await defaultContext.cookies()
      .then((cookies) => cookies.length)
      .catch(() => null),
    procedureFormSnapshot,
  }));
  if (!timing.verified) process.exitCode = 1;
  if (keepBrowserOpen) {
    console.log(JSON.stringify({
      schemaVersion: 1,
      inspection: "READY",
      hold: "UNTIL_PROCESS_STOPPED",
    }));
    await waitUntilStopped();
  } else if (inspectionHoldMs > 0) {
    console.log(JSON.stringify({
      schemaVersion: 1,
      inspection: "READY",
      holdMs: inspectionHoldMs,
    }));
    await new Promise<void>((resolve) => setTimeout(resolve, inspectionHoldMs));
  }
  await session.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
}

async function openVerificationPreview(
  sourcePage: Page,
  image: Buffer,
): Promise<void> {
  const context = sourcePage.context();
  const previewUrl = `http://verification.local/${Date.now()}.png`;
  const serveFromMemory = (route: Route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      body: image,
    });
  await context.route(previewUrl, serveFromMemory);
  const preview = await context.newPage();
  try {
    await preview.goto(previewUrl, { waitUntil: "load" });
    await preview.bringToFront();
  } catch (error) {
    await preview.close().catch(() => undefined);
    throw error;
  } finally {
    await context.unroute(previewUrl, serveFromMemory);
  }
}

interface NavigationTraceEntry {
  readonly method: string;
  readonly path: string;
  readonly contentType: string;
  readonly bodyBytes: number;
  readonly cookieCount: number;
  readonly refererPath: string;
  readonly fetchSite: string;
  readonly fields: readonly {
    readonly name: string;
    readonly count: number;
    readonly nonEmpty: boolean;
    readonly valueClasses: readonly string[];
  }[];
  status: number | null;
}

interface ProcedureFormSnapshot {
  readonly chosen: {
    readonly id: string;
    readonly name: string;
    readonly selectedIndex: number;
  };
  readonly controls: readonly {
    readonly id: string;
    readonly name: string;
    readonly visible: boolean;
    readonly disabled: boolean;
    readonly selectedIndex: number;
    readonly selectedLabel: string;
    readonly selectedValueClass: string;
    readonly optionCount: number;
  }[];
}

function navigationTraceEntry(request: Request): NavigationTraceEntry {
  const headers = request.headers();
  const contentType = (headers["content-type"] ?? "").split(";", 1)[0] ?? "";
  const fields = new Map<
    string,
    { count: number; nonEmpty: boolean; valueClasses: Set<string> }
  >();
  if (contentType === "application/x-www-form-urlencoded") {
    for (const [rawName, value] of new URLSearchParams(request.postData() ?? "")) {
      const name = rawName.replace(/[^A-Za-z0-9_[\].-]/g, "_").slice(0, 80);
      const current = fields.get(name) ?? {
        count: 0,
        nonEmpty: false,
        valueClasses: new Set<string>(),
      };
      current.valueClasses.add(formValueClass(value));
      fields.set(name, {
        count: current.count + 1,
        nonEmpty: current.nonEmpty || value.length > 0,
        valueClasses: current.valueClasses,
      });
    }
  }
  return {
    method: request.method(),
    path: diagnosticPath(request.url()),
    contentType,
    bodyBytes: Buffer.byteLength(request.postData() ?? "", "utf8"),
    cookieCount: (headers.cookie ?? "").split(";").filter((part) => part.trim()).length,
    refererPath: headers.referer ? diagnosticPath(headers.referer) : "NONE",
    fetchSite: (headers["sec-fetch-site"] ?? "").slice(0, 20),
    fields: [...fields].slice(0, 50).map(([name, shape]) => ({
      name,
      count: shape.count,
      nonEmpty: shape.nonEmpty,
      valueClasses: [...shape.valueClasses].sort(),
    })),
    status: null,
  };
}

function diagnosticPath(rawUrl: string): string {
  try {
    const path = new URL(rawUrl).pathname
      .replace(/;[^/]+/g, "")
      .toLocaleLowerCase("en");
    return /^\/icpplus\/(?:[a-z]+|index\.html)$/.test(path)
      ? path
      : "OTHER";
  } catch {
    return "OTHER";
  }
}

function formValueClass(value: string): string {
  if (value.length === 0) return "EMPTY";
  if (/^(?:-1|0|null|undefined)$/i.test(value)) return "SENTINEL";
  if (/^[1-9][0-9]*$/.test(value)) return "POSITIVE_INTEGER";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return "UUID";
  }
  return "OPAQUE";
}

function summarizeActionTiming(events: readonly BrowserActionTimingEvent[]) {
  const started = new Map<number, BrowserActionTimingEvent>();
  const completed = new Map<number, BrowserActionTimingEvent>();
  const delayed = new Map<number, BrowserActionTimingEvent>();
  const kinds: Partial<Record<BrowserActionTimingEvent["kind"], number>> = {};
  for (const event of events) {
    if (event.phase === "STARTED") {
      started.set(event.sequence, event);
      kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
    } else if (event.phase === "ACTION_COMPLETED") {
      completed.set(event.sequence, event);
    } else {
      delayed.set(event.sequence, event);
    }
  }
  const delays = [...completed].flatMap(([sequence, event]) => {
    const end = delayed.get(sequence);
    return end?.pauseReason === "AFTER_SUCCESS" ? [end.at - event.at] : [];
  });
  const minimumDelayMs = delays.length === 0 ? null : Math.floor(Math.min(...delays));
  const orderedStarts = [...started].sort(([left], [right]) => left - right);
  const steps = orderedStarts.map(([sequence, start], index) => {
    const completion = completed.get(sequence);
    const delayEnd = delayed.get(sequence);
    const nextStart = orderedStarts[index + 1]?.[1];
    return {
      sequence,
      kind: start.kind,
      outcome: completion?.outcome ?? "PENDING",
      actionDurationMs: completion
        ? Math.floor(completion.at - start.at)
        : null,
      postDelayMs: completion && delayEnd
        ? Math.floor(delayEnd.at - completion.at)
        : null,
      scheduledPauseMs: delayEnd?.pauseMs ?? null,
      pauseReason: delayEnd?.pauseReason ?? null,
      nextActionStartedAfterMs: completion && nextStart
        ? Math.floor(nextStart.at - completion.at)
        : null,
    };
  });
  return {
    verified:
      completed.size > 0 &&
      started.size === completed.size &&
      completed.size === delayed.size &&
      [...delayed].every(([sequence, end]) => {
        const completion = completed.get(sequence);
        if (!completion) return false;
        const measuredPauseMs = end.at - completion.at;
        if (end.pauseReason === "AFTER_SUCCESS") {
          return end.outcome === "SUCCEEDED" &&
            end.pauseMs !== null &&
            end.pauseMs >= LIVE_BROWSER_ACTION_DELAY_MS &&
            measuredPauseMs >= end.pauseMs;
        }
        if (end.pauseReason === "DESTINATION_HANDOFF") {
          return end.outcome === "SUCCEEDED" && end.pauseMs === 0;
        }
        if (end.pauseReason === "ACTION_FAILED") {
          return end.outcome === "FAILED" && end.pauseMs === 0;
        }
        return false;
      }),
    actionCount: completed.size,
    minimumDelayMs,
    requiredDelayMs: LIVE_BROWSER_ACTION_DELAY_MS,
    destinationHandoffCount: [...delayed.values()].filter(
      ({ pauseReason }) => pauseReason === "DESTINATION_HANDOFF",
    ).length,
    kinds,
    steps,
  };
}

function configuredInspectionHold(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 0;
  const milliseconds = Number(value);
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 1_000 ||
    milliseconds > 600_000
  ) throw new Error("CITA_LIVE_INSPECTION_HOLD_MS is invalid");
  return milliseconds;
}

function waitUntilStopped(): Promise<void> {
  return new Promise((resolve) => {
    const keepAlive = setInterval(() => undefined, 60_000);
    const release = (): void => {
      clearInterval(keepAlive);
      process.off("SIGINT", release);
      process.off("SIGTERM", release);
      resolve();
    };
    process.once("SIGINT", release);
    process.once("SIGTERM", release);
  });
}

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
