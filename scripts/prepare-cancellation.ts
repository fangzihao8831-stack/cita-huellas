import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
  deriveProductionSubkeys,
  launchHeadedChrome,
} from "../src/app/index.js";
import {
  CancellationPreparationError,
  CancellationPreparer,
} from "../src/cancellation/index.js";
import { LiveAppointmentNavigator, PUBLIC_ENTRY_URL } from "../src/browser/index.js";
import { BookingCaseStatus } from "../src/domain/index.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
  createFreshRunContext,
} from "../src/runtime/index.js";
import { SqliteBookingCaseRepository } from "../src/storage/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1 | 2;
  readonly caseId: string | null;
  readonly cases?: readonly { readonly caseId: string }[];
  readonly bookingCaseKeyPath: string;
}

const localAppData = requiredEnvironment("LOCALAPPDATA");
const config = JSON.parse(
  await readFile(
    join(localAppData, "cita-huellas-assistant", "live", "run-config.json"),
    "utf8",
  ),
) as LiveRunConfig;
if (![1, 2].includes(config.schemaVersion)) throw new Error("live run config is invalid");
const selectedCaseId = process.env.CITA_CASE_ID ?? config.caseId ?? config.cases?.[0]?.caseId;
if (!selectedCaseId) throw new Error("live case is missing");

const masterKey = Buffer.from(
  (await readFile(config.bookingCaseKeyPath, "utf8")).trim(),
  "base64",
);
const keys = deriveProductionSubkeys(masterKey);
masterKey.fill(0);
const cases = new SqliteBookingCaseRepository(
  join(localAppData, "cita-huellas-assistant", "state.sqlite"),
  keys.state,
);
const bookingCase = await cases.get(selectedCaseId);
cases.close();
keys.state.fill(0);
keys.receipt.fill(0);
if (
  bookingCase === null ||
  bookingCase.status !== BookingCaseStatus.CONFIRMED ||
  bookingCase.confirmation === null
) {
  throw new Error("confirmed appointment is missing");
}

const runId = `cancel-prepare-${randomUUID()}`;
const keepBrowserOpen = process.env.CANCEL_KEEP_BROWSER_OPEN !== "0";
const browser = await launchHeadedChrome();
const session = await createFreshRunContext(
  browser,
  { caseId: bookingCase.caseId, runId },
  DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
);
let exitCode = 0;
try {
  const actions = new BrowserActionSequence({
    delayMs: LIVE_BROWSER_ACTION_DELAY_MS,
    jitterMs: LIVE_BROWSER_ACTION_JITTER_MS,
    initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS,
    targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS,
    targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  });
  const navigator = new LiveAppointmentNavigator({
    publicEntryUrl: PUBLIC_ENTRY_URL,
    actionSequence: actions,
    deadlineMs: 90_000,
    transitionDwellMs: 15_000,
    maxTransitions: 12,
  });
  const proof = await new CancellationPreparer({
    navigator,
    actionSequence: actions,
  }).prepare({
    session,
    bookingCase,
    runId,
    appointmentLocator: bookingCase.confirmation.confirmationId,
  });
  console.log(JSON.stringify({
    schemaVersion: 1,
    phase: "CANCELLATION_PREPARATION",
    ...proof,
    browserKeptOpen: keepBrowserOpen,
  }));
  if (keepBrowserOpen) await waitUntilBrowserCloses(browser);
} catch (error) {
  exitCode = 1;
  const diagnostics = process.env.CANCELLATION_DIAGNOSTICS === "1"
    ? await safeCancellationDiagnostics()
    : undefined;
  console.log(JSON.stringify({
    schemaVersion: 1,
    phase: "CANCELLATION_PREPARATION",
    outcome: "FAILED",
    reason: error instanceof CancellationPreparationError
      ? error.code
      : "INTERNAL_ERROR",
    finalCancellationClicked: false,
    ...(diagnostics === undefined ? {} : { diagnostics }),
  }));
} finally {
  await session.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
}
process.exitCode = exitCode;

async function waitUntilBrowserCloses(
  target: Awaited<ReturnType<typeof launchHeadedChrome>>,
): Promise<void> {
  if (!target.isConnected()) return;
  await new Promise<void>((resolve) => {
    target.once("disconnected", () => resolve());
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function safeCancellationDiagnostics(): Promise<unknown> {
  try {
    if (bookingCase === null) return { unavailable: true };
    const page = await session.page();
    let visibleText = await page.locator("body").innerText().catch(() => "");
    for (const value of [
      bookingCase.documentNumber,
      bookingCase.fullName,
      bookingCase.phone,
      bookingCase.email,
      bookingCase.confirmation?.confirmationId ?? "",
    ]) {
      if (value.trim() !== "") visibleText = visibleText.replaceAll(value, "[REDACTED]");
    }
    return {
      path: new URL(page.url()).pathname,
      headings: await page.locator("h1, h2, h3, legend").allTextContents(),
      visibleText: visibleText.replace(/\s+/g, " ").trim().slice(0, 2_000),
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
            buttonText:
              ["button", "submit"].includes(control.type)
                ? control.value || element.textContent?.trim() || ""
                : "",
            placeholder: control.placeholder ?? "",
            labels: Array.from(control.labels ?? []).map((label) =>
              (label.textContent ?? "").replace(/\s+/g, " ").trim()
            ),
          };
        }),
      ),
    };
  } catch {
    return { unavailable: true };
  }
}
