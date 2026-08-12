import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import {
  DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
  launchHeadedChromium,
} from "../src/app/live-browser.js";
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
  createIsolatedLiveRunContext,
  waitBeforeLiveBrowserClose,
} from "../src/runtime/index.js";
import { applicantTargets, readLocalApplicants } from "../src/security/local-applicant-source.js";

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
let browser: Awaited<ReturnType<typeof launchHeadedChromium>> | null = null;
let session: Awaited<ReturnType<typeof createIsolatedLiveRunContext>> | null = null;
let finalCancellationClicked = false;
let exitCode = 0;
try {
  browser = await launchHeadedChromium();
  session = await createIsolatedLiveRunContext(
    browser,
    { caseId: bookingCase.caseId, runId },
    DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
    {
      closeDelayMs: LIVE_BROWSER_CLOSE_DELAY_MS,
      identityKey: applicantIdentityKey,
    },
  );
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
    session,
    bookingCase,
    runId,
    appointmentLocator,
  };
  const preparedProof = await cancellation.prepare(cancellationInput);
  const confirmedProof = await cancellation.confirmPrepared(
    cancellationInput,
    preparedProof,
  );
  finalCancellationClicked = confirmedProof.finalCancellationClicked;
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
    finalCancellationClicked,
    ...(diagnostics === undefined ? {} : { diagnostics }),
  }));
} finally {
  await session?.close().catch(() => undefined);
  if (browser !== null) {
    await waitBeforeLiveBrowserClose();
    await browser.close().catch(() => undefined);
  }
}
process.exitCode = exitCode;

function requiredAppointmentLocator(value: string | undefined): string {
  const normalized = value?.trim() ?? "";
  if (!/^[A-Za-z0-9-]{4,64}$/.test(normalized)) {
    throw new Error("appointment locator input is required");
  }
  return normalized;
}

async function safeCancellationDiagnostics(
  activeSession: Awaited<ReturnType<typeof createIsolatedLiveRunContext>> | null,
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
