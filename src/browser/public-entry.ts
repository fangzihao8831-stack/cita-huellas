import { createHash } from "node:crypto";

import type {
  Browser,
  BrowserContext,
  CDPSession,
  LaunchOptions,
  Page,
  Response,
  WebSocketRoute,
} from "playwright";

import { stealthChromium } from "./stealth-chromium.js";

import type {
  OpenEntryResult,
  ProvinceNavigationCategory,
} from "../scout/types.js";

export const PUBLIC_ENTRY_URL =
  "https://sede.administracionespublicas.gob.es/pagina/index/directorio/icpplus";

export const ICPPLUS_ENTRY_URL =
  "https://icp.administracionelectronica.gob.es/icpplus/index.html";

const FINAL_ENDPOINT_PATTERN = /\/(?:ac(?:validarentrada|citar|verformulario|ofertarcita|entrada|info|grabar(?:cita)?|confirmar(?:cita)?|finalizar|guardar|solicitar))\/?$/i;
const PUBLIC_CITAR_PATTERN = /\/citar\/?$/i;
const SAFE_STATIC_TYPES = new Set(["stylesheet", "script", "image", "font"]);
const SAFE_STATIC_EXTENSION = /\.(?:css|js|mjs|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|otf)(?:;[^/?]+)?$/i;
const CDN_RULES: Readonly<Record<string, ReadonlySet<string>>> = {
  "https://fonts.googleapis.com": new Set(["stylesheet"]),
  "https://fonts.gstatic.com": new Set(["font"]),
  "https://cdnjs.cloudflare.com": new Set(["stylesheet", "script", "font"]),
  "https://cdn.jsdelivr.net": new Set(["stylesheet", "script", "font"]),
};

export interface ReadOnlyNetworkGuard {
  armProvinceTransition: (optionValue: string) => Promise<boolean>;
  blockedNavigationDiagnostic: () => BlockedNavigationDiagnostic | undefined;
  observedTransitionCount: () => number;
  resetToEntry: () => void;
  transitionFailureReason: () => ProvinceTransitionFailureReason | undefined;
  violationReason: () => string | undefined;
}

export interface BlockedNavigationDiagnostic {
  category: ProvinceNavigationCategory;
  hash: string;
}

type ProvinceTransitionFailureReason =
  | "PROVINCE_SELECT_MISMATCH"
  | "MULTIPLE_PROVINCE_SELECTS"
  | "EXTRA_ENABLED_SELECT"
  | "NONEMPTY_HIDDEN_FIELD"
  | "UNSAFE_VISIBLE_FIELD"
  | "SUBMIT_MISMATCH"
  | "ACTION_MISMATCH";

type ProvinceTransition =
  | {
      method: "GET";
      actionHref: string;
      provinceValue: string;
    }
  | {
      method: "POST";
      actionHref: string;
      provinceValue: string;
      provinceField: string;
      allowedFields: Readonly<Record<string, readonly string[]>>;
    };

interface GuardRecord {
  allowedPage: Page;
  origin: string;
  sourcePath: string;
  sourceDirectory: string;
  sourceHref: string;
  transition?: ProvinceTransition;
  transitionFailure?: ProvinceTransitionFailureReason;
  pendingPublicRedirect?: {
    requestId: string;
    actionHref: string;
  };
  blockedNavigationDiagnostic?: BlockedNavigationDiagnostic;
  observedTransitionCount: number;
  violation?: string;
  api: ReadOnlyNetworkGuard;
}

type DomTransitionProof =
  | {
      method: "GET";
      actionHref: string;
    }
  | {
      method: "POST";
      actionHref: string;
      provinceField: string;
      allowedFields: Record<string, string[]>;
    };

interface DomTransitionDerivation {
  proof?: DomTransitionProof;
  failureReason?: ProvinceTransitionFailureReason;
}

interface GuardedRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly postData?: string;
}

interface FetchRequestPaused {
  readonly requestId: string;
  readonly redirectedRequestId?: string;
  readonly frameId?: string;
  readonly resourceType: string;
  readonly request: {
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly postData?: string;
  };
}

const guards = new WeakMap<BrowserContext, GuardRecord>();

function sourceDirectory(pathname: string): string {
  if (pathname.endsWith("/")) return pathname;
  const slash = pathname.lastIndexOf("/");
  return slash < 0 ? "/" : pathname.slice(0, slash + 1);
}

function isPublicDocumentPath(record: GuardRecord, pathname: string): boolean {
  if (pathname === record.sourcePath) return true;
  if (!pathname.startsWith(record.sourceDirectory)) return false;
  const relative = pathname.slice(record.sourceDirectory.length);
  return /^(?:|index(?:\.html)?)\/?$/i.test(relative);
}

function comparableHref(url: URL): string {
  return `${url.origin}${url.pathname}${url.search}`;
}

function requestHasNoBody(request: GuardedRequest): boolean {
  const contentLength = headerValue(request.headers, "content-length");
  return request.postData === undefined &&
    headerValue(request.headers, "transfer-encoding") === "" &&
    (contentLength === "" || contentLength === "0");
}

function tspdPath(pathname: string): boolean {
  return /^(?:\/TSPD\/(?:[a-f0-9]{32,})?)$/i.test(pathname);
}

function blockedNavigationCategory(
  record: GuardRecord,
  url: URL,
  method: string,
): ProvinceNavigationCategory {
  if (FINAL_ENDPOINT_PATTERN.test(url.pathname)) return "FINAL_ENDPOINT";
  if (url.origin === record.origin && tspdPath(url.pathname)) return "TSPD_BOOT";
  if (
    method === "GET" &&
    url.origin === record.origin &&
    (PUBLIC_CITAR_PATTERN.test(url.pathname) || isPublicDocumentPath(record, url.pathname))
  ) return "SAME_ORIGIN_PUBLIC_REDIRECT";
  return "OTHER";
}

function navigationDiagnostic(
  record: GuardRecord,
  url: URL,
  method: string,
): BlockedNavigationDiagnostic {
  const hash = createHash("sha256")
    .update(`${method}\u0000${comparableHref(url)}`)
    .digest("hex");
  return {
    category: blockedNavigationCategory(record, url, method),
    hash: `sha256:${hash}`,
  };
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return found?.[1] ?? "";
}

function requestFields(request: GuardedRequest): URLSearchParams | null {
  const contentType = headerValue(request.headers, "content-type");
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(contentType)) return null;
  return request.postData === undefined ? null : new URLSearchParams(request.postData);
}

function fieldsExactlyAllowed(
  fields: URLSearchParams,
  transition: Extract<ProvinceTransition, { method: "POST" }>,
): boolean {
  const entries = [...fields.entries()];
  const provinceEntries = entries.filter(([key]) => key === transition.provinceField);
  if (provinceEntries.length !== 1 || provinceEntries[0]![1] !== transition.provinceValue) {
    return false;
  }
  if (!entries.every(([key, value]) =>
    Object.prototype.hasOwnProperty.call(transition.allowedFields, key) &&
    transition.allowedFields[key]!.includes(value),
  )) return false;
  return Object.entries(transition.allowedFields).every(([key, expected]) => {
    const actual = fields.getAll(key);
    if (actual.length !== expected.length) return false;
    const remaining = [...expected];
    for (const value of actual) {
      const index = remaining.indexOf(value);
      if (index < 0) return false;
      remaining.splice(index, 1);
    }
    return remaining.length === 0;
  });
}

function allowedProvinceTransition(
  record: GuardRecord,
  url: URL,
  method: string,
  request: GuardedRequest,
): boolean {
  const transition = record.transition;
  if (!transition || url.origin !== record.origin || !PUBLIC_CITAR_PATTERN.test(url.pathname)) {
    return false;
  }

  if (transition.method === "GET") {
    return method === "GET" &&
      comparableHref(url) === transition.actionHref &&
      requestHasNoBody(request);
  }

  if (
    method !== "POST" ||
    comparableHref(new URL(transition.actionHref)) !== comparableHref(
      new URL(`${url.origin}${url.pathname}${new URL(transition.actionHref).search}`),
    )
  ) return false;

  const fields = requestFields(request);
  return url.search === new URL(transition.actionHref).search &&
    fields !== null && fieldsExactlyAllowed(fields, transition);
}

function allowedProvenPublicRedirect(
  record: GuardRecord,
  event: FetchRequestPaused,
  url: URL,
  method: string,
  request: GuardedRequest,
  mainDocument: boolean,
): boolean {
  const pending = record.pendingPublicRedirect;
  if (!pending || event.redirectedRequestId !== pending.requestId) return false;
  delete record.pendingPublicRedirect;
  const source = new URL(pending.actionHref);
  return mainDocument &&
    method === "GET" &&
    requestHasNoBody(request) &&
    url.origin === record.origin &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    !FINAL_ENDPOINT_PATTERN.test(url.pathname) &&
    PUBLIC_CITAR_PATTERN.test(url.pathname) &&
    url.pathname === source.pathname &&
    url.search === "";
}

function strippedRequestHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const safe = { ...headers };
  for (const name of [
    "cookie",
    "referer",
    "referrer",
    "authorization",
    "proxy-authorization",
  ]) delete safe[name];
  return safe;
}

function cdpHeaders(headers: Readonly<Record<string, string>>): Array<{ name: string; value: string }> {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function allowedStaticRequest(record: GuardRecord, url: URL, resourceType: string): boolean {
  if (!SAFE_STATIC_TYPES.has(resourceType) || !SAFE_STATIC_EXTENSION.test(url.pathname)) {
    return false;
  }
  if (url.origin === record.origin) return url.pathname.startsWith(record.sourceDirectory);
  return CDN_RULES[url.origin]?.has(resourceType) ?? false;
}

function allowedPublicBootRequest(
  record: GuardRecord,
  url: URL,
  method: string,
  resourceType: string,
  isSubframe: boolean,
): boolean {
  return !isSubframe &&
    method === "GET" &&
    url.origin === record.origin &&
    /^(?:\/TSPD\/(?:[a-f0-9]{32,})?)$/i.test(url.pathname) &&
    (resourceType === "script" || resourceType === "xhr");
}

async function deriveTransition(
  record: GuardRecord,
  optionValue: string,
): Promise<{ transition?: ProvinceTransition; failureReason?: ProvinceTransitionFailureReason }> {
  const derivation = await record.allowedPage.evaluate((selectedValue): DomTransitionDerivation => {
    const sensitiveName = /(?:document|dni|nie|pasaport|email|correo|telefon|movil|fecha|hora|slot|session|token|case|locator|localizador)/i;
    const actionName = /(?:action|accion|command|book|reserv|confirm|final|submit|grabar|guardar|solicitar)/i;
    const candidates = Array.from(document.querySelectorAll("select")).filter((node) =>
      Array.from((node as HTMLSelectElement).options).some((option) => option.value === selectedValue),
    ) as HTMLSelectElement[];
    if (candidates.length === 0) return { failureReason: "PROVINCE_SELECT_MISMATCH" };
    if (candidates.length !== 1) return { failureReason: "MULTIPLE_PROVINCE_SELECTS" };
    const select = candidates[0]!;
    const selectedOption = Array.from(select.options).find((option) =>
      option.value === selectedValue && !option.disabled
    );
    if (!selectedOption || select.disabled || sensitiveName.test(select.name)) {
      return { failureReason: "UNSAFE_VISIBLE_FIELD" };
    }
    if (selectedValue.startsWith("/")) {
      try {
        return { proof: {
          method: "GET",
          actionHref: new URL(selectedOption.value, document.baseURI).href,
        } };
      } catch {
        return { failureReason: "ACTION_MISMATCH" };
      }
    }
    const form = select.form;
    if (!form) return { failureReason: "ACTION_MISMATCH" };
    const method = (form.method || "get").toUpperCase();
    if (method !== "POST") return { failureReason: "ACTION_MISMATCH" };
    if (form.enctype && form.enctype !== "application/x-www-form-urlencoded") {
      return { failureReason: "ACTION_MISMATCH" };
    }
    if (select.disabled || !select.name || sensitiveName.test(select.name)) {
      return { failureReason: "UNSAFE_VISIBLE_FIELD" };
    }

    const submitControls = Array.from(form.elements).filter((element) => {
      if (!(element instanceof HTMLInputElement || element instanceof HTMLButtonElement)) return false;
      if (element.disabled) return false;
      return (element.getAttribute("type") ||
        (element instanceof HTMLButtonElement ? "submit" : "text")).toLowerCase() === "submit";
    }) as Array<HTMLInputElement | HTMLButtonElement>;
    if (submitControls.length !== 1) return { failureReason: "SUBMIT_MISMATCH" };
    const submit = submitControls[0]!;
    const submitText = (submit instanceof HTMLInputElement ? submit.value : submit.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    const submitId = submit.id.toLowerCase();
    if (
      !(/^(?:aceptar|continuar)$/.test(submitText) || submitId === "btnaceptar") ||
      /entrar|solicitar|confirmar|finalizar|citar/.test(`${submitText} ${submitId}`)
    ) return { failureReason: "SUBMIT_MISMATCH" };

    const allowedFields: Record<string, string[]> = { [select.name]: [selectedValue] };
    for (const element of Array.from(form.elements)) {
      if (element === select || !(element instanceof HTMLElement)) continue;
      if (element instanceof HTMLTextAreaElement || element.isContentEditable) {
        return { failureReason: "UNSAFE_VISIBLE_FIELD" };
      }
      if (element instanceof HTMLSelectElement && !element.disabled && element.name) {
        return { failureReason: "EXTRA_ENABLED_SELECT" };
      }
      if (!(element instanceof HTMLInputElement || element instanceof HTMLButtonElement)) continue;
      if (element.disabled) continue;
      const type = (element.getAttribute("type") || (element instanceof HTMLButtonElement ? "submit" : "text")).toLowerCase();
      if (element === submit) {
        if (!element.name) continue;
        const publicSubmitName = /^(?:btnaceptar|continue|continuar)$/i.test(element.name);
        const publicSubmitValue = /^(?:accept|aceptar|continue|continuar)$/i.test(element.value);
        if (!publicSubmitName || !publicSubmitValue) return { failureReason: "SUBMIT_MISMATCH" };
        allowedFields[element.name] = [element.value];
        continue;
      }
      if (["submit", "button", "reset"].includes(type)) {
        return { failureReason: "SUBMIT_MISMATCH" };
      }
      if (type === "hidden") {
        if (!element.name) continue;
        if (element.value !== "" && (actionName.test(element.name) || sensitiveName.test(element.name))) {
          return { failureReason: "NONEMPTY_HIDDEN_FIELD" };
        }
        allowedFields[element.name] = [element.value];
        continue;
      }
      return { failureReason: "UNSAFE_VISIBLE_FIELD" };
    }
    return { proof: {
      method: "POST",
      actionHref: form.action,
      provinceField: select.name,
      allowedFields,
    } };
  }, optionValue).catch((): DomTransitionDerivation => ({ failureReason: "ACTION_MISMATCH" }));

  if (derivation.proof) {
    const action = new URL(derivation.proof.actionHref, record.sourceHref);
    if (
      action.origin !== record.origin ||
      action.username !== "" ||
      action.password !== "" ||
      action.hash !== "" ||
      !PUBLIC_CITAR_PATTERN.test(action.pathname)
    ) {
      return { failureReason: "ACTION_MISMATCH" };
    }
    if (derivation.proof.method === "GET") {
      if (!/^\?p=(?:[1-9]|[1-4][0-9]|5[0-2])&locale=es$/.test(action.search)) {
        return { failureReason: "ACTION_MISMATCH" };
      }
      return { transition: {
        method: "GET",
        actionHref: comparableHref(action),
        provinceValue: optionValue,
      } };
    }
    return { transition: {
      method: "POST",
      actionHref: comparableHref(action),
      provinceValue: optionValue,
      provinceField: derivation.proof.provinceField,
      allowedFields: derivation.proof.allowedFields,
    } };
  }
  return derivation.failureReason === undefined ? {} : { failureReason: derivation.failureReason };
}

export async function ensureReadOnlyNetworkGuard(
  page: Page,
  sourceUrl: string,
): Promise<ReadOnlyNetworkGuard> {
  const context = page.context();
  const existing = guards.get(context);
  if (existing) {
    let requestedOrigin: string | undefined;
    try {
      const requested = new URL(sourceUrl);
      if (["http:", "https:"].includes(requested.protocol)) requestedOrigin = requested.origin;
    } catch {
      requestedOrigin = undefined;
    }
    if (existing.allowedPage !== page || (requestedOrigin && existing.origin !== requestedOrigin)) {
      throw new Error("READ_ONLY_GUARD_SCOPE_MISMATCH");
    }
    return existing.api;
  }

  const source = new URL(sourceUrl);
  if (!["http:", "https:"].includes(source.protocol)) {
    return {
      armProvinceTransition: async () => false,
      blockedNavigationDiagnostic: () => undefined,
      observedTransitionCount: () => 0,
      resetToEntry: () => undefined,
      transitionFailureReason: () => undefined,
      violationReason: () => undefined,
    };
  }

  let record!: GuardRecord;
  const api: ReadOnlyNetworkGuard = {
    armProvinceTransition: async (optionValue) => {
      delete record.transition;
      delete record.transitionFailure;
      const derivation = await deriveTransition(record, optionValue);
      if (!derivation.transition) {
        if (derivation.failureReason !== undefined) {
          record.transitionFailure = derivation.failureReason;
        }
        return false;
      }
      record.transition = derivation.transition;
      return true;
    },
    blockedNavigationDiagnostic: () => record.blockedNavigationDiagnostic,
    observedTransitionCount: () => record.observedTransitionCount,
    resetToEntry: () => {
      delete record.transition;
      delete record.transitionFailure;
      delete record.pendingPublicRedirect;
      delete record.blockedNavigationDiagnostic;
      record.observedTransitionCount = 0;
    },
    transitionFailureReason: () => record.transitionFailure,
    violationReason: () => record.violation,
  };
  record = {
    allowedPage: page,
    origin: source.origin,
    sourcePath: source.pathname,
    sourceDirectory: sourceDirectory(source.pathname),
    sourceHref: comparableHref(source),
    observedTransitionCount: 0,
    api,
  };
  guards.set(context, record);

  const cdp: CDPSession = await context.newCDPSession(page);
  await cdp.send("Page.enable");
  const frameTree = await cdp.send("Page.getFrameTree") as {
    frameTree: { frame: { id: string } };
  };
  const mainFrameId = frameTree.frameTree.frame.id;
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "*", requestStage: "Request" }],
  });

  const handlePausedRequest = async (event: FetchRequestPaused): Promise<void> => {
    let blockedBackgroundTspdTelemetry = false;
    try {
      const url = new URL(event.request.url);
      const method = event.request.method.toUpperCase();
      const resourceType = event.resourceType.toLowerCase();
      const mainDocument = resourceType === "document" && event.frameId === mainFrameId;
      const subframeDocument = resourceType === "document" && !mainDocument;
      const isSubframe = event.frameId !== undefined && event.frameId !== mainFrameId;
      const request: GuardedRequest = {
        method,
        headers: event.request.headers,
        ...(event.request.postData === undefined ? {} : { postData: event.request.postData }),
      };
      const publicEntry =
        method === "GET" &&
        url.origin === record.origin &&
        (comparableHref(url) === record.sourceHref ||
          (url.search === "" && isPublicDocumentPath(record, url.pathname)));
      const provinceTransition = allowedProvinceTransition(record, url, method, request);
      const provenPublicRedirect = allowedProvenPublicRedirect(
        record,
        event,
        url,
        method,
        request,
        mainDocument,
      );
      if (provinceTransition) {
        record.pendingPublicRedirect = {
          requestId: event.requestId,
          actionHref: record.transition!.actionHref,
        };
        record.observedTransitionCount += 1;
        delete record.transition;
      }
      const staticRequest = method === "GET" && allowedStaticRequest(record, url, resourceType);
      const publicBootRequest = allowedPublicBootRequest(
        record,
        url,
        method,
        resourceType,
        isSubframe,
      );
      const allowed =
        !subframeDocument &&
        !FINAL_ENDPOINT_PATTERN.test(url.pathname) &&
        ((mainDocument && (publicEntry || provinceTransition || provenPublicRedirect)) ||
          (!mainDocument && !isSubframe && (staticRequest || publicBootRequest)));

      if (!allowed) {
        blockedBackgroundTspdTelemetry =
          !mainDocument &&
          !isSubframe &&
          method === "POST" &&
          url.origin === record.origin &&
          tspdPath(url.pathname) &&
          (resourceType === "fetch" || resourceType === "xhr");
        const critical =
          !blockedBackgroundTspdTelemetry &&
          (mainDocument || method !== "GET" || FINAL_ENDPOINT_PATTERN.test(url.pathname));
        if (critical) {
          record.blockedNavigationDiagnostic ??= navigationDiagnostic(record, url, method);
          record.violation ??= mainDocument && url.origin !== record.origin
            ? "CROSS_ORIGIN_REDIRECT"
            : "UNSAFE_REQUEST_BLOCKED";
        }
        await cdp.send("Fetch.failRequest", {
          requestId: event.requestId,
          errorReason: "BlockedByClient",
        });
        return;
      }

      const headers = url.origin === record.origin
        ? undefined
        : cdpHeaders(strippedRequestHeaders(event.request.headers));
      await cdp.send("Fetch.continueRequest", {
        requestId: event.requestId,
        ...(headers === undefined ? {} : { headers }),
      });
    } catch {
      if (
        !blockedBackgroundTspdTelemetry &&
        (event.resourceType.toLowerCase() === "document" || event.request.method.toUpperCase() !== "GET")
      ) {
        record.violation ??= "UNSAFE_REQUEST_BLOCKED";
      }
      await cdp.send("Fetch.failRequest", {
        requestId: event.requestId,
        errorReason: "BlockedByClient",
      }).catch(() => undefined);
    }
  };
  cdp.on("Fetch.requestPaused", (rawEvent) => {
    void handlePausedRequest(rawEvent as FetchRequestPaused);
  });

  await context.routeWebSocket("**/*", (webSocket: WebSocketRoute) => {
    record.violation = "WEBSOCKET_BLOCKED";
    webSocket.close({ code: 1008, reason: "public-read-only" });
  });
  context.on("serviceworker", () => {
    record.violation = "SERVICE_WORKER_PRESENT";
  });
  if (context.serviceWorkers().length > 0) record.violation = "SERVICE_WORKER_PRESENT";
  context.on("page", (candidate) => {
    if (candidate === record.allowedPage) return;
    record.violation = "POPUP_BLOCKED";
    void candidate.close().catch(() => undefined);
  });
  return api;
}

export async function launchScoutChromium(
  options: Omit<LaunchOptions, "channel">,
): Promise<Browser> {
  try {
    return await stealthChromium.launch(options);
  } catch {
    return stealthChromium.launch({ ...options, channel: "chrome" });
  }
}

class PublicEntryNavigationError extends Error {
  readonly code:
    | "CROSS_ORIGIN_REDIRECT"
    | "NAVIGATION_FAILED"
    | "READ_ONLY_GUARD_TRIGGERED";

  constructor(code: PublicEntryNavigationError["code"], cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause });
    this.name = "PublicEntryNavigationError";
    this.code = code;
  }
}

export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return undefined;
  return Math.max(0, instant - now);
}

function documentStatus(response: Response | null): number | null {
  if (response === null) return null;
  return response.request().resourceType() === "document" ? response.status() : null;
}

/**
 * Opens the public page behind the scout's deny-by-default read-only request
 * guard. Interactive booking flows must use LiveAppointmentNavigator instead;
 * an unarmed Aceptar submission is intentionally blocked by this guard.
 */
export async function openPublicEntry(
  page: Page,
  sourceUrl = ICPPLUS_ENTRY_URL,
  timeoutMs = 30_000,
): Promise<OpenEntryResult> {
  const guard = await ensureReadOnlyNetworkGuard(page, sourceUrl);
  guard.resetToEntry();
  const expectedOrigin = new URL(sourceUrl).origin;
  let latestStatus: number | null = null;
  const onResponse = (response: Response): void => {
    if (response.frame() === page.mainFrame() && response.request().resourceType() === "document") {
      latestStatus = response.status();
    }
  };
  page.on("response", onResponse);

  try {
    let response: Response | null;
    try {
      response = await page.goto(sourceUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    } catch (error) {
      const violation = guard.violationReason();
      if (violation === "CROSS_ORIGIN_REDIRECT" || violation === "UNKNOWN_ORIGIN_BLOCKED") {
        throw new PublicEntryNavigationError("CROSS_ORIGIN_REDIRECT", error);
      }
      if (violation !== undefined) {
        throw new PublicEntryNavigationError("READ_ONLY_GUARD_TRIGGERED", error);
      }
      throw new PublicEntryNavigationError("NAVIGATION_FAILED", error);
    }
    latestStatus = documentStatus(response) ?? latestStatus;
    const retryAfterMs = parseRetryAfter(
      response === null ? null : await response.headerValue("retry-after"),
    );
    const actualUrl = new URL(page.url());
    if (actualUrl.origin !== expectedOrigin) {
      throw new PublicEntryNavigationError("CROSS_ORIGIN_REDIRECT");
    }
    return {
      httpStatus: latestStatus,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  } finally {
    page.off("response", onResponse);
  }
}
