import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS, deriveProductionSubkeys, launchHeadedChrome } from "../src/app/index.js";
import {
  CancellationPreparationError,
  CancellationPreparer,
  CancellationStateCoordinator,
  type CancellationExecutionProof,
  type CancellationStateTarget,
} from "../src/cancellation/index.js";
import { LiveAppointmentNavigator, PUBLIC_ENTRY_URL } from "../src/browser/index.js";
import { BookingCaseStatus, type BookingCase } from "../src/domain/index.js";
import { SqliteLeaseRepository } from "../src/lease/index.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_CLOSE_DELAY_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
  createFingerprintedRunContext,
  waitBeforeLiveBrowserClose,
} from "../src/runtime/index.js";
import { SqliteBookingCaseRepository } from "../src/storage/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1 | 2;
  readonly caseId: string | null;
  readonly cases?: readonly { readonly caseId: string }[];
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
}

const localAppData = requiredEnvironment("LOCALAPPDATA");
const config = JSON.parse(await readFile(join(localAppData, "cita-huellas-assistant", "live", "run-config.json"), "utf8")) as LiveRunConfig;
if (![1, 2].includes(config.schemaVersion)) throw new Error("live run config is invalid");
const configuredCaseIds = [...new Set([
  config.caseId,
  ...(config.cases ?? []).map(({ caseId }) => caseId),
].filter((caseId): caseId is string =>
  typeof caseId === "string" && caseId.trim() !== ""
))];
if (configuredCaseIds.length === 0) throw new Error("live case is missing");
const runId = `cancel-execute-${randomUUID()}`;
const masterKey = Buffer.from((await readFile(config.bookingCaseKeyPath, "utf8")).trim(), "base64");
const keys = deriveProductionSubkeys(masterKey);
masterKey.fill(0);
const stateDatabase = join(
  localAppData,
  "cita-huellas-assistant",
  "state.sqlite",
);
const cases = new SqliteBookingCaseRepository(stateDatabase, keys.state);
const leases = new SqliteLeaseRepository(stateDatabase);
const cancellationState = new CancellationStateCoordinator({ cases, leases });
let target: CancellationStateTarget | null = null;
let bookingCase: BookingCase | null = null;
let appointmentLocator = "";
let browser: Awaited<ReturnType<typeof launchHeadedChrome>> | null = null;
let session: Awaited<ReturnType<typeof createFingerprintedRunContext>> | null = null;
let confirmedProof: CancellationExecutionProof | null = null;
let exitCode = 0;
try {
  target = await cancellationState.acquire(configuredCaseIds, runId);
  bookingCase = target.bookingCase;
  appointmentLocator = bookingCase.confirmation!.confirmationId;
  browser = await launchHeadedChrome();
  session = await createFingerprintedRunContext(
    browser,
    { caseId: bookingCase.caseId, runId },
    DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
    { closeDelayMs: LIVE_BROWSER_CLOSE_DELAY_MS },
  );
  const actions = new BrowserActionSequence({ delayMs: LIVE_BROWSER_ACTION_DELAY_MS, jitterMs: LIVE_BROWSER_ACTION_JITTER_MS, initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS, targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS, targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS });
  const navigator = new LiveAppointmentNavigator({ publicEntryUrl: PUBLIC_ENTRY_URL, actionSequence: actions, deadlineMs: 90_000, transitionDwellMs: 15_000, maxTransitions: 12 });
  const cancellation = new CancellationPreparer({
    navigator,
    actionSequence: actions,
  });
  const cancellationInput = {
    session,
    bookingCase,
    runId,
    appointmentLocator,
  };
  const preparedProof = await cancellation.prepare(cancellationInput);
  if (bookingCase.status === BookingCaseStatus.CONFIRMED) {
    target = await cancellationState.prepare(target, preparedProof.observedAt);
  }
  confirmedProof = await cancellation.confirmPrepared(
    cancellationInput,
    preparedProof,
  );
  await cancellationState.confirm(target, confirmedProof.observedAt);
  console.log(JSON.stringify({
    schemaVersion: 1,
    phase: "CANCELLATION_EXECUTION",
    ...confirmedProof,
  }));
} catch (error) {
  exitCode = 1;
  const diagnostics = process.env.CANCELLATION_DIAGNOSTICS === "1"
    ? await safeCancellationDiagnostics(session)
    : undefined;
  console.log(JSON.stringify({
    schemaVersion: 1,
    phase: "CANCELLATION_EXECUTION",
    outcome: "FAILED",
    reason: error instanceof CancellationPreparationError
      ? error.code
      : "INTERNAL_ERROR",
    finalCancellationClicked: confirmedProof?.finalCancellationClicked ?? false,
    ...(diagnostics === undefined ? {} : { diagnostics }),
  }));
} finally {
  await session?.close().catch(() => undefined);
  if (browser !== null) {
    await waitBeforeLiveBrowserClose();
    await browser.close().catch(() => undefined);
  }
  if (target !== null) {
    await cancellationState.release(target).catch(() => undefined);
  }
  cases.close();
  leases.close();
  keys.state.fill(0);
  keys.receipt.fill(0);
}
process.exitCode = exitCode;

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function safeCancellationDiagnostics(
  activeSession: Awaited<ReturnType<typeof createFingerprintedRunContext>> | null,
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
      title: redactCancellationText(title),
      headings: headings.map(redactCancellationText),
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

function redactCancellationText(value: string): string {
  let redacted = value;
  for (const privateValue of [
    bookingCase?.documentNumber ?? "",
    bookingCase?.fullName ?? "",
    bookingCase?.phone ?? "",
    bookingCase?.email ?? "",
    appointmentLocator,
  ]) {
    if (privateValue.trim() !== "") {
      redacted = redacted.replaceAll(privateValue, "[REDACTED]");
    }
  }
  return redacted.replace(/\s+/g, " ").trim().slice(0, 300);
}
