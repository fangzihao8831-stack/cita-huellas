import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { Page } from "playwright";

import { TomaDeHuellasAdapter } from "../src/adapters/index.js";
import { launchHeadedChrome } from "../src/app/index.js";
import {
  createMaximizedPage,
  createRandomizedLiveBrowserContext,
  createStableLiveBrowserContextOptions,
  LiveAppointmentNavigator,
  LiveNavigationError,
  PUBLIC_ENTRY_URL,
} from "../src/browser/index.js";
import { PageState, RunOutcome, type BookingCase } from "../src/domain/index.js";
import {
  JsonlPageChangeMonitor,
  type PageChangeObservation,
} from "../src/observability/index.js";
import { CapabilityExtractor, PageRecognizer, normalizeText } from "../src/recognition/index.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
  createFreshRunContext,
} from "../src/runtime/index.js";
import type { FinalSubmitCommand } from "../src/runtime/index.js";
import { EncryptedJsonStore } from "../src/security/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
}

interface ProvinceOption {
  readonly value: string;
  readonly label: string;
}

interface ProvinceResult {
  readonly province: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly outcome: string;
  readonly deepestState: string;
  readonly path: string;
  readonly expectedStop: boolean;
  readonly navigationAttempts: number;
  readonly submitted: false;
  readonly evidenceFile: string | null;
  readonly availabilityFoundAt: string | null;
}

interface CommandLineSelection {
  readonly provinceLabels: string[] | null;
  readonly randomCount: number | null;
}

const selection = parseSelection(process.argv.slice(2));
const requestedProvinceLabels = selection.provinceLabels;
const COUNT = requestedProvinceLabels?.length ?? selection.randomCount ?? 5;
const MAX_CANDIDATES = requestedProvinceLabels === null ? 12 : COUNT;
const NAVIGATION_ATTEMPTS = configuredNavigationAttempts(
  process.env.CITA_NAVIGATION_ATTEMPTS,
);
const ENTRY_SETTLE_MS = 2_000;
const RETRY_DELAY_MS = configuredRetryDelay(process.env.CITA_RETRY_DELAY_MS);
const BETWEEN_PROVINCES_MS = 0;
const BROWSER_CLOSE_DELAY_MS = 500;
const RETRYABLE_NAVIGATION_CODES = new Set([
  "NAVIGATION_FAILED",
  "DEADLINE_EXCEEDED",
  "DWELL_EXCEEDED",
  "NO_PROGRESS",
  "POSTCONDITION_FAILED",
]);

function configuredRetryDelay(value: string | undefined): number {
  if (value === undefined) return 60_000;
  const milliseconds = Number(value);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 1_000 || milliseconds > 300_000) {
    throw new Error("INVALID_RETRY_DELAY");
  }
  return milliseconds;
}
const localAppData = requireEnvironment("LOCALAPPDATA");
const configPath = join(
  localAppData,
  "cita-huellas-assistant",
  "live",
  "run-config.json",
);
const reportDirectory = resolve(process.cwd(), "reports", "random-province-checks");
const pageChangeDirectory = resolve(process.cwd(), "reports", "page-changes");
const evidenceDirectory = join(
  localAppData,
  "cita-huellas-assistant",
  "evidence",
  "random-province-checks",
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
if (matches.length !== 1) throw new Error("PREPARED_LIVE_CASE_MISSING");
const sourceCase = matches[0]!;

await mkdir(reportDirectory, { recursive: true });
await mkdir(pageChangeDirectory, { recursive: true });
await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });

const browser = await launchHeadedChrome();
const runStamp = new Date().toISOString().replace(/[.:]/g, "-");
const results: ProvinceResult[] = [];
let entryOutcome: string | null = null;
const anchorContext = await createRandomizedLiveBrowserContext(
  browser,
  createStableLiveBrowserContextOptions({
    serviceWorkers: "block",
  }),
);
try {
  const anchorPage = await createMaximizedPage(anchorContext);
  const discovered = await discoverProvinces(anchorPage).catch(() => []);
  const available = requestedProvinceLabels === null
    ? discovered.filter(({ label }) => normalizeText(label) !== "asturias")
    : discovered;
  const candidates = requestedProvinceLabels === null
    ? shuffled(available).slice(0, MAX_CANDIDATES)
    : requestedProvinceLabels.flatMap((requested) => {
        const match = available.find(({ label }) =>
          normalizeText(label) === normalizeText(requested)
        );
        return match ? [match] : [];
      });
  if (discovered.length === 0) entryOutcome = "ENTRY_UNREACHABLE_OR_CHANGED";
  else if (candidates.length < COUNT) entryOutcome = "REQUESTED_PROVINCE_MISSING";
  if (entryOutcome === null) await anchorPage.waitForTimeout(ENTRY_SETTLE_MS);

  for (
    let index = 0;
    entryOutcome === null &&
      index < candidates.length &&
      results.filter(({ expectedStop }) => expectedStop).length < COUNT;
    index += 1
  ) {
    const province = candidates[index]!;
    const startedAt = new Date().toISOString();
    const runId = `random-province-${runStamp}-${index + 1}`;
    const bookingCase: BookingCase = {
      ...structuredClone(sourceCase),
      provincePreference: province.label,
      acceptableOffices: [],
      acceptableDates: [],
      acceptableTimeRanges: [],
      // This is a navigation-only compatibility check. A changed province is
      // never allowed to inherit the Asturias final-submit authorization.
      authorizationRecord: null,
    };
    const session = await createFreshRunContext(browser, {
      caseId: bookingCase.caseId,
      runId,
    });
    let dispatchCalls = 0;
    let outcome = "UNRECOGNIZED";
    let expectedStop = false;
    let deepestState: string = PageState.UNKNOWN_PAGE;
    let path = "/";
    let evidenceFile: string | null = null;
    let availabilityFoundAt: string | null = null;
    let navigationAttempts = 0;
    try {
      const page = await session.page();
      const pageChangeMonitor = new JsonlPageChangeMonitor({
        outputDirectory: pageChangeDirectory,
        caseId: bookingCase.caseId,
        runId,
      });
      const pageChangeObserver = {
        observe: async (input: PageChangeObservation): Promise<void> => {
          if (input.state === PageState.SLOT && availabilityFoundAt === null) {
            availabilityFoundAt = new Date().toISOString();
          }
          await pageChangeMonitor.observe(input);
        },
      };
      const actionSequence = new BrowserActionSequence({
        delayMs: LIVE_BROWSER_ACTION_DELAY_MS,
        jitterMs: LIVE_BROWSER_ACTION_JITTER_MS,
        initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS,
        targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS,
        targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
      });
      const navigator = new LiveAppointmentNavigator({
        publicEntryUrl: PUBLIC_ENTRY_URL,
        actionSequence,
        deadlineMs: 180_000,
        transitionDwellMs: 20_000,
        maxTransitions: 64,
        maxNoProgressPolls: 300,
        pageChangeObserver,
      });
      try {
        for (let attempt = 1; attempt <= NAVIGATION_ATTEMPTS; attempt += 1) {
          navigationAttempts = attempt;
          try {
            await navigator.navigateToOptions({ session, bookingCase, runId });
            break;
          } catch (error) {
            const retryable = error instanceof LiveNavigationError &&
              RETRYABLE_NAVIGATION_CODES.has(error.code);
            if (!retryable || attempt === NAVIGATION_ATTEMPTS) throw error;
            await page.waitForTimeout(RETRY_DELAY_MS);
          }
        }
        const adapter = new TomaDeHuellasAdapter({
          session,
          bookingCase,
          actionSequence,
          finalSubmitDispatcher: {
            binding: { caseId: bookingCase.caseId, runId },
            dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
              dispatchCalls += 1;
              throw new Error("DRY_RUN_FINAL_SUBMIT_FORBIDDEN");
            },
          },
          pageChangeObserver,
          stopAtAvailableSlot: process.env.CITA_STOP_ON_AVAILABILITY === "1",
        });
        const adapterResult = await adapter.run({
          maxTransitions: 20,
          deadlineMs: 120_000,
          maxStateDwellMs: 30_000,
          maxNoProgress: 3,
        });
        deepestState = adapterResult.finalState;
        if (adapterResult.finalState === PageState.SLOT) {
          availabilityFoundAt ??= new Date().toISOString();
          outcome = "AVAILABILITY_FOUND_DRY_RUN_STOP";
          expectedStop = true;
        } else if (
          adapterResult.finalState === PageState.INTERACTION_GATE ||
          adapterResult.finalState === PageState.INTERACTION_REQUIRED
        ) {
          outcome = "CAPTCHA_OR_INTERACTION_REACHED";
          expectedStop = true;
        } else if (adapterResult.finalState === PageState.NO_SLOTS) {
          outcome = "NO_SLOTS";
          expectedStop = true;
        } else if (adapterResult.finalState === PageState.REVIEW) {
          availabilityFoundAt ??= new Date().toISOString();
          outcome = "FINAL_REVIEW_REACHED_DRY_RUN_STOP";
          expectedStop = true;
        } else if (
          adapterResult.finalState === PageState.SITE_ERROR ||
          adapterResult.finalState === PageState.BLOCKED ||
          adapterResult.outcome === RunOutcome.RETRY_SCHEDULED ||
          adapterResult.outcome === RunOutcome.BLOCKED
        ) {
          outcome = "ROUTE_RETRY_REQUIRED";
        } else {
          outcome = `ADAPTER_${adapterResult.outcome}`;
        }
      } catch (error) {
        if (error instanceof LiveNavigationError) {
          outcome = error.code;
          expectedStop = ["NO_SLOTS", "INTERACTION_REQUIRED"].includes(error.code);
        } else {
          outcome = "NAVIGATION_OR_PAGE_CHANGED";
        }
      }

      const observed = await observe(page);
      if (observed.state === PageState.SLOT && availabilityFoundAt === null) {
        availabilityFoundAt = new Date().toISOString();
      }
      if (
        deepestState === PageState.UNKNOWN_PAGE ||
        observed.state !== PageState.UNKNOWN_PAGE
      ) deepestState = observed.state;
      path = observed.path;
      evidenceFile = await captureMaskedEvidence(
        page,
        bookingCase,
        province,
        `${runStamp}-${index + 1}`,
      );
    } finally {
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, BROWSER_CLOSE_DELAY_MS)
      );
      await session.close().catch(() => undefined);
    }
    if (dispatchCalls !== 0) throw new Error("DRY_RUN_SUBMIT_GUARD_FAILED");
    results.push({
      province: province.label,
      startedAt,
      finishedAt: new Date().toISOString(),
      outcome,
      deepestState,
      path,
      expectedStop,
      navigationAttempts,
      submitted: false,
      evidenceFile,
      availabilityFoundAt,
    });

    if (
      index + 1 < candidates.length &&
      results.filter(({ expectedStop: passed }) => passed).length < COUNT
    ) {
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, BETWEEN_PROVINCES_MS)
      );
    }
  }
} finally {
  await anchorContext.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
}

const reportPath = resolve(reportDirectory, `province-check-${COUNT}-${runStamp}.json`);
const passed = results.filter(({ expectedStop }) => expectedStop);
const technicalFailures = results.filter(({ expectedStop, outcome }) =>
  !expectedStop && outcome !== "PROCEDURE_UNAVAILABLE"
);
const allExpected = entryOutcome === null &&
  passed.length === COUNT && technicalFailures.length === 0;
const availabilityFoundAt = results
  .map((result) => result.availabilityFoundAt)
  .find((value): value is string => value !== null) ?? null;
await writeFile(
  reportPath,
  JSON.stringify({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    requestedCount: COUNT,
    selectionMode: requestedProvinceLabels === null ? "RANDOM" : "EXPLICIT_RETRY",
    attemptedCount: results.length,
    passedCount: passed.length,
    entryOutcome,
    finalSubmitAllowed: false,
    allExpected,
    results,
  }, null, 2),
  "utf8",
);
console.log(JSON.stringify({
  schemaVersion: 1,
  tested: passed.length,
  attempted: results.length,
  allExpected,
  submitted: false,
  entryOutcome,
  availabilityFoundAt,
  results: passed.map(({ province, outcome, deepestState, availabilityFoundAt }) => ({
    province,
    outcome,
    deepestState,
    availabilityFoundAt,
  })),
  skipped: results
    .filter(({ expectedStop }) => !expectedStop)
    .map(({ province, outcome }) => ({ province, outcome })),
  reportPath,
}));
if (!allExpected) process.exitCode = 1;

async function discoverProvinces(page: Page): Promise<ProvinceOption[]> {
    const province = page.getByLabel(/PROVINCIAS DISPONIBLES/i);
    for (let attempt = 0; attempt < NAVIGATION_ATTEMPTS; attempt += 1) {
      try {
        await page.goto(PUBLIC_ENTRY_URL, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
        await province.waitFor({ state: "visible", timeout: 15_000 });
        break;
      } catch (error) {
        if (attempt === NAVIGATION_ATTEMPTS - 1) throw error;
        await page.waitForTimeout(RETRY_DELAY_MS);
      }
    }
    const values = await province.locator("option").evaluateAll((options) =>
      options.map((option) => ({
        value: (option as HTMLOptionElement).value,
        label: (option.textContent ?? "").replace(/\s+/g, " ").trim(),
        disabled: (option as HTMLOptionElement).disabled,
      })),
    );
    return values
      .filter(({ value, label, disabled }) => !disabled && value.trim() && label.trim())
      .map(({ value, label }) => ({ value, label }));
}

function configuredNavigationAttempts(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 2;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2) {
    throw new Error("INVALID_NAVIGATION_ATTEMPTS");
  }
  return parsed;
}

function shuffled(values: readonly ProvinceOption[]): ProvinceOption[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = randomInt(0, index + 1);
    [result[index], result[swap]] = [result[swap]!, result[index]!];
  }
  return result;
}

async function observe(page: Page): Promise<{ state: PageState; path: string }> {
  try {
    const capabilities = await new CapabilityExtractor().extract(page);
    return {
      state: new PageRecognizer().recognize(capabilities),
      path: capabilities.path,
    };
  } catch {
    return { state: PageState.UNKNOWN_PAGE, path: "/" };
  }
}

async function captureMaskedEvidence(
  page: Page,
  bookingCase: BookingCase,
  province: ProvinceOption,
  suffix: string,
): Promise<string | null> {
  const filename = `${safeSegment(province.value)}-${suffix}.png`;
  const destination = join(evidenceDirectory, filename);
  const sensitiveValues = [
    bookingCase.documentNumber,
    bookingCase.fullName,
    bookingCase.email,
    bookingCase.phone,
  ].filter((value) => value.trim().length >= 4);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await page.evaluate((values) => {
        for (const element of document.querySelectorAll("body *")) {
          if (!(element instanceof HTMLElement)) continue;
          const ownText = Array.from(element.childNodes)
            .filter((node) => node.nodeType === Node.TEXT_NODE)
            .map((node) => node.textContent ?? "")
            .join(" ")
            .toLocaleLowerCase("es");
          if (values.some((value) => ownText.includes(value.toLocaleLowerCase("es")))) {
            element.setAttribute("data-cita-sensitive-mask", "true");
          }
        }
      }, sensitiveValues);
      await page.screenshot({
        path: destination,
        fullPage: true,
        mask: [
          page.locator(
            'input:not([type="button"]):not([type="submit"]), textarea, select, [data-cita-sensitive-mask="true"], [data-sensitive], [data-appointment-record]',
          ),
        ],
        maskColor: "#000000",
      });
      return filename;
    } catch {
      if (attempt === 0) await page.waitForTimeout(500).catch(() => undefined);
    } finally {
      await page.locator('[data-cita-sensitive-mask="true"]').evaluateAll((elements) => {
        for (const element of elements) element.removeAttribute("data-cita-sensitive-mask");
      }).catch(() => undefined);
    }
  }
  return null;
}

function safeSegment(value: string): string {
  const normalized = value.trim().replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 32);
  return normalized || "province";
}

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name}_REQUIRED`);
  return value;
}

function parseSelection(arguments_: readonly string[]): CommandLineSelection {
  const provinceArguments = arguments_.filter((value) =>
    value.startsWith("--provinces=")
  );
  const countArguments = arguments_.filter((value) => value.startsWith("--count="));
  if (
    provinceArguments.length > 1 ||
    countArguments.length > 1 ||
    arguments_.length !== provinceArguments.length + countArguments.length ||
    (provinceArguments.length > 0 && countArguments.length > 0)
  ) throw new Error("UNKNOWN_OR_CONFLICTING_ARGUMENT");

  if (countArguments.length === 1) {
    const raw = countArguments[0]!.slice("--count=".length);
    if (!/^[1-5]$/.test(raw)) throw new Error("INVALID_RANDOM_COUNT");
    return { provinceLabels: null, randomCount: Number(raw) };
  }
  if (provinceArguments.length === 0) {
    return { provinceLabels: null, randomCount: null };
  }

  const values = provinceArguments[0]!.slice("--provinces=".length)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const normalized = values.map(normalizeText);
  if (
    values.length === 0 ||
    values.length > 5 ||
    new Set(normalized).size !== values.length
  ) throw new Error("INVALID_PROVINCE_LIST");
  return { provinceLabels: values, randomCount: null };
}
