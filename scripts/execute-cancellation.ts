import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS, deriveProductionSubkeys, launchHeadedChrome } from "../src/app/index.js";
import { CancellationPreparationError, CancellationPreparer } from "../src/cancellation/index.js";
import { LiveAppointmentNavigator, PUBLIC_ENTRY_URL } from "../src/browser/index.js";
import { BookingCaseStatus } from "../src/domain/index.js";
import { BrowserActionSequence, LIVE_BROWSER_ACTION_DELAY_MS, LIVE_BROWSER_ACTION_JITTER_MS, LIVE_BROWSER_INITIAL_DWELL_MS, LIVE_BROWSER_TARGET_SETTLE_JITTER_MS, LIVE_BROWSER_TARGET_SETTLE_MS, createFreshRunContext } from "../src/runtime/index.js";
import { SqliteBookingCaseRepository } from "../src/storage/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1 | 2;
  readonly caseId: string | null;
  readonly cases?: readonly { readonly caseId: string }[];
  readonly bookingCaseKeyPath: string;
}

const localAppData = requiredEnvironment("LOCALAPPDATA");
const config = JSON.parse(await readFile(join(localAppData, "cita-huellas-assistant", "live", "run-config.json"), "utf8")) as LiveRunConfig;
if (![1, 2].includes(config.schemaVersion)) throw new Error("live run config is invalid");
const selectedCaseId = process.env.CITA_CASE_ID ?? config.caseId ?? config.cases?.[0]?.caseId;
if (!selectedCaseId) throw new Error("live case is missing");
const masterKey = Buffer.from((await readFile(config.bookingCaseKeyPath, "utf8")).trim(), "base64");
const keys = deriveProductionSubkeys(masterKey);
masterKey.fill(0);
const cases = new SqliteBookingCaseRepository(join(localAppData, "cita-huellas-assistant", "state.sqlite"), keys.state);
const bookingCase = await cases.get(selectedCaseId);
cases.close(); keys.state.fill(0); keys.receipt.fill(0);
if (bookingCase === null || bookingCase.status !== BookingCaseStatus.CONFIRMED || bookingCase.confirmation === null) {
  throw new Error("confirmed appointment is missing");
}

const runId = `cancel-execute-${randomUUID()}`;
const browser = await launchHeadedChrome();
const session = await createFreshRunContext(browser, { caseId: bookingCase.caseId, runId }, DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS);
let exitCode = 0;
try {
  const actions = new BrowserActionSequence({ delayMs: LIVE_BROWSER_ACTION_DELAY_MS, jitterMs: LIVE_BROWSER_ACTION_JITTER_MS, initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS, targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS, targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS });
  const navigator = new LiveAppointmentNavigator({ publicEntryUrl: PUBLIC_ENTRY_URL, actionSequence: actions, deadlineMs: 90_000, transitionDwellMs: 15_000, maxTransitions: 12 });
  const proof = await new CancellationPreparer({ navigator, actionSequence: actions }).confirm({ session, bookingCase, runId, appointmentLocator: bookingCase.confirmation.confirmationId });
  console.log(JSON.stringify({ schemaVersion: 1, phase: "CANCELLATION_EXECUTION", ...proof }));
} catch (error) {
  exitCode = 1;
  console.log(JSON.stringify({ schemaVersion: 1, phase: "CANCELLATION_EXECUTION", outcome: "FAILED", reason: error instanceof CancellationPreparationError ? error.code : "INTERNAL_ERROR", finalCancellationClicked: false }));
} finally {
  await session.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
}
process.exitCode = exitCode;

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
