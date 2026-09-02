import { performance } from "node:perf_hooks";

import type { Dialog, Locator, Page, Response } from "playwright";

import {
  openLiveBrowserRuntime,
  type LiveBrowserPersistentProfileSettings,
  type OpenLiveBrowserRuntimeDependencies,
} from "../app/live-browser.js";
import {
  latestLiveBrowserRetention,
  type RetainedLiveBrowser,
} from "../app/live-browser-retention.js";
import {
  ensureReadOnlyNetworkGuard,
  openPublicEntry,
  parseRetryAfter,
  type BlockedNavigationDiagnostic,
  type ReadOnlyNetworkGuard,
} from "../browser/public-entry.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
} from "../runtime/browser-action-sequence.js";
import { classifyPublicPage, normalizeVisibleText } from "./page-classifier.js";
import { canonicalPublicProvince } from "./reporter.js";
import {
  conservativeScoutDelay,
  MAX_TIMER_DELAY_MS,
  validScoutSource,
} from "./source-policy.js";
import type {
  InspectProvinceOptions,
  OpenEntryResult,
  ProvinceDescriptor,
  ProvinceDiscovery,
  ProvinceScoutMatrix,
  ProvinceScoutResult,
  ProvinceScoutStatus,
  PublicControlSnapshot,
  PublicPageSnapshot,
  RunProvinceScoutOptions,
} from "./types.js";
import type { LiveNetworkRoute } from "../network/live-network-route.js";
import type {
  RunContextBinding,
  RunContextCloseOptions,
} from "../runtime/run-browser-context.js";
import {
  PROVINCE_SCOUT_COMPLETED_STATUSES,
  PROVINCE_SCOUT_PROCEDURE,
  PROVINCE_SCOUT_TARGET,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SETTLE_MS = 500;
const DEFAULT_DELAY_MS = 5_000;
const DEFAULT_JITTER_MS = 750;

interface SelectCandidate {
  index: number;
  score: number;
  options: ProvinceDescriptor[];
}

interface EntryReadiness {
  classification: ReturnType<typeof classifyPublicPage>;
  discovery: ProvinceDiscovery;
}

function safePagePath(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === "http:" || url.protocol === "https:") return url.pathname;
  } catch {
    // about:blank and setContent fixtures intentionally have no public path.
  }
  return "";
}

async function provinceSelectCandidates(page: Page): Promise<SelectCandidate[]> {
  return page.locator("select").evaluateAll((selects) =>
    selects
      .map((node, index) => {
        const select = node as HTMLSelectElement;
        const id = select.id;
        const labelText = [
          id ? document.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent : "",
          select.closest("label")?.textContent,
          select.getAttribute("aria-label"),
          select.getAttribute("name"),
          select.id,
        ]
          .filter(Boolean)
          .join(" ")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase();

        let score = 0;
        if (labelText.includes("provincia")) score += 5;
        if (select.closest("#divProvincias")) score += 4;
        if (select.id === "form") score += 3;
        if (/provincia/i.test(select.name)) score += 3;
        if (/tramite/i.test(`${select.id} ${select.name}`)) score -= 10;

        const seen = new Set<string>();
        const options = Array.from(select.options)
          .filter((option) => !option.disabled)
          .map((option) => ({
            name: (option.textContent ?? "").replace(/\s+/g, " ").trim(),
            value: option.value.trim(),
          }))
          .filter((option) => {
            if (!option.name || !option.value) return false;
            const normalizedName = option.name
              .normalize("NFD")
              .replace(/[\u0300-\u036f]/g, "")
              .toLowerCase();
            if (/seleccion|choose|provincia disponible/.test(normalizedName)) return false;
            const key = `${option.value}\u0000${normalizedName}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });

        if (options.length > 0) score += 1;
        return { index, score, options };
      })
      .filter((candidate) => candidate.score >= 5 && candidate.options.length > 0),
  );
}

export async function discoverProvinces(page: Page): Promise<ProvinceDiscovery> {
  const candidates = await provinceSelectCandidates(page);
  if (candidates.length === 0) return { kind: "missing" };
  const highestScore = Math.max(...candidates.map((candidate) => candidate.score));
  const strongest = candidates.filter((candidate) => candidate.score === highestScore);
  if (strongest.length !== 1) return { kind: "ambiguous" };

  return { kind: "ready", provinces: strongest[0]!.options };
}

async function waitForProvinceDiscovery(
  page: Page,
  currentHttpStatus: () => number | null,
  timeoutMs: number,
  monotonicNow: () => number,
): Promise<EntryReadiness> {
  const deadline = monotonicNow() + timeoutMs;
  let classification = classifyPublicPage(
    await readPublicSnapshot(page, currentHttpStatus()),
  );
  let discovery = await discoverProvinces(page);

  while (discovery.kind === "missing" && (
    classification.kind === "province-entry" ||
    classification.kind === "unknown" ||
    classification.kind === "interaction"
  ) && monotonicNow() < deadline) {
    await page.waitForTimeout(Math.min(100, Math.max(1, deadline - monotonicNow())));
    classification = classifyPublicPage(
      await readPublicSnapshot(page, currentHttpStatus()),
    );
    discovery = await discoverProvinces(page);
  }
  if (discovery.kind === "ready" && classification.kind === "interaction") {
    classification = { kind: "province-entry", reasonCode: "PROVINCE_ENTRY_RECOGNIZED" };
  }
  return { classification, discovery };
}

async function provinceSelect(page: Page): Promise<Locator | null | "ambiguous"> {
  const candidates = await provinceSelectCandidates(page);
  if (candidates.length === 0) return null;
  const highestScore = Math.max(...candidates.map((candidate) => candidate.score));
  const strongest = candidates.filter((candidate) => candidate.score === highestScore);
  if (strongest.length !== 1) return "ambiguous";
  return page.locator("select").nth(strongest[0]!.index);
}

async function readPublicSnapshot(
  page: Page,
  httpStatus: number | null,
): Promise<PublicPageSnapshot> {
  const [title, bodyText, controls] = await Promise.all([
    page.title().catch(() => ""),
    page.locator("body").innerText().catch(() => ""),
    page
      .locator("select, button, input, iframe")
      .evaluateAll((nodes): PublicControlSnapshot[] =>
        nodes.filter((node) => {
          const element = node as HTMLElement;
          if (element instanceof HTMLInputElement && element.type === "hidden") return false;
          const style = getComputedStyle(element);
          return element.getClientRects().length > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden";
        }).map((node) => {
          const element = node as HTMLElement;
          const input = element instanceof HTMLInputElement ? element : null;
          const select = element instanceof HTMLSelectElement ? element : null;
          const safeButtonText = input && ["button", "submit", "reset"].includes(input.type)
            ? input.value
            : "";
          const optionText = select
            ? Array.from(select.options)
                .map((option) => option.textContent ?? "")
                .join(" ")
            : "";
          return {
            tag: element.tagName.toLowerCase(),
            type: input?.type ?? "",
            name: [element.id, element.getAttribute("name"), element.getAttribute("title")]
              .filter(Boolean)
              .join(" "),
            text: `${element.tagName === "BUTTON" ? element.textContent ?? "" : safeButtonText} ${optionText}`
              .replace(/\s+/g, " ")
              .trim(),
          };
        }),
      )
      .catch(() => []),
  ]);

  return { httpStatus, title, bodyText, controls };
}

async function listedProcedures(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const values: string[] = [];

    for (const select of Array.from(document.querySelectorAll("select"))) {
      const identity = `${select.id} ${select.getAttribute("name") ?? ""}`.toLowerCase();
      const label = select.id
        ? document.querySelector(`label[for="${CSS.escape(select.id)}"]`)?.textContent ?? ""
        : "";
      const normalizedIdentity = `${identity} ${label}`
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
      if (!normalizedIdentity.includes("tramite")) continue;
      for (const option of Array.from((select as HTMLSelectElement).options)) {
        const clean = (option.textContent ?? "").replace(/\s+/g, " ").trim();
        if (!option.disabled && option.value.trim() && clean && !values.includes(clean)) {
          values.push(clean);
        }
      }
    }

    for (const radio of Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]'))) {
      const fieldsetLegend = radio.closest("fieldset")?.querySelector("legend")?.textContent ?? "";
      const groupIdentity = `${radio.id} ${radio.name} ${fieldsetLegend}`
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
      if (
        radio.disabled ||
        radio.hidden ||
        radio.getAttribute("aria-hidden") === "true" ||
        !groupIdentity.includes("tramite")
      ) {
        continue;
      }
      const label = radio.id
        ? document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)?.textContent
        : radio.closest("label")?.textContent;
      const clean = (label ?? "").replace(/\s+/g, " ").trim();
      if (clean && !values.includes(clean)) values.push(clean);
    }
    return values;
  });
}

async function safeAdvanceControl(
  page: Page,
  provinceValue: string,
): Promise<Locator | null | "ambiguous"> {
  const matches = await page
    .locator('button, input[type="submit"], input[type="button"]')
    .evaluateAll((nodes, selectedProvinceValue) => {
      const selectedProvince = Array.from(document.querySelectorAll("select")).find((select) =>
        Array.from((select as HTMLSelectElement).options).some(
          (option) => option.value === selectedProvinceValue,
        ),
      ) as HTMLSelectElement | undefined;
      return nodes
        .map((node, index) => {
          const element = node as HTMLElement;
          const input = element instanceof HTMLInputElement ? element : null;
          const text = (element.textContent || input?.value || "")
            .replace(/\s+/g, " ")
            .trim()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase();
          const id = element.id.toLowerCase();
          const allowed = /^(aceptar|continuar)$/.test(text) || id === "btnaceptar";
          const forbidden = /entrar|solicitar|confirmar|finalizar|citar/.test(`${text} ${id}`);
          const control = element as HTMLButtonElement | HTMLInputElement;
          const sameForm = selectedProvince?.form !== null && control.form === selectedProvince?.form;
          const sameContainer = Boolean(
            selectedProvince?.closest("#divProvincias") && element.closest("#divProvincias"),
          );
          const entryControl = id === "btnaceptar" || sameForm || sameContainer;
          return { index, allowed: allowed && !forbidden && entryControl };
        })
        .filter((candidate) => candidate.allowed)
        .map((candidate) => candidate.index);
    }, provinceValue);

  if (matches.length === 0) return null;
  if (matches.length !== 1) return "ambiguous";
  return page.locator('button, input[type="submit"], input[type="button"]').nth(matches[0]!);
}

async function entryAdvanceIsSafe(
  advance: Locator,
  provinceValue: string,
): Promise<boolean> {
  return advance.evaluate((node, selectedProvinceValue) => {
    const control = node as HTMLButtonElement | HTMLInputElement;
    const selectedProvince = Array.from(document.querySelectorAll("select")).find((select) =>
      Array.from((select as HTMLSelectElement).options).some(
        (option) => option.value === selectedProvinceValue,
      ),
    ) as HTMLSelectElement | undefined;
    if (!selectedProvince || selectedProvince.value !== selectedProvinceValue) return false;

    const provinceForm = selectedProvince.form;
    if (provinceForm !== null && control.form !== provinceForm) return false;
    const scope = provinceForm ?? selectedProvince.closest("#divProvincias");
    if (!scope || !scope.contains(control)) return false;

    if (scope.querySelector("textarea, [contenteditable='true']")) return false;
    const hasUnsafeInput = Array.from(scope.querySelectorAll("input")).some((node) => {
      const input = node as HTMLInputElement;
      const type = input.type.toLowerCase();
      if (["button", "submit", "reset"].includes(type)) return false;
      if (type === "hidden") {
        if (input.disabled || !input.name) return false;
        return input.value !== "" &&
          /(?:document|dni|nie|pasaport|email|correo|telefon|movil|fecha|hora|slot|case|locator|localizador|action|accion|command|book|reserv|confirm|final|submit|grabar|guardar|solicitar)/i.test(input.name);
      }
      return true;
    });
    return !hasUnsafeInput;
  }, provinceValue);
}

function result(
  page: Page,
  province: ProvinceDescriptor,
  status: ProvinceScoutStatus,
  reasonCode: string,
  httpStatus: number | null,
  procedureMatches: string[] = [],
  retryAfterMs?: number,
  navigationDiagnostic?: BlockedNavigationDiagnostic,
): ProvinceScoutResult {
  const provinceCode = canonicalPublicProvince(province.name).code;
  const safeRetryAfter = safeRetryAfterMs(retryAfterMs);
  return {
    province: province.name,
    ...(provinceCode === undefined ? {} : { provinceCode }),
    status,
    reasonCode,
    httpStatus,
    pagePath: safePagePath(page.url()),
    procedureMatches,
    ...(safeRetryAfter === undefined ? {} : { retryAfterMs: safeRetryAfter }),
    ...(navigationDiagnostic === undefined
      ? {}
      : {
          navigationCategory: navigationDiagnostic.category,
          navigationHash: navigationDiagnostic.hash,
        }),
  };
}

async function classifyResult(
  page: Page,
  province: ProvinceDescriptor,
  httpStatus: number | null,
  retryAfterMs?: number,
  postTransitionObserved = false,
): Promise<ProvinceScoutResult | null> {
  const snapshot = await readPublicSnapshot(page, httpStatus);
  const classification = classifyPublicPage(snapshot);
  if (classification.kind === "blocked") {
    return result(page, province, "BLOCKED", classification.reasonCode, httpStatus);
  }
  if (classification.kind === "interaction") {
    return result(page, province, "INTERACTION_REQUIRED", classification.reasonCode, httpStatus);
  }
  if (classification.kind === "rate-limited") {
    return result(
      page,
      province,
      "RATE_LIMITED",
      classification.reasonCode,
      httpStatus,
      [],
      retryAfterMs,
    );
  }
  if (classification.kind === "origin-error") {
    return result(page, province, "ORIGIN_ERROR", classification.reasonCode, httpStatus);
  }
  if (classification.kind === "http-error") {
    return result(page, province, "NETWORK_ERROR", classification.reasonCode, httpStatus);
  }
  if (classification.kind === "procedure-unavailable") {
    return result(
      page,
      province,
      "PROCEDURE_UNAVAILABLE",
      classification.reasonCode,
      httpStatus,
    );
  }
  if (classification.kind === "province-entry" && postTransitionObserved) {
    return result(
      page,
      province,
      "PAGE_CHANGED",
      "PROVINCE_ROUTE_RETURNED_TO_ENTRY",
      httpStatus,
    );
  }
  if (classification.kind !== "procedure-list") return null;

  const procedures = await listedProcedures(page);
  const matches = procedures.filter((procedure) =>
    normalizeVisibleText(procedure).includes("toma de huella"),
  );
  if (matches.length > 0) {
    return result(page, province, "SUPPORTED", "HUELLAS_LISTED", httpStatus, matches);
  }
  return result(page, province, "PROCEDURE_UNAVAILABLE", "HUELLAS_NOT_LISTED", httpStatus);
}

async function waitForPostEntryResult(
  page: Page,
  province: ProvinceDescriptor,
  currentHttpStatus: () => number | null,
  timeoutMs: number,
  shouldStop: () => boolean,
  currentRetryAfterMs: () => Promise<number | undefined>,
  transitionObserved: () => boolean,
  monotonicNow: () => number,
): Promise<ProvinceScoutResult | null> {
  const deadline = monotonicNow() + Math.min(timeoutMs, 2_000);
  do {
    if (shouldStop()) return null;
    const classified = await classifyResult(
      page,
      province,
      currentHttpStatus(),
      await currentRetryAfterMs(),
      transitionObserved(),
    );
    if (classified) return classified;
    if (monotonicNow() >= deadline) return null;
    await page.waitForTimeout(Math.min(100, Math.max(1, deadline - monotonicNow())));
  } while (true);
}

async function inspectProvinceWithoutDialogGuard(
  page: Page,
  province: ProvinceDescriptor,
  options: InspectProvinceOptions,
  currentHttpStatus: () => number | null,
  shouldStop: () => boolean,
  currentRetryAfterMs: () => Promise<number | undefined>,
  transitionObserved: () => boolean,
  armProvinceTransition: () => Promise<boolean>,
): Promise<ProvinceScoutResult> {
  const actions = options.actionSequence ?? quickScoutActions();
  const readiness = await waitForProvinceDiscovery(
    page,
    currentHttpStatus,
    options.timeoutMs,
    options.monotonicNow ?? (() => performance.now()),
  );
  const initialClassification = readiness.classification;
  if (initialClassification.kind === "blocked") {
    return result(
      page,
      province,
      "BLOCKED",
      initialClassification.reasonCode,
      currentHttpStatus(),
    );
  }
  if (initialClassification.kind === "interaction") {
    return result(
      page,
      province,
      "INTERACTION_REQUIRED",
      initialClassification.reasonCode,
      currentHttpStatus(),
    );
  }
  if (initialClassification.kind === "rate-limited") {
    return result(
      page,
      province,
      "RATE_LIMITED",
      initialClassification.reasonCode,
      currentHttpStatus(),
      [],
      await currentRetryAfterMs(),
    );
  }
  if (initialClassification.kind === "origin-error") {
    return result(
      page,
      province,
      "ORIGIN_ERROR",
      initialClassification.reasonCode,
      currentHttpStatus(),
    );
  }
  if (initialClassification.kind === "http-error") {
    return result(
      page,
      province,
      "NETWORK_ERROR",
      initialClassification.reasonCode,
      currentHttpStatus(),
    );
  }
  if (
    initialClassification.kind !== "province-entry" &&
    !(initialClassification.kind === "unknown" && readiness.discovery.kind === "ready")
  ) {
    return result(page, province, "PAGE_CHANGED", "ENTRY_CONTEXT_MISSING", currentHttpStatus());
  }
  if (shouldStop()) {
    return result(page, province, "PAGE_CHANGED", "READ_ONLY_GUARD_TRIGGERED", currentHttpStatus());
  }

  const select = await provinceSelect(page);
  if (select === "ambiguous") {
    return result(
      page,
      province,
      "AMBIGUOUS_PAGE",
      "AMBIGUOUS_PROVINCE_SELECT",
      currentHttpStatus(),
    );
  }
  if (select === null) {
    return result(page, province, "PAGE_CHANGED", "PROVINCE_SELECT_MISSING", currentHttpStatus());
  }

  await armProvinceTransition();

  const initialUrl = page.url();
  const initialOrigin = /^https?:/i.test(initialUrl) ? new URL(initialUrl).origin : null;
  try {
    const option = await select.locator("option").evaluateAll(
      (elements, expectedValue) => {
        const match = elements.find((element) =>
          element instanceof HTMLOptionElement &&
          !element.disabled &&
          element.value === expectedValue
        ) as HTMLOptionElement | undefined;
        return match === undefined
          ? null
          : {
              index: match.index,
              value: match.value,
              label: match.textContent?.replace(/\s+/g, " ").trim() ?? "",
            };
      },
      province.value,
    );
    if (option === null) throw new Error("province option not found");
    await actions.selectOption(page, select, option, {
      timeout: options.timeoutMs,
    });
    if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
  } catch {
    return result(page, province, "PAGE_CHANGED", "PROVINCE_SELECTION_FAILED", currentHttpStatus());
  }
  if (shouldStop()) {
    return result(page, province, "PAGE_CHANGED", "READ_ONLY_GUARD_TRIGGERED", currentHttpStatus());
  }

  const afterSelection = await classifyResult(
    page,
    province,
    currentHttpStatus(),
    await currentRetryAfterMs(),
  );
  if (afterSelection) return afterSelection;

  const entryContext = classifyPublicPage(
    await readPublicSnapshot(page, currentHttpStatus()),
  );
  if (entryContext.kind !== "province-entry") {
    return result(page, province, "PAGE_CHANGED", "ENTRY_CONTEXT_LOST", currentHttpStatus());
  }

  const advance = await safeAdvanceControl(page, province.value);
  if (advance === "ambiguous") {
    return result(page, province, "AMBIGUOUS_PAGE", "AMBIGUOUS_ENTRY_ADVANCE", currentHttpStatus());
  }
  if (advance === null) {
    return result(page, province, "PAGE_CHANGED", "ENTRY_ADVANCE_MISSING", currentHttpStatus());
  }
  if (!(await entryAdvanceIsSafe(advance, province.value).catch(() => false))) {
    return result(page, province, "PAGE_CHANGED", "UNSAFE_ENTRY_FORM", currentHttpStatus());
  }
  if (shouldStop()) {
    return result(page, province, "PAGE_CHANGED", "READ_ONLY_GUARD_TRIGGERED", currentHttpStatus());
  }

  try {
    await actions.click(page, advance, { timeout: options.timeoutMs });
    await page
      .waitForLoadState("domcontentloaded", { timeout: Math.min(options.timeoutMs, 5_000) })
      .catch(() => undefined);
    if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
  } catch {
    return result(page, province, "NETWORK_ERROR", "ENTRY_ADVANCE_FAILED", currentHttpStatus());
  }

  if (initialOrigin !== null) {
    try {
      if (new URL(page.url()).origin !== initialOrigin) {
        return result(
          page,
          province,
          "PAGE_CHANGED",
          "CROSS_ORIGIN_REDIRECT",
          currentHttpStatus(),
        );
      }
    } catch {
      return result(page, province, "PAGE_CHANGED", "INVALID_REDIRECT", currentHttpStatus());
    }
  }

  const finalClassification = await waitForPostEntryResult(
    page,
    province,
    currentHttpStatus,
    options.timeoutMs,
    shouldStop,
    currentRetryAfterMs,
    transitionObserved,
    options.monotonicNow ?? (() => performance.now()),
  );
  return finalClassification ??
    result(
      page,
      province,
      "PAGE_CHANGED",
      "PROCEDURE_LIST_UNRECOGNIZED",
      currentHttpStatus(),
    );
}

export async function inspectProvince(
  page: Page,
  province: ProvinceDescriptor,
  options: InspectProvinceOptions,
): Promise<ProvinceScoutResult> {
  const actions = options.actionSequence ?? standaloneScoutActions(page);
  let dialogSeen = false;
  let latestHttpStatus = options.httpStatus === undefined ? 200 : options.httpStatus;
  let latestDocumentResponse: Response | null = null;
  const initialUrl = page.url();
  const guard = await ensureReadOnlyNetworkGuard(page, initialUrl);
  const onDialog = (dialog: Dialog): void => {
    dialogSeen = true;
    void actions.dismissDialog(page, dialog).catch(() => undefined);
  };
  const onResponse = (response: Response): void => {
    if (
      response.frame() === page.mainFrame() &&
      response.request().resourceType() === "document"
    ) {
      latestHttpStatus = response.status();
      latestDocumentResponse = response;
    }
  };
  page.on("dialog", onDialog);
  page.on("response", onResponse);
  try {
    const inspected = await inspectProvinceWithoutDialogGuard(
      page,
      province,
      { ...options, actionSequence: actions },
      () => latestHttpStatus,
      () => dialogSeen || guard.violationReason() !== undefined,
      async () => {
        if (latestDocumentResponse === null) return options.retryAfterMs;
        return parseRetryAfter(await latestDocumentResponse.headerValue("retry-after"));
      },
      () => guard.observedTransitionCount() > 0,
      () => guard.armProvinceTransition(province.value),
    );
    const guardViolation = guard.violationReason();
    const transitionFailure = guard.transitionFailureReason();
    const navigationDiagnostic = guard.blockedNavigationDiagnostic();
    if (guardViolation === "CROSS_ORIGIN_REDIRECT") {
      return result(
        page,
        province,
        "PAGE_CHANGED",
        "CROSS_ORIGIN_REDIRECT",
        latestHttpStatus,
        [],
        undefined,
        navigationDiagnostic,
      );
    }
    if (guardViolation !== undefined) {
      if (guardViolation === "SERVICE_WORKER_PRESENT" || guardViolation === "WEBSOCKET_BLOCKED") {
        return result(
          page,
          province,
          "INTERACTION_REQUIRED",
          guardViolation,
          latestHttpStatus,
          [],
          undefined,
          navigationDiagnostic,
        );
      }
      if (transitionFailure !== undefined && transitionFailure !== "ACTION_MISMATCH") {
        return result(
          page,
          province,
          "PAGE_CHANGED",
          transitionFailure,
          latestHttpStatus,
          [],
          undefined,
          navigationDiagnostic,
        );
      }
      return result(
        page,
        province,
        "PAGE_CHANGED",
        guardViolation === "UNSAFE_REQUEST_BLOCKED" || guardViolation === "HTTP_REDIRECT_BLOCKED"
          ? "UNSAFE_NAVIGATION_BLOCKED"
          : guardViolation,
        latestHttpStatus,
        [],
        undefined,
        navigationDiagnostic,
      );
    }
    if (dialogSeen) {
      return result(
        page,
        province,
        "INTERACTION_REQUIRED",
        "DIALOG_PRESENT",
        latestHttpStatus,
      );
    }
    if (inspected.reasonCode === "UNSAFE_ENTRY_FORM" && transitionFailure !== undefined) {
      return result(
        page,
        province,
        "PAGE_CHANGED",
        transitionFailure,
        latestHttpStatus,
      );
    }
    return inspected;
  } finally {
    page.off("dialog", onDialog);
    page.off("response", onResponse);
  }
}

function summarize(results: ProvinceScoutResult[]): ProvinceScoutMatrix["summary"] {
  const summary: ProvinceScoutMatrix["summary"] = {};
  for (const item of results) summary[item.status] = (summary[item.status] ?? 0) + 1;
  return summary;
}

function emptyMatrix(
  options: RunProvinceScoutOptions,
  generatedAt: string,
  entryStatus: string,
  stopReason: NonNullable<ProvinceScoutMatrix["stopReason"]>,
  retryAfterMs?: number,
): ProvinceScoutMatrix {
  const safeRetryAfter = safeRetryAfterMs(retryAfterMs);
  return {
    schemaVersion: "1.0",
    mode: "public-read-only",
    target: PROVINCE_SCOUT_TARGET,
    procedure: PROVINCE_SCOUT_PROCEDURE,
    sourceUrl: options.sourceUrl,
    generatedAt,
    stoppedEarly: true,
    stopReason,
    entryStatus,
    ...(safeRetryAfter === undefined ? {} : { retryAfterMs: safeRetryAfter }),
    results: [],
    summary: {},
  };
}

const COMPLETED_PROVINCE_STATUSES = new Set<ProvinceScoutStatus>(
  PROVINCE_SCOUT_COMPLETED_STATUSES,
);

function safeRetryAfterMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.trunc(value), 7 * 24 * 60 * 60 * 1_000);
}

function interProvinceDelay(
  delayMs: number,
  jitterMs: number,
  random: () => number,
): number {
  const delay = Number.isFinite(delayMs)
    ? Math.min(MAX_TIMER_DELAY_MS, Math.max(0, Math.trunc(delayMs)))
    : DEFAULT_DELAY_MS;
  if (delay === 0) return 0;
  const jitter = Number.isFinite(jitterMs) ? Math.max(0, Math.trunc(jitterMs)) : 0;
  const sample = random();
  const unit = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0;
  return Math.min(MAX_TIMER_DELAY_MS, delay + Math.floor(jitter * unit));
}

function quickScoutActions(): BrowserActionSequence {
  return new BrowserActionSequence({
    delayMs: 0,
    typingDelayMs: 0,
    typingJitterMs: 0,
    clickDelayMs: 0,
    clickJitterMs: 0,
  });
}

function standaloneScoutActions(page: Page): BrowserActionSequence {
  try {
    const source = new URL(page.url());
    if (source.protocol !== "http:" && source.protocol !== "https:") {
      return quickScoutActions();
    }
    if (
      source.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(source.hostname)
    ) return quickScoutActions();
  } catch {
    return quickScoutActions();
  }
  return new BrowserActionSequence({
    delayMs: LIVE_BROWSER_ACTION_DELAY_MS,
    jitterMs: LIVE_BROWSER_ACTION_JITTER_MS,
    initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS,
    targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS,
    targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  });
}

function guardStopReason(
  violation: string,
): Extract<ProvinceScoutStatus, "INTERACTION_REQUIRED" | "PAGE_CHANGED"> {
  return violation === "SERVICE_WORKER_PRESENT" || violation === "WEBSOCKET_BLOCKED"
    ? "INTERACTION_REQUIRED"
    : "PAGE_CHANGED";
}

function exceptionText(error: unknown, depth = 0): string {
  if (depth > 4) return "";
  if (error instanceof Error) {
    return `${error.name} ${error.message} ${exceptionText(error.cause, depth + 1)}`;
  }
  return typeof error === "string" ? error : "";
}

function transportFailure(error: unknown): {
  status: Extract<ProvinceScoutStatus, "PROXY_TRANSPORT_ERROR" | "NETWORK_ERROR">;
  reasonCode: "PROXY_TRANSPORT_ERROR" | "NAVIGATION_FAILED";
} {
  return /ERR_PROXY_CONNECTION_FAILED|ERR_PROXY_AUTH_UNSUPPORTED|ERR_TUNNEL_CONNECTION_FAILED|PROXY_DNS_FAILED|PROXY_HANDSHAKE_FAILED/i.test(
    exceptionText(error),
  )
    ? { status: "PROXY_TRANSPORT_ERROR", reasonCode: "PROXY_TRANSPORT_ERROR" }
    : { status: "NETWORK_ERROR", reasonCode: "NAVIGATION_FAILED" };
}

/**
 * Production entry point for a province scout. The caller supplies the same
 * route and AdsPower profile settings used by live attempts; this function
 * acquires one exclusive runtime, runs the existing page algorithm on its
 * page, and always closes (or retains) that runtime before returning.
 */
export interface AdsPowerProvinceScoutOptions
  extends RunProvinceScoutOptions {
  readonly route: LiveNetworkRoute;
  readonly environment: NodeJS.ProcessEnv;
  readonly profileSettings: LiveBrowserPersistentProfileSettings;
  readonly binding: RunContextBinding;
  readonly identityKey: string;
  readonly closeOptions?: RunContextCloseOptions;
  readonly signal?: AbortSignal;
}

export interface AdsPowerProvinceScoutDependencies {
  readonly openRuntime?: typeof openLiveBrowserRuntime;
  readonly runtimeDependencies?: OpenLiveBrowserRuntimeDependencies;
  readonly runScout?: typeof runProvinceScout;
  readonly registerPendingCleanup?: (owner: RetainedLiveBrowser) => Promise<void>;
}

export async function runProvinceScoutWithAdsPower(
  options: AdsPowerProvinceScoutOptions,
  dependencies: AdsPowerProvinceScoutDependencies = {},
): Promise<ProvinceScoutMatrix> {
  const openRuntime = dependencies.openRuntime ?? openLiveBrowserRuntime;
  const runScout = dependencies.runScout ?? runProvinceScout;
  const registerPendingCleanup = dependencies.registerPendingCleanup ??
    ((owner: RetainedLiveBrowser) => latestLiveBrowserRetention.adoptPending(owner));
  const {
    route,
    environment,
    profileSettings,
    binding,
    identityKey,
    closeOptions,
    signal,
    ...scoutOptions
  } = options;

  let opened: Awaited<ReturnType<typeof openLiveBrowserRuntime>> | null = null;
  let result!: ProvinceScoutMatrix;
  let operationError: unknown;
  try {
    opened = await openRuntime({
      route,
      environment,
      profileSettings,
      binding,
      identityKey,
      contextOptions: {},
      ...(closeOptions === undefined ? {} : { closeOptions }),
      ...(signal === undefined ? {} : { signal }),
    }, dependencies.runtimeDependencies);
    const page = await opened.session.page();
    result = await runScout(page, scoutOptions);
  } catch (error) {
    operationError = error;
  }

  if (opened !== null) {
    try {
      await opened.runtime.close();
    } catch (closeError) {
      try {
        await registerPendingCleanup(opened.runtime);
      } catch (retentionError) {
        const errors = operationError === undefined
          ? [closeError, retentionError]
          : [operationError, closeError, retentionError];
        throw new AggregateError(errors, "PROVINCE_SCOUT_RUNTIME_CLEANUP_FAILED", {
          cause: closeError,
        });
      }
      if (operationError !== undefined) {
        throw new AggregateError(
          [operationError, closeError],
          "PROVINCE_SCOUT_RUNTIME_CLOSE_FAILED",
          { cause: operationError },
        );
      }
      throw closeError;
    }
  }
  if (operationError !== undefined) throw operationError;
  return result;
}

/** Descriptive alias for callers that name the runtime boundary explicitly. */
export const runAdsPowerProvinceScout = runProvinceScoutWithAdsPower;

export async function runProvinceScout(
  page: Page,
  options: RunProvinceScoutOptions,
): Promise<ProvinceScoutMatrix> {
  const source = validScoutSource(options.sourceUrl);
  if (source === undefined) throw new Error("INVALID_SOURCE_URL");
  options = { ...options, sourceUrl: source.href };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const delayMs = conservativeScoutDelay(
    options.sourceUrl,
    options.delayMs ?? DEFAULT_DELAY_MS,
  );
  const jitterMs = options.jitterMs ?? DEFAULT_JITTER_MS;
  const random = options.random ?? Math.random;
  const quickActions = delayMs === 0;
  const actions = options.actionSequence ?? new BrowserActionSequence({
    delayMs: quickActions ? 0 : LIVE_BROWSER_ACTION_DELAY_MS,
    jitterMs: quickActions ? 0 : LIVE_BROWSER_ACTION_JITTER_MS,
    initialDwellMs: quickActions ? 0 : LIVE_BROWSER_INITIAL_DWELL_MS,
    targetSettleMs: quickActions ? 0 : LIVE_BROWSER_TARGET_SETTLE_MS,
    targetSettleJitterMs: quickActions
      ? 0
      : LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
    ...(quickActions
      ? {
          typingDelayMs: 0,
          typingJitterMs: 0,
          clickDelayMs: 0,
          clickJitterMs: 0,
        }
      : {}),
  });
  const now = options.now ?? (() => new Date());
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const sleep = options.sleep ?? ((milliseconds) => page.waitForTimeout(milliseconds));
  const openEntry = options.openEntry ?? openPublicEntry;
  const inspect = options.inspect ?? inspectProvince;
  const generatedAt = now().toISOString();
  let guard: ReadOnlyNetworkGuard;
  try {
    guard = await ensureReadOnlyNetworkGuard(page, options.sourceUrl);
  } catch {
    return emptyMatrix(options, generatedAt, "READ_ONLY_GUARD_SETUP_FAILED", "NETWORK_ERROR");
  }

  let initialEntry: OpenEntryResult;
  try {
    initialEntry = await openEntry(page, options.sourceUrl, timeoutMs);
  } catch (error) {
    const violation = guard.violationReason();
    if (violation !== undefined) {
      return emptyMatrix(options, generatedAt, violation, guardStopReason(violation));
    }
    const failure = transportFailure(error);
    return emptyMatrix(options, generatedAt, failure.reasonCode, failure.status);
  }

  const initialGuardViolation = guard.violationReason();
  if (initialGuardViolation !== undefined) {
    return emptyMatrix(
      options,
      generatedAt,
      initialGuardViolation,
      guardStopReason(initialGuardViolation),
    );
  }

  const initialSnapshot = await readPublicSnapshot(page, initialEntry.httpStatus);
  const initialClassification = classifyPublicPage(initialSnapshot);
  if (initialClassification.kind === "blocked") {
    return emptyMatrix(options, generatedAt, initialClassification.reasonCode, "BLOCKED");
  }
  if (initialClassification.kind === "rate-limited") {
    return emptyMatrix(
      options,
      generatedAt,
      initialClassification.reasonCode,
      "RATE_LIMITED",
      initialEntry.retryAfterMs,
    );
  }
  if (initialClassification.kind === "origin-error") {
    return emptyMatrix(options, generatedAt, initialClassification.reasonCode, "ORIGIN_ERROR");
  }
  if (initialClassification.kind === "http-error") {
    return emptyMatrix(options, generatedAt, initialClassification.reasonCode, "NETWORK_ERROR");
  }

  const readiness = await waitForProvinceDiscovery(
    page,
    () => initialEntry.httpStatus,
    timeoutMs,
    monotonicNow,
  );
  const discovery = readiness.discovery;
  const readyClassification = readiness.classification;
  if (readyClassification.kind === "blocked") {
    return emptyMatrix(options, generatedAt, readyClassification.reasonCode, "BLOCKED");
  }
  if (readyClassification.kind === "interaction") {
    return emptyMatrix(
      options,
      generatedAt,
      readyClassification.reasonCode,
      "INTERACTION_REQUIRED",
    );
  }
  if (readyClassification.kind === "rate-limited") {
    return emptyMatrix(
      options,
      generatedAt,
      readyClassification.reasonCode,
      "RATE_LIMITED",
      initialEntry.retryAfterMs,
    );
  }
  if (readyClassification.kind === "origin-error") {
    return emptyMatrix(options, generatedAt, readyClassification.reasonCode, "ORIGIN_ERROR");
  }
  if (readyClassification.kind === "http-error") {
    return emptyMatrix(options, generatedAt, readyClassification.reasonCode, "NETWORK_ERROR");
  }
  if (discovery.kind !== "ready") {
    return emptyMatrix(
      options,
      generatedAt,
      discovery.kind === "ambiguous" ? "AMBIGUOUS_PROVINCE_SELECT" : "PROVINCE_SELECT_MISSING",
      discovery.kind === "ambiguous" ? "AMBIGUOUS_PAGE" : "ENTRY_UNRECOGNIZED",
    );
  }

  const results: ProvinceScoutResult[] = [];
  let stopReason: ProvinceScoutMatrix["stopReason"];
  let retryAfterMs: number | undefined;
  const discoveredProvinceCodes = discovery.provinces.flatMap((province) => {
    const code = canonicalPublicProvince(province.name).code;
    return code === undefined ? [] : [code];
  });
  const allProvinceCodes = [...new Set(discoveredProvinceCodes)];
  const discoveredCodeSet = new Set(allProvinceCodes);
  const completedCodeSet = new Set(
    (options.skipProvinceCodes ?? []).filter((code) => discoveredCodeSet.has(code)),
  );
  const provincesToInspect = discovery.provinces.filter((province) => {
    const code = canonicalPublicProvince(province.name).code;
    return code === undefined || !completedCodeSet.has(code);
  }).slice(0, options.maxProvinces ?? discovery.provinces.length);
  for (let index = 0; index < provincesToInspect.length; index += 1) {
    if (index > 0) {
      const waitMs = interProvinceDelay(delayMs, jitterMs, random);
      if (waitMs > 0) await sleep(waitMs);
    }

    const province = provincesToInspect[index]!;
    let inspected: ProvinceScoutResult;
    try {
      // The AdsPower runtime supplies one guarded, exclusively leased page.
      // Reopening the public entry resets the read-only guard between
      // provinces without creating another context or browser.
      guard.resetToEntry();
      const provinceEntry = await openEntry(page, options.sourceUrl, timeoutMs);
      inspected = await inspect(page, province, {
        timeoutMs,
        settleMs,
        actionSequence: actions,
        httpStatus: provinceEntry.httpStatus,
        monotonicNow,
        ...(provinceEntry.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: provinceEntry.retryAfterMs }),
      });
    } catch (error) {
      const failure = transportFailure(error);
      inspected = result(page, province, failure.status, failure.reasonCode, null);
    }
    results.push(inspected);
    const provinceCode = canonicalPublicProvince(province.name).code;
    if (provinceCode !== undefined && COMPLETED_PROVINCE_STATUSES.has(inspected.status)) {
      completedCodeSet.add(provinceCode);
    }
    if (inspected.status === "RATE_LIMITED") {
      retryAfterMs = safeRetryAfterMs(inspected.retryAfterMs);
    }

    if (
      inspected.status === "INTERACTION_REQUIRED" ||
      inspected.status === "BLOCKED" ||
      inspected.status === "RATE_LIMITED" ||
      inspected.status === "ORIGIN_ERROR" ||
      inspected.status === "PROXY_TRANSPORT_ERROR" ||
      inspected.status === "NETWORK_ERROR" ||
      (inspected.status === "PAGE_CHANGED" && [
        "CROSS_ORIGIN_REDIRECT",
        "UNSAFE_NAVIGATION_BLOCKED",
        "UNSAFE_REQUEST_BLOCKED",
        "HTTP_REDIRECT_BLOCKED",
        "POPUP_BLOCKED",
        "POPUP_NAVIGATION_BLOCKED",
        "SUBFRAME_DOCUMENT_BLOCKED",
        "UNKNOWN_ORIGIN_BLOCKED",
        "ENTRY_CONTEXT_MISSING",
      ].includes(inspected.reasonCode))
    ) {
      stopReason = inspected.status;
      break;
    }
  }

  const completedProvinceCodes = allProvinceCodes.filter((code) => completedCodeSet.has(code));
  const remainingProvinceCodes = allProvinceCodes.filter((code) => !completedCodeSet.has(code));
  const nextProvinceCode = remainingProvinceCodes[0];

  return {
    schemaVersion: "1.0",
    mode: "public-read-only",
    target: PROVINCE_SCOUT_TARGET,
    procedure: PROVINCE_SCOUT_PROCEDURE,
    sourceUrl: options.sourceUrl,
    generatedAt,
    stoppedEarly: stopReason !== undefined,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    resumeCursor: {
      completedProvinceCodes,
      remainingProvinceCodes,
      ...(nextProvinceCode === undefined ? {} : { nextProvinceCode }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    },
    results,
    summary: summarize(results),
  };
}
