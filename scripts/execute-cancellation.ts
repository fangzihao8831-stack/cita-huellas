import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  openLiveBrowserRuntime,
} from "../src/app/live-browser.js";
import { latestLiveBrowserRetention } from "../src/app/live-browser-retention.js";
import {
  createLiveNetworkRoutes,
  liveNetworkModeIncludesDirect,
  liveNetworkModeUsesProxy,
  parseLiveNetworkMode,
  type LiveNetworkMode,
  type LiveNetworkRoute,
} from "../src/network/live-network-route.js";
import { loadUnifiedSettings } from "../src/config/unified-settings.js";
import { resolveProcedureChoice } from "../src/config/procedure-options.js";
import {
  CancellationPreparationError,
  CancellationPreparer,
} from "../src/cancellation/cancellation-preparer.js";
import {
  ICPPLUS_ENTRY_URL,
  LiveAppointmentNavigator,
  PUBLIC_ENTRY_URL,
} from "../src/browser/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  createBookingCase,
  type BookingCase,
} from "../src/domain/index.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_CLOSE_DELAY_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
} from "../src/runtime/index.js";
import type { RunBoundBrowserContext } from "../src/runtime/run-browser-context.js";
import { applicantTargets, readLocalApplicants } from "../src/security/local-applicant-source.js";

export type CancellationRuntimeHandle = Awaited<ReturnType<typeof openLiveBrowserRuntime>>;

/**
 * Runs the cancellation operation with the same runtime owner that opened the
 * AdsPower profile. A failed close is a failed CLI run and is retained for the
 * existing pending-cleanup retry queue instead of being swallowed.
 */
export async function runCancellationWithRuntime<Result>(
  openRuntime: () => Promise<CancellationRuntimeHandle>,
  run: (session: RunBoundBrowserContext) => Promise<Result>,
  retainPending: (
    runtime: CancellationRuntimeHandle["runtime"],
  ) => Promise<void> = (runtime) => latestLiveBrowserRetention.adoptPending(runtime),
  collectDiagnostics?: (session: RunBoundBrowserContext) => Promise<void>,
): Promise<Result> {
  let opened: CancellationRuntimeHandle | null = null;
  let result!: Result;
  let operationError: unknown;
  try {
    opened = await openRuntime();
    result = await run(opened.session);
  } catch (error) {
    operationError = error;
  }

  if (opened !== null) {
    if (operationError !== undefined && collectDiagnostics !== undefined) {
      try {
        await collectDiagnostics(opened.session);
      } catch {
        // Diagnostics are best effort and must not replace the business error.
      }
    }
    try {
      await opened.runtime.close();
    } catch (closeError) {
      try {
        await retainPending(opened.runtime);
      } catch (retentionError) {
        const errors = operationError === undefined
          ? [closeError, retentionError]
          : [operationError, closeError, retentionError];
        throw new AggregateError(
          errors,
          "CANCELLATION_RUNTIME_CLEANUP_FAILED",
          { cause: closeError },
        );
      }
      if (operationError !== undefined) {
        throw new AggregateError(
          [operationError, closeError],
          "CANCELLATION_RUNTIME_CLOSE_FAILED",
          { cause: operationError },
        );
      }
      throw closeError;
    }
  }
  if (operationError !== undefined) throw operationError;
  return result;
}

async function main(): Promise<number> {
  loadWorkspaceEnvironment(resolve(process.cwd(), ".env"));

  const appointmentLocator = requiredAppointmentLocator(
    process.env.CITA_CANCELLATION_LOCATOR,
  );
  const applicants = (await readLocalApplicants(
    resolve(process.cwd(), "applicant.local.json"),
  )).applicants;
  const requestedApplicantId = process.env.CITA_CANCELLATION_APPLICANT_ID?.trim();
  const matchingApplicants = requestedApplicantId
    ? applicants.filter(({ id }) => id === requestedApplicantId)
    : applicants;
  if (matchingApplicants.length !== 1) {
    throw new Error(requestedApplicantId
      ? "cancellation applicant was not found or was duplicated"
      : "cancellation requires CITA_CANCELLATION_APPLICANT_ID when multiple applicants are configured");
  }
  const applicant = matchingApplicants[0]!;
  const target = applicantTargets(applicant)[0];
  if (target === undefined) throw new Error("cancellation target is missing");
  const runId = `cancel-execute-${randomUUID()}`;
  const applicantIdentityKey = createHash("sha256")
    .update(applicant.id, "utf8")
    .digest("hex");
  const bookingCase: BookingCase = createBookingCase({
    caseId: `cancel-${applicantIdentityKey}`,
    documentType: applicant.documentType,
    documentNumber: applicant.documentNumber,
    fullName: applicant.fullName,
    nationality: applicant.nationality,
    phone: applicant.phone,
    email: applicant.email,
    provincePreference: target.province,
    procedure: resolveProcedureChoice(applicant.procedure),
    acceptableOffices: target.acceptableOffices,
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: new Date().toISOString(),
  });
  let session: RunBoundBrowserContext | null = null;
  let finalCancellationClicked = false;
  let diagnostics: unknown;
  const diagnosticsEnabled = process.env.CANCELLATION_DIAGNOSTICS === "1";
  let exitCode = 0;
  try {
    const settings = await loadUnifiedSettings(process.cwd());
    const route = await resolveCancellationRoute(
      parseLiveNetworkMode(settings.network.mode),
    );
    const confirmedProof = await runCancellationWithRuntime(
      async () => {
        const opened = await openLiveBrowserRuntime({
          route,
          environment: process.env,
          profileSettings: {
            headless: settings.profiles.headless ?? false,
            maxProfiles: settings.profiles.maxProfiles,
            protectedIds: settings.profiles.protectedIds,
            ...(settings.profiles.browserSystems === undefined
              ? {}
              : { browserSystems: settings.profiles.browserSystems }),
            onExitIpChange: "switch-profile",
          },
          binding: { caseId: bookingCase.caseId, runId },
          identityKey: applicantIdentityKey,
          contextOptions: {},
          closeOptions: { closeDelayMs: LIVE_BROWSER_CLOSE_DELAY_MS },
        });
        session = opened.session;
        return opened;
      },
      async (activeSession) => {
        session = activeSession;
        const actions = new BrowserActionSequence({ delayMs: LIVE_BROWSER_ACTION_DELAY_MS, jitterMs: LIVE_BROWSER_ACTION_JITTER_MS, initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS, targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS, targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS });
        const navigator = new LiveAppointmentNavigator({ publicEntryUrl: PUBLIC_ENTRY_URL, procedureEntryUrl: ICPPLUS_ENTRY_URL, actionSequence: actions, deadlineMs: 90_000, transitionDwellMs: 15_000, maxTransitions: 12 });
        const cancellation = new CancellationPreparer({
          navigator,
          actionSequence: actions,
          onFinalCancellationClicked: () => {
            finalCancellationClicked = true;
          },
        });
        const cancellationInput = {
          session: activeSession,
          bookingCase,
          runId,
          appointmentLocator,
        };
        const preparedProof = await cancellation.prepare(cancellationInput);
        return cancellation.confirmPrepared(cancellationInput, preparedProof);
      },
      undefined,
      diagnosticsEnabled
        ? async (activeSession) => {
            diagnostics = await safeCancellationDiagnostics(
              activeSession,
              bookingCase,
              appointmentLocator,
            );
          }
        : undefined,
    );
    finalCancellationClicked = confirmedProof.finalCancellationClicked;
    console.log(JSON.stringify({
      schemaVersion: 1,
      phase: "CANCELLATION_EXECUTION",
      ...confirmedProof,
    }));
  } catch (error) {
    exitCode = 1;
    const failureDiagnostics = diagnosticsEnabled
      ? diagnostics ?? { unavailable: true }
      : undefined;
    console.log(JSON.stringify({
      schemaVersion: 1,
      phase: "CANCELLATION_EXECUTION",
      outcome: "FAILED",
      reason: error instanceof CancellationPreparationError
        ? error.code
        : "INTERNAL_ERROR",
      finalCancellationClicked,
      ...(failureDiagnostics === undefined
        ? {}
        : { diagnostics: failureDiagnostics }),
    }));
  }
  return exitCode;
}

function requiredAppointmentLocator(value: string | undefined): string {
  const normalized = value?.trim() ?? "";
  if (!/^[A-Za-z0-9-]{4,64}$/.test(normalized)) {
    throw new Error("appointment locator input is required");
  }
  return normalized;
}

async function safeCancellationDiagnostics(
  activeSession: RunBoundBrowserContext | null,
  bookingCase: BookingCase,
  appointmentLocator: string,
): Promise<unknown> {
  try {
    if (activeSession === null) return { unavailable: true };
    const page = await activeSession.page();
    const title = await page.title().catch(() => "");
    const headings = await page.locator("h1, h2, h3, legend")
      .allTextContents()
      .catch(() => []);
    const body = await page.locator("body").innerText().catch(() => "");
    return {
      path: new URL(page.url()).pathname,
      title: redactCancellationText(title, bookingCase, appointmentLocator),
      headings: headings.map((heading) =>
        redactCancellationText(heading, bookingCase, appointmentLocator)),
      status: {
        hasCancellationWord: /\b(?:anul|cancel)\w*/i.test(body),
        hasSuccessMarker: /(?:cita\s+(?:anulad|cancelad)|anulaci[oó]n.*(?:realizada|correcta|confirmada)|se\s+ha\s+anulad)/i
          .test(body),
      },
      controls: await page.locator(
        "input:not([type=hidden]), select, textarea, button",
      ).evaluateAll((elements) =>
        elements.map((element) => {
          const control = element as HTMLInputElement;
          return {
            tag: element.tagName.toLocaleLowerCase("en"),
            type: control.type ?? "",
            id: element.id,
            name: control.name ?? "",
            action:
              ["button", "submit"].includes(control.type)
                ? control.value || element.textContent?.trim() || ""
                : "",
            required: control.required ?? false,
          };
        }),
      ),
    };
  } catch {
    return { unavailable: true };
  }
}

async function resolveCancellationRoute(
  networkMode: LiveNetworkMode,
): Promise<LiveNetworkRoute> {
  const proxyFile = resolve(process.cwd(), "proxies.local.txt");
  const proxyContents = liveNetworkModeUsesProxy(networkMode)
    ? await readFile(proxyFile, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      })
    : "";
  const proxies = proxyContents.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const routes = createLiveNetworkRoutes(proxies, {
    includeDirect: liveNetworkModeIncludesDirect(networkMode),
  });
  const requestedId = process.env.CITA_CANCELLATION_ROUTE_ID?.trim();
  if (requestedId !== undefined && requestedId !== "") {
    const requested = routes.find(({ id }) => id === requestedId);
    if (requested === undefined) throw new Error("CANCELLATION_ROUTE_NOT_FOUND");
    return requested;
  }
  return routes[0]!;
}

function loadWorkspaceEnvironment(path: string): void {
  try {
    process.loadEnvFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function redactCancellationText(
  value: string,
  bookingCase: BookingCase,
  appointmentLocator: string,
): string {
  let redacted = value;
  for (const privateValue of [
    bookingCase.documentNumber,
    bookingCase.fullName,
    bookingCase.phone,
    bookingCase.email,
    appointmentLocator,
  ]) {
    if (privateValue.trim() !== "") {
      redacted = redacted.replaceAll(privateValue, "[REDACTED]");
    }
  }
  return redacted.replace(/\s+/g, " ").trim().slice(0, 300);
}

function isMainModule(): boolean {
  const entryPoint = process.argv[1];
  return entryPoint !== undefined &&
    resolve(fileURLToPath(import.meta.url)) === resolve(entryPoint);
}

if (isMainModule()) {
  process.exitCode = await main();
}
