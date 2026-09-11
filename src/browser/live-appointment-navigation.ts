import { createHash, createHmac, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";

import type {
  APIResponse,
  CDPSession,
  Download,
  Frame,
  Locator,
  Page,
  Request,
  Response,
  Route,
} from "playwright";

import type { AppointmentCandidate } from "../booking/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  PageState,
  type BookingCase,
} from "../domain/index.js";
import type { ErrorEvidence } from "../errors/index.js";
import { ExistingAppointmentExtractor } from "../extraction/index.js";
import {
  findSemanticControl,
  identityDocumentInput,
  identityNameInput,
  findUniqueSelectByContext,
  requireSemanticControl,
  resolveDependentProcedureSelection,
  selectAnyOfficeOrRandomUsableOption,
  selectAnyOfficeOption,
  selectOptionBySemanticTarget,
  waitForPreferredSemanticControl,
  waitForSemanticControl,
  type RandomIndex,
  type SemanticControlSpec,
} from "../handlers/index.js";
import {
  CAPABILITY_NAMES,
  CapabilityExtractor,
  PageRecognizer,
  hasCapability,
  normalizeText,
  type PageCapabilities,
} from "../recognition/index.js";
import type {
  ActionScreenshotLabel,
  PageChangeObserver,
} from "../observability/index.js";
import {
  BrowserActionSequence,
  type BrowserActionSleep,
  type RunBoundBrowserContext,
} from "../runtime/index.js";
import { receiptHasExpectedLocator } from "../receipt/verified-pdf-exporter.js";
import { ICPPLUS_ENTRY_URL } from "./public-entry.js";

export type LiveNavigationErrorCode =
  | "DEADLINE_EXCEEDED"
  | "TRANSITION_LIMIT"
  | "DWELL_EXCEEDED"
  | "NO_PROGRESS"
  | "POSTCONDITION_FAILED"
  | "NAVIGATION_FAILED"
  | "PROXY_TRANSPORT_ERROR"
  | "NETWORK_TIMEOUT"
  | "UNSAFE_OPTIONS_ACTION"
  | "UNRECOGNIZED_RESULT"
  | "AMBIGUOUS_RESULT"
  | "EMPTY_RESULT_WITHOUT_PROOF"
  | "RECEIPT_UNCONFIRMED"
  | "RECEIPT_ENTRY_NOT_UNIQUE"
  | "RECEIPT_CROSS_ORIGIN"
  | "RECEIPT_OVERSIZE"
  | "RECEIPT_FORMAT_INVALID"
  | "RECEIPT_FETCH_FAILED"
  | "RECEIPT_POPUP_NOT_OPENED"
  | "INTERACTION_REQUIRED"
  | "RATE_LIMITED"
  | "BLOCKED"
  | "UNHEALTHY_PAGE"
  | "PROCEDURE_UNAVAILABLE"
  | "FLAGGED"
  | "FLAG_CODR"
  | "NO_SLOTS";

export interface ShadowBanEvidence {
  readonly operationCode: string;
  readonly occurredAt: string;
  /** The code/time pair came from the official structured appointment DOM. */
  readonly provenance?: "OFFICIAL_STRUCTURED_DOM";
}

export interface ShadowBanDetection {
  readonly hasOperationCode?: true;
  readonly evidence?: ShadowBanEvidence;
}

/** Contains a bounded category only; page text and URLs are deliberately excluded. */
export class LiveNavigationError extends Error {
  public constructor(
    readonly code: LiveNavigationErrorCode,
    readonly shadowBanEvidence?: ShadowBanEvidence,
  ) {
    super(code);
    this.name = "LiveNavigationError";
  }
}

export interface LiveAppointmentNavigatorOptions {
  readonly publicEntryUrl: string;
  /** Exact action URL of the official POST form that opens ICPPlus. */
  readonly procedureEntryUrl?: string;
  /**
   * The initial request is going through a configured proxy. If that request
   * never receives any response, the proxy itself is treated as unresponsive.
   */
  readonly initialRequestUsesProxy?: boolean;
  /**
   * Runs only after an ambiguous browser timeout. true proves the proxy
   * answered, so the target is cooled instead of disabling a healthy proxy.
   */
  readonly proxyResponsivenessCheck?: () => Promise<boolean>;
  readonly actionDelayMs?: number;
  readonly actionSleep?: BrowserActionSleep;
  /** Reuse one run-level sequence when navigation and adapter actions share a Page. */
  readonly actionSequence?: BrowserActionSequence;
  readonly deadlineMs?: number;
  readonly transitionDwellMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxTransitions?: number;
  readonly maxNoProgressPolls?: number;
  readonly maxReceiptBytes?: number;
  readonly maxReceiptRedirects?: number;
  /** Optional 32+ byte runtime secret; otherwise an in-memory key is generated. */
  readonly fingerprintKey?: Uint8Array;
  readonly clock?: () => Date;
  /** Monotonic deadline clock, deliberately separate from proof timestamps. */
  readonly monotonicNow?: () => number;
  readonly capabilityExtractor?: Pick<CapabilityExtractor, "extract">;
  readonly pageRecognizer?: Pick<PageRecognizer, "recognize">;
  readonly appointmentExtractor?: Pick<ExistingAppointmentExtractor, "extract">;
  readonly pageChangeObserver?: PageChangeObserver;
  readonly randomOfficeIndex?: RandomIndex;
  readonly beforeProcedureSubmit?: (page: Page, procedure: Locator) => Promise<void>;
}

export interface BoundNavigationInput {
  readonly session: RunBoundBrowserContext;
  readonly bookingCase: BookingCase;
  readonly runId: string;
  /** The browser loaded the exact public entry before Playwright attached. */
  readonly preloadedEntry?: boolean;
}

export interface NavigationProof {
  readonly state: PageState.OPTIONS;
  readonly fingerprint: string;
  readonly observedAt: string;
  readonly transitions: number;
}

export interface AuthoritativeLookupProof {
  readonly state:
    | PageState.CONFIRMED
    | PageState.RECEIPT
    | PageState.UNKNOWN_PAGE;
  readonly fingerprint: string;
  readonly checkedAt: string;
  readonly candidates: readonly AppointmentCandidate[];
  readonly explicitEmpty: boolean;
}

export interface CreateResetProof {
  readonly state: PageState.PROVINCE;
  readonly fingerprint: string;
  readonly observedAt: string;
  readonly slotMarkerCleared: true;
}

export type AuthoritativeBaselineOutcome =
  | {
      readonly kind: "AUTHORITATIVE";
      readonly proof: AuthoritativeLookupProof;
      readonly reset?: CreateResetProof;
    }
  | { readonly kind: "ACTION_REQUIRED"; readonly reason: "RESET_UNPROVEN" };

export interface ReceiptFetchInput extends BoundNavigationInput {
  readonly locator: string;
  readonly maxBytes?: number;
}

interface NavigationBudget {
  deadlineAt: number;
  readonly now: () => number;
  readonly actions: BrowserActionSequence;
  transitions: number;
  officeSelectionSubmitted: boolean;
  requestSequence: number;
  navigationSequence: number;
  criticalProxyFailure: boolean;
  proxyTransportFailure: boolean;
  tunnelProxyErrorPage: boolean;
  actionRequestSequence: number;
  actionNavigationSequence: number;
}

const ICP_CANONICAL_ORIGIN = new URL(ICPPLUS_ENTRY_URL).origin;
const ICP_RESULT_PATH_PATTERN =
  /^\/(?:icpplus|icpplustieb|icpco)\/(?:accitar|acofertarcita|acverformulario)\/?$/i;
const ICP_DOCUMENT_PATH_PATTERN =
  /^\/(?:icpplus|icpplustieb|icpco)\/(?:index(?:\.html)?|citar|accitar|acofertarcita|acverformulario|acvalidarentrada|acentrada|acinfo|acgrabar(?:cita)?|acconfirmar(?:cita)?|acfinalizar|acguardar|acsolicitar)\/?$/i;
const FLAGGED_EVIDENCE_PROOFS = new WeakSet<object>();
const EXPLICIT_PROXY_REJECTION_PROOFS = new WeakSet<object>();

interface ShadowBanDomExtraction {
  readonly operationCode: string;
  readonly occurredAt: string;
}

function canonicalIcpDocument(rawUrl: string, pathPattern: RegExp): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    url.origin !== ICP_CANONICAL_ORIGIN ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    !pathPattern.test(url.pathname)
  ) return null;
  const path = url.pathname.replace(/\/+$/, "").toLocaleLowerCase("en") || "/";
  return `${ICP_CANONICAL_ORIGIN}${path}`;
}

function trustedShadowBanResultUrl(pageUrl: string): boolean {
  return canonicalIcpDocument(pageUrl, ICP_RESULT_PATH_PATTERN) !== null;
}

function mintShadowBanEvidence(
  extraction: ShadowBanDomExtraction,
): ShadowBanEvidence {
  const evidence: ShadowBanEvidence = Object.freeze({
    operationCode: extraction.operationCode,
    occurredAt: extraction.occurredAt,
    provenance: "OFFICIAL_STRUCTURED_DOM",
  });
  FLAGGED_EVIDENCE_PROOFS.add(evidence);
  return evidence;
}

/**
 * Extracts operation evidence from the current page's visible, structured
 * DOM. The legacy string overload below intentionally fails closed.
 */
export function extractShadowBanEvidence(page: Page): Promise<ShadowBanEvidence | null>;
/** @deprecated Plain strings cannot produce destructive evidence. */
export function extractShadowBanEvidence(pageUrl: string, bodyText: string): null;
export function extractShadowBanEvidence(
  pageOrUrl: Page | string,
  _bodyText?: string,
): Promise<ShadowBanEvidence | null> | null {
  if (typeof pageOrUrl === "string") return null;
  return (async (): Promise<ShadowBanEvidence | null> => {
    if (!trustedShadowBanResultUrl(pageOrUrl.url())) return null;
    let extraction: ShadowBanDomExtraction | null;
    try {
      extraction = await pageOrUrl.evaluate(() => {
        const normalizeLabel = (value: string): string => value
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[.:：]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .toLocaleLowerCase("en");
        const visible = (element: Element): boolean => {
          if (!(element instanceof HTMLElement)) return false;
          if (element.closest(
            "[hidden], [aria-hidden=\"true\"], footer, header, nav, aside, " +
            "[role=\"contentinfo\"], [role=\"complementary\"], " +
            "[role=\"navigation\"], [id*=\"help\" i], [class*=\"help\" i], " +
            "[id*=\"support\" i], [class*=\"support\" i], " +
            "[id*=\"ayuda\" i], [class*=\"ayuda\" i], " +
            "[id*=\"soporte\" i], [class*=\"soporte\" i], " +
            "[id*=\"footer\" i], [class*=\"footer\" i]",
          )) return false;
          const style = getComputedStyle(element);
          return element.getClientRects().length > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0";
        };
        const pairPattern = /([A-F0-9]{32}mol[1-9]\d*)\s+(\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2}:\d{2})(?!\d)/ig;
        const pairs: ShadowBanDomExtraction[] = [];
        const addPair = (label: Element, value: Element): void => {
          if (!visible(label) || !visible(value)) return;
          const labelText = label.getAttribute("aria-label") ?? label.textContent ?? "";
          if (normalizeLabel(labelText) !== "cod oper") return;
          const valueText = (value.textContent ?? "").replace(/\s+/g, " ").trim();
          pairPattern.lastIndex = 0;
          const matches = [...valueText.matchAll(pairPattern)];
          if (matches.length !== 1) return;
          const match = matches[0]!;
          if (match[1] === undefined || match[2] === undefined) return;
          pairs.push({ operationCode: match[1], occurredAt: match[2] });
        };
        for (const label of Array.from(document.querySelectorAll(
          "label, dt, th, [role=\"term\"], [aria-label]",
        ))) {
          if (!visible(label)) continue;
          const tag = label.tagName.toLowerCase();
          if (tag === "dt") {
            const value = label.nextElementSibling;
            if (value?.tagName.toLowerCase() === "dd" &&
                value.parentElement === label.parentElement) addPair(label, value);
            continue;
          }
          if (tag === "th") {
            const row = label.closest("tr");
            const value = row === null
              ? null
              : Array.from(row.children).find((candidate) =>
                candidate !== label &&
                ["td", "th"].includes(candidate.tagName.toLowerCase()),
              ) ?? null;
            if (value !== null) addPair(label, value);
            continue;
          }
          if (label.getAttribute("role") === "term") {
            const value = label.nextElementSibling;
            if (value !== null &&
                (value.getAttribute("role") === "definition" ||
                  value.parentElement === label.parentElement)) addPair(label, value);
            continue;
          }
          const fieldId = label.getAttribute("for");
          if (tag === "label" && fieldId !== null && fieldId !== "") {
            const field = document.getElementById(fieldId);
            if (field !== null) addPair(label, field);
          }
          const value = label.nextElementSibling;
          if (value !== null) addPair(label, value);
        }
        const unique = new Map<string, ShadowBanDomExtraction>();
        for (const pair of pairs) {
          unique.set(`${pair.operationCode}\u0000${pair.occurredAt}`, pair);
        }
        return unique.size === 1 && pairs.length === 1
          ? [...unique.values()][0] ?? null
          : null;
      });
    } catch {
      return null;
    }
    if (
      extraction === null ||
      typeof extraction !== "object" ||
      typeof extraction.operationCode !== "string" ||
      !/^[A-F0-9]{32}mol[1-9]\d*$/i.test(extraction.operationCode) ||
      typeof extraction.occurredAt !== "string" ||
      !validSpanishTimestamp(extraction.occurredAt)
    ) return null;
    if (!trustedShadowBanResultUrl(pageOrUrl.url())) return null;
    return mintShadowBanEvidence(extraction);
  })();
}

export function extractShadowBanDetection(page: Page): Promise<ShadowBanDetection | null>;
export function extractShadowBanDetection(pageUrl: string, bodyText: string): ShadowBanDetection | null;
export function extractShadowBanDetection(
  pageOrUrl: Page | string,
  bodyText?: string,
): Promise<ShadowBanDetection | null> | ShadowBanDetection | null {
  if (typeof pageOrUrl === "string") {
    return legacyShadowBanDetection(pageOrUrl, bodyText ?? "");
  }
  return (async () => {
    if (!trustedShadowBanResultUrl(pageOrUrl.url())) return null;
    const evidence = await extractShadowBanEvidence(pageOrUrl);
    if (evidence !== null) return { evidence, hasOperationCode: true };
    // Restore the committed detector's visible-text rules. Inline Cod. Oper.
    // text on the real result page is not necessarily a semantic label/value
    // pair. Classification does not itself authorize profile deletion.
    for (const read of [
      () => pageOrUrl.locator("body").innerText({ timeout: 1_000 }),
      () => pageOrUrl.evaluate(() => document.body?.innerText ?? ""),
    ]) {
      try {
        const text = await read();
        const detection = legacyShadowBanDetection(pageOrUrl.url(), text);
        if (detection !== null) return detection;
      } catch {
        // Preserve the previous second DOM-reading strategy.
      }
    }
    return null;
  })();
}

function legacyShadowBanDetection(pageUrl: string, bodyText: string): ShadowBanDetection | null {
  if (!trustedShadowBanResultUrl(pageUrl)) return null;
  const match = bodyText.match(
    /Cod\.\s*Oper\.:\s*([A-F0-9]{32}mol[1-9]\d*)(?![A-Za-z0-9])\s+(\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2}:\d{2})(?!\d)/i,
  );
  if (match !== null && validSpanishTimestamp(match[2]!)) {
    return { evidence: { operationCode: match[1]!, occurredAt: match[2]! }, hasOperationCode: true };
  }
  if (/\bcod oper\b/.test(normalizeText(bodyText))) return { hasOperationCode: true };
  return bodyText.split(/[.!?;\r\n]+/).some((segment) =>
    normalizeText(segment) === "en breve la oficina pondra a su disposicion nuevas citas",
  ) ? {} : null;
}

/**
 * Checks the complete, provenance-bearing shadow-ban proof before it reaches
 * any destructive route/Profile operation.  Callers must not treat a
 * marker-only detection or an unlabelled object as equivalent evidence.
 */
export function isValidShadowBanEvidence(
  value: unknown,
): value is ShadowBanEvidence {
  if (value === null || typeof value !== "object" ||
      !FLAGGED_EVIDENCE_PROOFS.has(value)) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.provenance === "OFFICIAL_STRUCTURED_DOM" &&
    typeof candidate.operationCode === "string" &&
    /^[A-F0-9]{32}mol[1-9]\d*$/i.test(candidate.operationCode) &&
    typeof candidate.occurredAt === "string" &&
    validSpanishTimestamp(candidate.occurredAt);
}

export function readShadowBanEvidence(
  page: Page,
): Promise<ShadowBanEvidence | null>;
/** @deprecated Plain readers cannot produce destructive evidence. */
export function readShadowBanEvidence(
  pageUrl: string,
  readers: readonly (() => Promise<string>)[],
): Promise<null>;
export function readShadowBanEvidence(
  pageOrUrl: Page | string,
  _readers?: readonly (() => Promise<string>)[],
): Promise<ShadowBanEvidence | null> {
  if (typeof pageOrUrl === "string") return Promise.resolve(null);
  return extractShadowBanEvidence(pageOrUrl);
}

export function readShadowBanDetection(page: Page): Promise<ShadowBanDetection | null>;
export function readShadowBanDetection(
  pageUrl: string,
  readers: readonly (() => Promise<string>)[],
): Promise<ShadowBanDetection | null>;
export async function readShadowBanDetection(
  pageOrUrl: Page | string,
  readers?: readonly (() => Promise<string>)[],
): Promise<ShadowBanDetection | null> {
  if (typeof pageOrUrl === "string") {
    if (!trustedShadowBanResultUrl(pageOrUrl)) return null;
    for (const read of readers ?? []) {
      try {
        const detection = legacyShadowBanDetection(pageOrUrl, await read());
        if (detection !== null) return detection;
      } catch {
        // Try the next DOM-reading strategy, as in the committed detector.
      }
    }
    return null;
  }
  return extractShadowBanDetection(pageOrUrl);
}

function validSpanishTimestamp(value: string): boolean {
  const match = value.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (match === null) return false;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 2000 || year > 2200 || hour > 23 || minute > 59 || second > 59) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

interface PageObservation {
  readonly state: PageState;
  readonly capabilities: PageCapabilities;
  readonly fingerprint: string;
  readonly explicitEmpty: boolean;
  readonly appointmentRecordCount: number;
  readonly documentReadyState: DocumentReadyState;
  readonly diagnostics: PageDiagnostics;
}

interface PageDiagnostics {
  readonly finalUrl: string;
  readonly matchedText: readonly string[];
  readonly cssFailureCount: number;
  readonly jsErrorCount: number;
  readonly rejectionPage: boolean;
  readonly classification: PageState;
}

const PROVINCE: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["Seleccione provincia", "Provincia"],
  labels: ["Seleccione provincia", "Provincia"],
  names: ["province", "provincia", "form"],
  ids: ["province", "provincia", "form"],
};

const OFFICE: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["Oficina", "Seleccione oficina", "Selecciona Oficina"],
  labels: ["Oficina", "Seleccione oficina", "Selecciona Oficina"],
  names: ["office", "oficina", "sede"],
  ids: ["office", "oficina", "sede"],
};

const ACCEPT: SemanticControlSpec = {
  role: "button",
  roleNames: ["Aceptar", "Continuar", "Siguiente"],
  names: ["accept", "aceptar", "continuar", "btnAceptar"],
  ids: ["accept", "aceptar", "continuar", "btnAceptar"],
  texts: ["Aceptar", "Continuar", "Siguiente"],
};

const INFORMATION_CONTINUE: SemanticControlSpec = {
  role: "button",
  roleNames: ["Entrar", "Continuar", "Aceptar"],
  names: ["entrar", "continuar", "btnSubmit"],
  ids: ["entrar", "continuar", "btnSubmit"],
  texts: ["Entrar", "Continuar", "Aceptar"],
};

const ACCESS_WITHOUT_CERTIFICATE: SemanticControlSpec = {
  ids: ["btnEntrar"],
  texts: [
    "Presentación sin Cl@ve",
    "Presentación sin Clave",
    "Sin certificado",
    "Acceso sin certificado",
  ],
  textSelector: "p, button, a[role=button], [role=button]",
};

const DOCUMENT_TYPE: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["Tipo de documento"],
  labels: ["Tipo de documento"],
  names: ["documentType", "tipoDocumento"],
  ids: ["documentType", "tipoDocumento"],
};

const DOCUMENT_NUMBER: SemanticControlSpec = {
  role: "textbox",
  roleNames: ["Número de documento", "Numero de documento", "NIE", "DNI", "Pasaporte"],
  labels: ["Número de documento", "Numero de documento", "NIE", "DNI", "Pasaporte"],
  names: ["documentNumber", "numeroDocumento", "nie", "dni", "pasaporte", "txtIdCitado"],
  ids: ["documentNumber", "numeroDocumento", "nie", "dni", "pasaporte", "txtIdCitado"],
};

const FULL_NAME: SemanticControlSpec = {
  role: "textbox",
  roleNames: ["Nombre completo", "Nombre y apellidos"],
  labels: ["Nombre completo", "Nombre y apellidos"],
  names: ["fullName", "nombre", "nombreCompleto", "txtDesCitado"],
  ids: ["fullName", "nombre", "nombreCompleto", "txtDesCitado"],
};

const NATIONALITY: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["País de nacionalidad", "Nacionalidad"],
  labels: ["País de nacionalidad", "Nacionalidad"],
  names: ["nationality", "nacionalidad", "pais", "txtPaisNac"],
  ids: ["nationality", "nacionalidad", "pais", "txtPaisNac"],
};

const CONSULT_APPOINTMENT: SemanticControlSpec = {
  role: "button",
  roleNames: ["Consultar Citas Confirmadas", "Consultar cita"],
  names: ["btnConsultar", "consultarCita"],
  ids: ["btnConsultar", "consultarCita"],
  texts: ["Consultar Citas Confirmadas", "Consultar cita"],
};

const SAFE_CONSULT_APPOINTMENT_LABELS = new Set([
  "consultar cita",
  "consultar citas confirmadas",
]);

const RECEIPT_CONTROL_TEXT = [
  "justificante",
  "descargar justificante",
  "resguardo",
  "descargar resguardo",
  "imprimir cita",
];

const POPUP_RECEIPT_CONTROL_TEXT = [
  "descargar justificante",
  "descargar resguardo",
  "descargar pdf",
];

const EXPLICIT_EMPTY_PATTERNS = [
  /\bno existe ninguna cita concertada\b/,
  /\bno existen citas concertadas\b/,
  /\bno tiene ninguna cita concertada\b/,
  /\bno tiene citas concertadas\b/,
  /\bno hay ninguna cita concertada\b/,
  /\bno se han encontrado citas concertadas\b/,
];

const SAFE_PROXY_ERROR_CODES = new Set([
  "ERR_INVALID_AUTH_CREDENTIALS",
  "ERR_NO_SUPPORTED_PROXIES",
  "ERR_PROXY_AUTH_UNSUPPORTED",
  "ERR_PROXY_CERTIFICATE_INVALID",
  "ERR_PROXY_CONNECTION_FAILED",
  "ERR_EMPTY_RESPONSE",
  "ERR_SOCKS_CONNECTION_FAILED",
  "ERR_TUNNEL_CONNECTION_FAILED",
  "PROXY_DNS_FAILED",
  "PROXY_HANDSHAKE_FAILED",
]);

const SAFE_NAVIGATION_ERROR_CODES = new Set([
  "ERR_ABORTED",
  "ERR_ADDRESS_INVALID",
  "ERR_ADDRESS_UNREACHABLE",
  "ERR_CONNECTION_ABORTED",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_FAILED",
  "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_TIMED_OUT",
  "ERR_EMPTY_RESPONSE",
  "ERR_FAILED",
  "ERR_INTERNET_DISCONNECTED",
  "ERR_NAME_NOT_RESOLVED",
  "ERR_NETWORK_CHANGED",
  "ERR_TIMED_OUT",
  ...SAFE_PROXY_ERROR_CODES,
]);

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer`);
  }
  return value;
}

function httpUrl(value: string, field = "publicEntryUrl"): URL {
  const url = new URL(value);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new TypeError(`${field} must be an HTTP(S) URL without credentials or query data`);
  }
  return url;
}

function assertPreloadedEntry(value: string, expected: URL): void {
  const actual = new URL(value);
  const actualPath = actual.pathname.replace(/;[^/]+/g, "").toLocaleLowerCase("en");
  if (
    actual.origin !== expected.origin ||
    actualPath !== expected.pathname.toLocaleLowerCase("en")
  ) throw new Error("preloaded entry does not match the configured public entry");
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function authoritativeCandidateFingerprint(
  key: Uint8Array,
  surfaceFingerprint: string,
  candidates: readonly AppointmentCandidate[],
): string {
  const canonicalCandidates = candidates.map((candidate) => JSON.stringify([
    candidate.locator,
    candidate.documentType,
    candidate.documentNumber,
    candidate.procedure,
    candidate.office,
    candidate.date,
    candidate.time,
  ])).sort();
  return `sha256:${createHmac("sha256", key)
    .update(JSON.stringify({ surfaceFingerprint, canonicalCandidates }))
    .digest("hex")}`;
}

function remainingMs(budget: NavigationBudget): number {
  return budget.deadlineAt - budget.now();
}

function requireRemaining(budget: NavigationBudget): number {
  const remaining = remainingMs(budget);
  if (remaining <= 0) throw new LiveNavigationError("DEADLINE_EXCEEDED");
  return remaining;
}

function boundTimeout(budget: NavigationBudget, requested: number): number {
  return Math.max(1, Math.floor(Math.min(requireRemaining(budget), requested)));
}

function isBrowserTimeout(value: unknown): boolean {
  return value instanceof Error &&
    (value.name === "TimeoutError" || /timeout/i.test(value.name));
}

function browserControlText(value: {
  readonly text: string;
  readonly value: string;
}): string {
  return normalizeText(value.value || value.text);
}

function validClock(clock: () => Date): string {
  const value = clock();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("clock returned an invalid Date");
  }
  return value.toISOString();
}

function safeReceiptMediaType(value: string | undefined): string {
  return (value ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

function safeContentLength(headers: Record<string, string>): number | undefined {
  const raw = headers["content-length"];
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new LiveNavigationError("RECEIPT_FORMAT_INVALID");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LiveNavigationError("RECEIPT_FORMAT_INVALID");
  }
  return value;
}

function validPdf(buffer: Buffer): boolean {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-";
}

function validHtml(buffer: Buffer): boolean {
  const prefix = buffer.subarray(0, Math.min(buffer.length, 1_024))
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  return prefix.startsWith("<!doctype html") || prefix.startsWith("<html");
}

function isTransientObservationError(error: unknown): boolean {
  return error instanceof Error &&
    /execution context was destroyed|cannot find context with specified id|most likely because of a navigation/i
      .test(error.message);
}

async function findProcedureOffice(page: Page): Promise<Locator | null> {
  return await findSemanticControl(page, OFFICE) ??
    await findUniqueSelectByContext(page, [
      "oficina",
      "seleccione oficina",
      "selecciona oficina",
      "sede",
    ]);
}

async function prepareProcedureSelection(
  page: Page,
  bookingCase: BookingCase,
  waitMs: number,
  actions: BrowserActionSequence,
  randomOfficeIndex: RandomIndex | undefined,
): Promise<Locator | null> {
  const office = await findProcedureOffice(page);
  if (office) {
    await (bookingCase.acceptableOffices.length === 0
      ? selectAnyOfficeOrRandomUsableOption(office, randomOfficeIndex, actions)
      : selectOptionBySemanticTarget(
          office,
          bookingCase.acceptableOffices,
          false,
          actions,
        ));
  }
  return resolveDependentProcedureSelection(page, bookingCase, {
    waitMs,
    selectOption: (select, targets) =>
      selectOptionBySemanticTarget(select, targets, false, actions),
  });
}

export class LiveAppointmentNavigator {
  readonly #publicEntryUrl: URL;
  readonly #procedureEntryUrl: URL;
  readonly #deadlineMs: number;
  readonly #transitionDwellMs: number;
  readonly #pollIntervalMs: number;
  readonly #maxTransitions: number;
  readonly #maxNoProgressPolls: number;
  readonly #maxReceiptBytes: number;
  readonly #maxReceiptRedirects: number;
  readonly #fingerprintKey: Buffer;
  readonly #clock: () => Date;
  readonly #monotonicNow: () => number;
  readonly #capabilityExtractor: Pick<CapabilityExtractor, "extract">;
  readonly #pageRecognizer: Pick<PageRecognizer, "recognize">;
  readonly #appointmentExtractor: Pick<ExistingAppointmentExtractor, "extract">;
  readonly #pageChangeObserver: PageChangeObserver | undefined;
  readonly #beforeProcedureSubmit:
    | ((page: Page, procedure: Locator) => Promise<void>)
    | undefined;
  readonly #actions: BrowserActionSequence;
  readonly #randomOfficeIndex: RandomIndex | undefined;
  readonly #initialRequestUsesProxy: boolean;
  readonly #proxyResponsivenessCheck: (() => Promise<boolean>) | undefined;

  public constructor(options: LiveAppointmentNavigatorOptions) {
    this.#publicEntryUrl = httpUrl(options.publicEntryUrl);
    this.#procedureEntryUrl = httpUrl(
      options.procedureEntryUrl ?? ICPPLUS_ENTRY_URL,
      "procedureEntryUrl",
    );
    this.#actions = options.actionSequence ?? new BrowserActionSequence({
      delayMs: options.actionDelayMs ?? 0,
      initialDwellMs: options.actionDelayMs ?? 0,
      ...(options.actionSleep === undefined ? {} : { sleep: options.actionSleep }),
    });
    this.#deadlineMs = positiveInteger(options.deadlineMs ?? 60_000, "deadlineMs");
    this.#transitionDwellMs = positiveInteger(
      options.transitionDwellMs ?? 15_000,
      "transitionDwellMs",
    );
    this.#pollIntervalMs = positiveInteger(options.pollIntervalMs ?? 50, "pollIntervalMs");
    this.#maxTransitions = positiveInteger(options.maxTransitions ?? 8, "maxTransitions");
    this.#maxNoProgressPolls = positiveInteger(
      options.maxNoProgressPolls ?? 200,
      "maxNoProgressPolls",
    );
    this.#maxReceiptBytes = positiveInteger(
      options.maxReceiptBytes ?? 5 * 1024 * 1024,
      "maxReceiptBytes",
    );
    this.#maxReceiptRedirects = positiveInteger(
      options.maxReceiptRedirects ?? 3,
      "maxReceiptRedirects",
    );
    if (options.fingerprintKey !== undefined && options.fingerprintKey.byteLength < 32) {
      throw new TypeError("fingerprintKey must contain at least 32 bytes");
    }
    this.#fingerprintKey = options.fingerprintKey === undefined
      ? randomBytes(32)
      : Buffer.from(options.fingerprintKey);
    this.#clock = options.clock ?? (() => new Date());
    this.#monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.#capabilityExtractor = options.capabilityExtractor ?? new CapabilityExtractor();
    this.#pageRecognizer = options.pageRecognizer ?? new PageRecognizer();
    this.#appointmentExtractor = options.appointmentExtractor ?? new ExistingAppointmentExtractor();
    this.#pageChangeObserver = options.pageChangeObserver;
    this.#beforeProcedureSubmit = options.beforeProcedureSubmit;
    this.#randomOfficeIndex = options.randomOfficeIndex;
    this.#initialRequestUsesProxy = options.initialRequestUsesProxy ?? false;
    this.#proxyResponsivenessCheck = options.proxyResponsivenessCheck;
  }

  public async navigateToOptions(input: BoundNavigationInput): Promise<NavigationProof> {
    this.#assertBinding(input);
    const page = await input.session.page();
    const budget = this.#budget();
    const observation = await this.#withNetworkActivity(page, budget, () =>
      this.#navigateToOptions(
        page,
        input.bookingCase,
        budget,
        input.preloadedEntry ?? false,
      ));
    return {
      state: PageState.OPTIONS,
      fingerprint: observation.fingerprint,
      observedAt: validClock(this.#clock),
      transitions: budget.transitions,
    };
  }

  public async readCurrentAuthoritativeResult(
    input: BoundNavigationInput,
  ): Promise<AuthoritativeLookupProof> {
    this.#assertBinding(input);
    return this.#readAuthoritative(await input.session.page());
  }

  public async runAuthoritativeBaseline(
    input: BoundNavigationInput,
  ): Promise<AuthoritativeBaselineOutcome> {
    this.#assertBinding(input);
    const page = await input.session.page();
    const budget = this.#budget();
    await this.#withNetworkActivity(page, budget, () =>
      this.#navigateToOptions(page, input.bookingCase, budget));
    return this.#queryAuthoritativeFromOptions(
      page,
      input.session,
      input.bookingCase,
      budget,
    );
  }

  /**
   * Queries the appointment status from the OPTIONS page already reached by
   * this run. CREATE_NEW is reset back to the public entry after a verified
   * empty result so the adapter never continues from the lookup surface. A
   * caller recovering an existing-appointment notice may disable that reset
   * to keep the authoritative receipt page available for post-processing.
   */
  public async queryAuthoritativeFromOptions(
    input: BoundNavigationInput,
    options: { readonly resetCreateNew?: boolean } = {},
  ): Promise<AuthoritativeBaselineOutcome> {
    this.#assertBinding(input);
    const page = await input.session.page();
    const budget = this.#budget();
    const observation = await this.#observe(page);
    if (observation.state !== PageState.OPTIONS) {
      throw new LiveNavigationError("POSTCONDITION_FAILED");
    }
    return this.#queryAuthoritativeFromOptions(
      page,
      input.session,
      input.bookingCase,
      budget,
      options.resetCreateNew ?? true,
    );
  }

  async #queryAuthoritativeFromOptions(
    page: Page,
    session: RunBoundBrowserContext,
    bookingCase: BookingCase,
    budget: NavigationBudget,
    resetCreateNew = true,
  ): Promise<AuthoritativeBaselineOutcome> {
    const proof = await this.#queryExisting(page, budget);
    if (bookingCase.appointmentIntent !== AppointmentIntent.CREATE_NEW || !resetCreateNew) {
      return { kind: "AUTHORITATIVE", proof };
    }
    try {
      const reset = await this.#resetCreateNew(page, session, budget);
      return { kind: "AUTHORITATIVE", proof, reset };
    } catch {
      return { kind: "ACTION_REQUIRED", reason: "RESET_UNPROVEN" };
    }
  }

  public async fetchReceipt(input: ReceiptFetchInput): Promise<Buffer> {
    this.#assertBinding(input);
    if (
      ![BookingCaseStatus.CONFIRMED, BookingCaseStatus.COMPLETED].includes(
        input.bookingCase.status,
      ) ||
      input.bookingCase.confirmation === null ||
      input.locator !== input.bookingCase.confirmation.confirmationId
    ) {
      throw new LiveNavigationError("RECEIPT_UNCONFIRMED");
    }
    const page = await input.session.page();
    const observation = await this.#observe(page);
    const target = await this.#uniqueReceiptTarget(page);
    const control = await this.#uniqueReceiptControl(page);
    if (
      observation.state !== PageState.RECEIPT &&
      !(
        observation.state === PageState.CONFIRMED &&
        (target !== null || control !== null)
      )
    ) {
      throw new LiveNavigationError("RECEIPT_ENTRY_NOT_UNIQUE");
    }
    const maxBytes = positiveInteger(input.maxBytes ?? this.#maxReceiptBytes, "maxBytes");
    const pageOrigin = new URL(page.url()).origin;
    if (target !== null) {
      if (target.origin !== pageOrigin) {
        throw new LiveNavigationError("RECEIPT_CROSS_ORIGIN");
      }
      return this.#fetchReceiptTarget(
        page,
        target,
        pageOrigin,
        maxBytes,
        input.locator,
      );
    }
    if (control === null) {
      throw new LiveNavigationError("RECEIPT_ENTRY_NOT_UNIQUE");
    }
    try {
      return await this.#fetchReceiptPopup(
        page,
        control,
        pageOrigin,
        maxBytes,
        input.locator,
      );
    } catch (error) {
      if (!(error instanceof LiveNavigationError) ||
        error.code !== "RECEIPT_POPUP_NOT_OPENED") throw error;
      const fallbackTarget = await this.#receiptWindowOpenTarget(control, pageOrigin);
      if (fallbackTarget === null) throw error;
      return this.#fetchReceiptTarget(
        page,
        fallbackTarget,
        pageOrigin,
        maxBytes,
        input.locator,
      );
    }
  }

  #budget(): NavigationBudget {
    const now = (): number => {
      const value = this.#monotonicNow();
      if (!Number.isFinite(value)) throw new TypeError("monotonicNow returned an invalid value");
      return value;
    };
    return {
      deadlineAt: now() + this.#deadlineMs,
      now,
      actions: this.#actions,
      transitions: 0,
      officeSelectionSubmitted: false,
      requestSequence: 0,
      navigationSequence: 0,
      criticalProxyFailure: false,
      proxyTransportFailure: false,
      tunnelProxyErrorPage: false,
      actionRequestSequence: 0,
      actionNavigationSequence: 0,
    };
  }

  async #withNetworkActivity<T>(
    page: Page,
    budget: NavigationBudget,
    operation: () => Promise<T>,
  ): Promise<T> {
    const onRequest = (): void => {
      budget.requestSequence += 1;
    };
    const onFrameNavigated = (frame: import("playwright").Frame): void => {
      if (frame !== page.mainFrame()) return;
      budget.navigationSequence += 1;
      if (/^https?:/i.test(frame.url())) {
        budget.criticalProxyFailure = false;
        budget.proxyTransportFailure = false;
        budget.tunnelProxyErrorPage = false;
      }
    };
    const onRequestFailed = (request: import("playwright").Request): void => {
      if (!this.#initialRequestUsesProxy) return;
      const resourceType = request.resourceType();
      if (!["document", "script", "stylesheet"].includes(resourceType)) return;
      const code = safeErrorCode(request.failure()?.errorText);
      if (code !== undefined && code !== "ERR_ABORTED" && SAFE_NAVIGATION_ERROR_CODES.has(code)) {
        if (
          ["document", "script"].includes(resourceType) &&
          (code === "ERR_SOCKS_CONNECTION_FAILED" || code === "ERR_EMPTY_RESPONSE")
        ) {
          budget.criticalProxyFailure = true;
        }
        if (resourceType === "document" && code === "ERR_TUNNEL_CONNECTION_FAILED") {
          budget.tunnelProxyErrorPage = true;
        }
        if (SAFE_PROXY_ERROR_CODES.has(code)) budget.proxyTransportFailure = true;
      }
    };
    page.on("request", onRequest);
    page.on("framenavigated", onFrameNavigated);
    page.on("requestfailed", onRequestFailed);
    try {
      return await operation();
    } finally {
      page.off("request", onRequest);
      page.off("framenavigated", onFrameNavigated);
      page.off("requestfailed", onRequestFailed);
    }
  }

  #assertBinding(input: BoundNavigationInput): void {
    input.session.assertBinding(input.bookingCase.caseId, input.runId);
  }

  #consumeTransition(budget: NavigationBudget): void {
    requireRemaining(budget);
    if (budget.transitions >= this.#maxTransitions) {
      throw new LiveNavigationError("TRANSITION_LIMIT");
    }
    budget.transitions += 1;
  }

  async #clickStateAction(
    page: Page,
    locator: Locator,
    budget: NavigationBudget,
    timeout: number,
  ): Promise<void> {
    budget.actionRequestSequence = budget.requestSequence;
    budget.actionNavigationSequence = budget.navigationSequence;
    await budget.actions.click(page, locator, { timeout });
  }

  async #captureFilled(page: Page, label: ActionScreenshotLabel): Promise<void> {
    if (!this.#pageChangeObserver?.captureFilled) return;
    try {
      await this.#pageChangeObserver.captureFilled(page, label);
    } catch {
      // Diagnostics must never alter navigation.
    }
  }

  async #navigateToOptions(
    page: Page,
    bookingCase: BookingCase,
    budget: NavigationBudget,
    preloadedEntry = false,
  ): Promise<PageObservation> {
    let timeoutWasDeadlineBound = false;
    let entryHttpStatus: number | undefined;
    try {
      await budget.actions.perform(
        page,
        async () => {
          const remaining = requireRemaining(budget);
          timeoutWasDeadlineBound = remaining <= this.#transitionDwellMs;
          const timeout = Math.max(1, Math.min(remaining, this.#transitionDwellMs));
          if (preloadedEntry) {
            assertPreloadedEntry(page.url(), this.#publicEntryUrl);
            await page.waitForLoadState("domcontentloaded", { timeout });
            return;
          }
          const response = await page.goto(this.#publicEntryUrl.href, {
            waitUntil: "domcontentloaded",
            timeout,
          });
          entryHttpStatus = response?.status();
        },
        "goto",
      );
    } catch (error) {
      const navigationCode = safeErrorCode(
        error instanceof Error ? error.message : error,
      );
      if (
        navigationCode !== undefined &&
        SAFE_PROXY_ERROR_CODES.has(navigationCode)
      ) {
        throw new LiveNavigationError("PROXY_TRANSPORT_ERROR");
      }
      if (this.#initialRequestUsesProxy && budget.proxyTransportFailure) {
        throw new LiveNavigationError("PROXY_TRANSPORT_ERROR");
      }
      if (
        (timeoutWasDeadlineBound && isBrowserTimeout(error)) ||
        remainingMs(budget) <= 0
      ) throw new LiveNavigationError("DEADLINE_EXCEEDED");
      if (
        navigationCode === "ERR_CONNECTION_TIMED_OUT" ||
        navigationCode === "ERR_TIMED_OUT"
      ) throw new LiveNavigationError("NETWORK_TIMEOUT");
      if (isBrowserTimeout(error)) {
        const proxyResponded = this.#initialRequestUsesProxy
          ? await this.#proxyResponsivenessCheck?.().catch(() => false)
          : undefined;
        throw new LiveNavigationError(
          this.#initialRequestUsesProxy && proxyResponded === false
            ? "PROXY_TRANSPORT_ERROR"
            : "NETWORK_TIMEOUT",
        );
      }
      throw new LiveNavigationError("NAVIGATION_FAILED");
    }
    if (entryHttpStatus === 403) throw new LiveNavigationError("BLOCKED");
    if (entryHttpStatus === 429) throw new LiveNavigationError("RATE_LIMITED");
    try {
      const procedureStatus = await this.#enterProcedureFromPublicPage(page, budget);
      if (procedureStatus !== undefined) entryHttpStatus = procedureStatus;
    } catch (error) {
      if (error instanceof LiveNavigationError) throw error;
      if (this.#initialRequestUsesProxy && budget.proxyTransportFailure) {
        throw new LiveNavigationError("PROXY_TRANSPORT_ERROR");
      }
      if (remainingMs(budget) <= 0) throw new LiveNavigationError("DEADLINE_EXCEEDED");
      if (isBrowserTimeout(error)) throw new LiveNavigationError("NETWORK_TIMEOUT");
      throw new LiveNavigationError("NAVIGATION_FAILED");
    }
    if (entryHttpStatus === 403) throw new LiveNavigationError("BLOCKED");
    if (entryHttpStatus === 429) throw new LiveNavigationError("RATE_LIMITED");
    let observation = await this.#waitForState(
      page,
      budget,
      new Set([PageState.PROVINCE]),
      undefined,
    );
    await this.#observePageChange(page, observation, "BEFORE", budget);
    while (observation.state !== PageState.OPTIONS) {
      const allowed = this.#allowedAfter(observation.state);
      if (allowed.length === 0) throw new LiveNavigationError("POSTCONDITION_FAILED");
      this.#consumeTransition(budget);
      try {
        await this.#executeState(page, bookingCase, observation, budget);
      } catch (error) {
        if (error instanceof LiveNavigationError) throw error;
        if (this.#initialRequestUsesProxy && budget.criticalProxyFailure) {
          throw new LiveNavigationError("PROXY_TRANSPORT_ERROR");
        }
        if (remainingMs(budget) <= 1) {
          throw new LiveNavigationError("DEADLINE_EXCEEDED");
        }
        const navigationCode = safeErrorCode(
          error instanceof Error ? error.message : error,
        );
        if (navigationCode !== undefined && SAFE_PROXY_ERROR_CODES.has(navigationCode)) {
          throw new LiveNavigationError("PROXY_TRANSPORT_ERROR");
        }
        throw error;
      }
      try {
        observation = await this.#waitForState(
          page,
          budget,
          new Set(allowed),
          observation,
        );
      } catch (error) {
        if (
          error instanceof LiveNavigationError &&
          error.code === "NO_PROGRESS" &&
          this.#initialRequestUsesProxy &&
          budget.criticalProxyFailure
        ) {
          throw new LiveNavigationError("PROXY_TRANSPORT_ERROR");
        }
        if (
          error instanceof LiveNavigationError &&
          error.code === "NO_PROGRESS" &&
          budget.requestSequence === budget.actionRequestSequence &&
          budget.navigationSequence === budget.actionNavigationSequence
        ) {
          const current = await this.#observe(page);
          if (current.fingerprint === observation.fingerprint) {
            await this.#executeState(page, bookingCase, current, budget);
            observation = await this.#waitForState(
              page,
              budget,
              new Set(allowed),
              current,
            );
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      await this.#observePageChange(page, observation, "AFTER", budget);
    }
    return observation;
  }

  async #enterProcedureFromPublicPage(
    page: Page,
    budget: NavigationBudget,
  ): Promise<number | undefined> {
    const form = page.locator("form#formulario");
    const formCount = await form.count();
    if (formCount === 0) return undefined;
    if (formCount !== 1) throw new LiveNavigationError("NAVIGATION_FAILED");

    const valid = await form.evaluate((node, expectedHref) => {
      if (!(node instanceof HTMLFormElement)) return false;
      const submit = node.querySelector("#submit");
      if (
        !(submit instanceof HTMLInputElement) ||
        submit.form !== node ||
        submit.type.toLowerCase() !== "submit" ||
        submit.name !== "submit"
      ) return false;
      const text = submit.value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      if (text !== "acceder al procedimiento") return false;
      if (node.method.toUpperCase() !== "POST" || node.action !== expectedHref) return false;
      return Array.from(node.elements).every((element) =>
        element === submit ||
        !(
          element instanceof HTMLInputElement ||
          element instanceof HTMLButtonElement ||
          element instanceof HTMLSelectElement ||
          element instanceof HTMLTextAreaElement
        ) ||
        element.disabled ||
        element.getAttribute("name") === null
      );
    }, this.#procedureEntryUrl.href);
    if (!valid) throw new LiveNavigationError("NAVIGATION_FAILED");

    const submit = form.locator("#submit");
    this.#consumeTransition(budget);
    const timeout = boundTimeout(budget, this.#transitionDwellMs);
    const [response] = await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout }),
      budget.actions.click(page, submit, {
        timeout: boundTimeout(budget, this.#transitionDwellMs),
      }),
    ]);
    const destination = new URL(page.url());
    if (destination.origin !== this.#procedureEntryUrl.origin) {
      throw new LiveNavigationError("NAVIGATION_FAILED");
    }
    return response?.status();
  }

  #allowedAfter(state: PageState): readonly PageState[] {
    switch (state) {
      case PageState.PROVINCE:
        return [
          PageState.PROCEDURE,
          PageState.OFFICE,
          PageState.INFORMATION,
          PageState.ACCESS_BRANCH,
          PageState.IDENTITY,
          PageState.OPTIONS,
        ];
      case PageState.OFFICE:
        return [
          PageState.OFFICE,
          PageState.PROCEDURE,
          PageState.INFORMATION,
          PageState.ACCESS_BRANCH,
          PageState.IDENTITY,
          PageState.OPTIONS,
        ];
      case PageState.PROCEDURE:
        return [
          PageState.OFFICE,
          PageState.INFORMATION,
          PageState.ACCESS_BRANCH,
          PageState.IDENTITY,
          PageState.OPTIONS,
        ];
      case PageState.INFORMATION:
        return [PageState.ACCESS_BRANCH, PageState.IDENTITY, PageState.OPTIONS];
      case PageState.ACCESS_BRANCH:
        return [PageState.IDENTITY, PageState.OPTIONS];
      case PageState.IDENTITY:
        return [PageState.OPTIONS];
      default:
        return [];
    }
  }

  async #executeState(
    page: Page,
    bookingCase: BookingCase,
    observation: PageObservation,
    budget: NavigationBudget,
  ): Promise<void> {
    const timeout = boundTimeout(budget, this.#transitionDwellMs);
    const state = observation.state;
    switch (state) {
      case PageState.PROVINCE: {
        const province = await requireSemanticControl(page, PROVINCE, "province");
        await selectOptionBySemanticTarget(
          province,
          [bookingCase.provincePreference],
          false,
          budget.actions,
        );
        const office = await findProcedureOffice(page);
        if (office) {
          await (bookingCase.acceptableOffices.length === 0
            ? selectAnyOfficeOrRandomUsableOption(
                office,
                this.#randomOfficeIndex,
                budget.actions,
              )
            : selectOptionBySemanticTarget(
                office,
                bookingCase.acceptableOffices,
                false,
                budget.actions,
              ));
        }
        const procedure = await resolveDependentProcedureSelection(
          page,
          bookingCase,
          {
            waitMs:
              office ||
              hasCapability(observation.capabilities, "procedureGroup") ||
              hasCapability(observation.capabilities, "subProcedure")
                ? Math.min(3_000, requireRemaining(budget))
                : 0,
            selectOption: (select, targets) =>
              selectOptionBySemanticTarget(
                select,
                targets,
                false,
                budget.actions,
              ),
          },
        );
        if (procedure) {
          await this.#beforeProcedureSubmit?.(page, procedure);
        }
        const accept = await requireSemanticControl(page, ACCEPT, "province continue");
        await this.#captureFilled(page, "province-filled");
        await this.#clickStateAction(page, accept, budget, timeout);
        if (office) budget.officeSelectionSubmitted = true;
        return;
      }
      case PageState.PROCEDURE: {
        const procedure = await prepareProcedureSelection(
          page,
          bookingCase,
          Math.min(3_000, requireRemaining(budget)),
          budget.actions,
          this.#randomOfficeIndex,
        );
        if (!procedure) throw new LiveNavigationError("PROCEDURE_UNAVAILABLE");
        await this.#beforeProcedureSubmit?.(page, procedure);
        const accept = await requireSemanticControl(page, ACCEPT, "procedure continue");
        await this.#captureFilled(page, "procedure-filled");
        await this.#clickStateAction(page, accept, budget, timeout);
        return;
      }
      case PageState.OFFICE: {
        const office = await findProcedureOffice(page);
        if (!office) throw new LiveNavigationError("POSTCONDITION_FAILED");
        const recoveringFromEmptyOffice = hasCapability(
          observation.capabilities,
          "noSlotsBody",
        );
        if (recoveringFromEmptyOffice && budget.officeSelectionSubmitted) {
          throw new LiveNavigationError("NO_SLOTS");
        }
        await (bookingCase.acceptableOffices.length === 0
          ? selectAnyOfficeOrRandomUsableOption(
              office,
              this.#randomOfficeIndex,
              budget.actions,
            )
          : selectOptionBySemanticTarget(
              office,
              bookingCase.acceptableOffices,
              false,
              budget.actions,
            ));
        const procedure = await resolveDependentProcedureSelection(
          page,
          bookingCase,
          {
            waitMs: Math.min(3_000, requireRemaining(budget)),
            selectOption: (select, targets) =>
              selectOptionBySemanticTarget(
                select,
                targets,
                false,
                budget.actions,
              ),
          },
        );
        if (procedure) {
          await this.#beforeProcedureSubmit?.(page, procedure);
        }
        const accept = await requireSemanticControl(page, ACCEPT, "office continue");
        await this.#captureFilled(page, "office-filled");
        await this.#clickStateAction(page, accept, budget, timeout);
        budget.officeSelectionSubmitted = true;
        return;
      }
      case PageState.INFORMATION: {
        // Some provinces show both an Entrar button that redirects to Cl@ve
        // and a direct "sin Cl@ve" route. Prefer the direct appointment route.
        const control = await waitForPreferredSemanticControl(
          page,
          ACCESS_WITHOUT_CERTIFICATE,
          INFORMATION_CONTINUE,
          "information continue",
          timeout,
        );
        await this.#captureFilled(page, "information-ready");
        await this.#clickStateAction(page, control, budget, timeout);
        return;
      }
      case PageState.ACCESS_BRANCH: {
        const access = await requireSemanticControl(
          page,
          ACCESS_WITHOUT_CERTIFICATE,
          "access without certificate",
        );
        await this.#captureFilled(page, "access-branch-ready");
        await this.#clickStateAction(page, access, budget, timeout);
        return;
      }
      case PageState.IDENTITY: {
        const documentType = await findSemanticControl(page, DOCUMENT_TYPE);
        if (documentType) {
          await selectOptionBySemanticTarget(
            documentType,
            [bookingCase.documentType],
            false,
            budget.actions,
          );
        }
        const documentNumber = await waitForSemanticControl(
          page,
          DOCUMENT_NUMBER,
          "document number",
          timeout,
        );
        await budget.actions.fill(
          page,
          documentNumber,
          identityDocumentInput(bookingCase.documentNumber),
          { timeout },
        );
        const fullName = await waitForSemanticControl(
          page,
          FULL_NAME,
          "full name",
          timeout,
        );
        await budget.actions.fill(
          page,
          fullName,
          identityNameInput(bookingCase.fullName),
          { timeout },
        );
        const nationality = await findSemanticControl(page, NATIONALITY);
        if (nationality) {
          await selectOptionBySemanticTarget(
            nationality,
            [bookingCase.nationality],
            bookingCase.nationality.trim().length === 0,
            budget.actions,
          );
        }
        const accept = await requireSemanticControl(page, ACCEPT, "identity continue");
        await this.#captureFilled(page, "identity-filled");
        await this.#clickStateAction(page, accept, budget, timeout);
        return;
      }
      default:
        throw new LiveNavigationError("POSTCONDITION_FAILED");
    }
  }

  async #queryExisting(
    page: Page,
    budget: NavigationBudget,
  ): Promise<AuthoritativeLookupProof> {
    this.#consumeTransition(budget);
    const control = await requireSemanticControl(
      page,
      CONSULT_APPOINTMENT,
      "consult appointment",
    );
    const label = await control.evaluate((element) => ({
      text: element.textContent ?? "",
      value: element instanceof HTMLInputElement ? element.value : "",
    }));
    const normalized = browserControlText(label);
    if (!SAFE_CONSULT_APPOINTMENT_LABELS.has(normalized)) {
      throw new LiveNavigationError("UNSAFE_OPTIONS_ACTION");
    }
    const before = await this.#observe(page);
    await this.#captureFilled(page, "options-ready");
    await budget.actions.click(page, control, {
      timeout: boundTimeout(budget, this.#transitionDwellMs),
    });
    const startedAt = budget.now();
    let previous = before.fingerprint;
    let noProgress = 0;
    while (true) {
      requireRemaining(budget);
      let observation: PageObservation;
      try {
        observation = await this.#observe(page);
      } catch (error) {
        if (!isTransientObservationError(error)) throw error;
        await page.waitForTimeout(Math.min(this.#pollIntervalMs, requireRemaining(budget)));
        continue;
      }
      if (hasCapability(observation.capabilities, "rateLimitedPage")) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("RATE_LIMITED");
      }
      if (observation.state === PageState.BLOCKED) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("BLOCKED");
      }
      if (observation.state === PageState.INTERACTION_GATE) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("INTERACTION_REQUIRED");
      }
      if (
        observation.explicitEmpty ||
        observation.state === PageState.CONFIRMED ||
        observation.state === PageState.RECEIPT
      ) {
        const proof = await this.#proofFromObservation(page, observation);
        await this.#observePageChange(page, observation, "AFTER", budget);
        return proof;
      }
      if (observation.state === PageState.AMBIGUOUS_PAGE) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("AMBIGUOUS_RESULT");
      }
      if (
        observation.state !== PageState.UNKNOWN_PAGE &&
        observation.state !== PageState.UNKNOWN &&
        observation.state !== PageState.OPTIONS
      ) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("UNRECOGNIZED_RESULT");
      }
      if (observation.fingerprint === previous) noProgress += 1;
      else noProgress = 0;
      previous = observation.fingerprint;
      if (noProgress >= this.#maxNoProgressPolls) {
        throw new LiveNavigationError("NO_PROGRESS");
      }
      if (budget.now() - startedAt >= this.#transitionDwellMs) {
        throw new LiveNavigationError("DWELL_EXCEEDED");
      }
      await page.waitForTimeout(Math.min(this.#pollIntervalMs, requireRemaining(budget)));
    }
  }

  async #readAuthoritative(page: Page): Promise<AuthoritativeLookupProof> {
    return this.#proofFromObservation(page, await this.#observe(page));
  }

  async #proofFromObservation(
    page: Page,
    observation: PageObservation,
  ): Promise<AuthoritativeLookupProof> {
    if (observation.state === PageState.AMBIGUOUS_PAGE) {
      throw new LiveNavigationError("AMBIGUOUS_RESULT");
    }
    if (observation.explicitEmpty) {
      if (
        observation.appointmentRecordCount !== 0 ||
        observation.state === PageState.CONFIRMED ||
        observation.state === PageState.RECEIPT
      ) {
        throw new LiveNavigationError("AMBIGUOUS_RESULT");
      }
      return {
        state: PageState.UNKNOWN_PAGE,
        fingerprint: observation.fingerprint,
        checkedAt: validClock(this.#clock),
        candidates: [],
        explicitEmpty: true,
      };
    }
    if (
      observation.state !== PageState.CONFIRMED &&
      observation.state !== PageState.RECEIPT
    ) {
      throw new LiveNavigationError("UNRECOGNIZED_RESULT");
    }
    const candidates = await this.#appointmentExtractor.extract(page);
    if (candidates.length === 0) {
      throw new LiveNavigationError("EMPTY_RESULT_WITHOUT_PROOF");
    }
    return {
      state: observation.state,
      fingerprint: authoritativeCandidateFingerprint(
        this.#fingerprintKey,
        observation.fingerprint,
        candidates,
      ),
      checkedAt: validClock(this.#clock),
      candidates: structuredClone(candidates),
      explicitEmpty: false,
    };
  }

  async #resetCreateNew(
    page: Page,
    session: RunBoundBrowserContext,
    budget: NavigationBudget,
  ): Promise<CreateResetProof> {
    this.#consumeTransition(budget);
    await budget.actions.perform(
      page,
      () => page.goto(this.#publicEntryUrl.href, {
          waitUntil: "domcontentloaded",
          timeout: boundTimeout(budget, this.#transitionDwellMs),
        }),
      "goto",
    );
    const entryStatus = await this.#enterProcedureFromPublicPage(page, budget);
    if (entryStatus === 403) throw new LiveNavigationError("BLOCKED");
    if (entryStatus === 429) throw new LiveNavigationError("RATE_LIMITED");
    const observation = await this.#waitForState(
      page,
      budget,
      new Set([PageState.PROVINCE]),
      undefined,
    );
    if ((await session.page()) !== page || session.selectedSlot !== null) {
      throw new LiveNavigationError("POSTCONDITION_FAILED");
    }
    return {
      state: PageState.PROVINCE,
      fingerprint: observation.fingerprint,
      observedAt: validClock(this.#clock),
      slotMarkerCleared: true,
    };
  }

  async #waitForState(
    page: Page,
    budget: NavigationBudget,
    allowed: ReadonlySet<PageState>,
    before: PageObservation | undefined,
  ): Promise<PageObservation> {
    let startedAt = budget.now();
    let previous = before?.fingerprint;
    let noProgress = 0;
    let observedLoadingDocument = false;
    while (true) {
      requireRemaining(budget);
      if (budget.tunnelProxyErrorPage && page.url().startsWith("chrome-error://")) {
        throw new LiveNavigationError("PROXY_TRANSPORT_ERROR");
      }
      let observation: PageObservation;
      try {
        observation = await this.#observe(page);
      } catch (error) {
        if (!isTransientObservationError(error)) throw error;
        await page.waitForTimeout(Math.min(this.#pollIntervalMs, requireRemaining(budget)));
        continue;
      }
      const shadowBanDetection = await readShadowBanDetection(page);
      if (shadowBanDetection !== null) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError(
          shadowBanDetection.hasOperationCode ? "FLAG_CODR" : "FLAGGED",
          shadowBanDetection.evidence,
        );
      }
      if (observation.state === PageState.NO_SLOTS) {
        if (
          allowed.has(PageState.OFFICE) &&
          hasCapability(observation.capabilities, "officeSelection")
        ) {
          return { ...observation, state: PageState.OFFICE };
        }
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("NO_SLOTS");
      }
      if (observation.state === PageState.INTERACTION_GATE) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("INTERACTION_REQUIRED");
      }
      if (hasCapability(observation.capabilities, "rateLimitedPage")) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("RATE_LIMITED");
      }
      if (observation.state === PageState.BLOCKED) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("BLOCKED");
      }
      if (allowed.has(observation.state)) return observation;
      if (observation.state === PageState.AMBIGUOUS_PAGE) {
        await this.#observePageChange(page, observation, "AFTER", budget);
        throw new LiveNavigationError("POSTCONDITION_FAILED");
      }
      // A slow server-rendered response can leave a committed document in the
      // loading state with an empty body for several seconds. That is active
      // navigation, not a stable unknown page. The overall deadline remains
      // the hard bound; no-progress/dwell bounds begin applying once parsing
      // has reached interactive/complete.
      if (observation.documentReadyState === "loading") {
        observedLoadingDocument = true;
      } else {
        // Capability extraction and readyState are separate browser reads. If
        // parsing finished between them, grant one stable observation instead
        // of applying a dwell timeout to that mixed loading/complete sample.
        if (observedLoadingDocument) {
          observedLoadingDocument = false;
          startedAt = budget.now();
          previous = undefined;
          noProgress = 0;
        }
        if (previous !== undefined && observation.fingerprint === previous) noProgress += 1;
        else noProgress = 0;
        previous = observation.fingerprint;
        if (noProgress >= this.#maxNoProgressPolls) {
          await this.#observePageChange(page, observation, "AFTER", budget);
          throw new LiveNavigationError("NO_PROGRESS");
        }
        if (budget.now() - startedAt >= this.#transitionDwellMs) {
          await this.#observePageChange(page, observation, "AFTER", budget);
          throw new LiveNavigationError("DWELL_EXCEEDED");
        }
      }
      await page.waitForTimeout(Math.min(this.#pollIntervalMs, requireRemaining(budget)));
    }
  }

  async #observe(page: Page): Promise<PageObservation> {
    const capabilities = await this.#capabilityExtractor.extract(page);
    const recognizedState = this.#pageRecognizer.recognize(capabilities);
    const structural = await page.evaluate(() => {
      return {
        bodyText: document.body?.innerText ?? "",
        documentReadyState: document.readyState,
        appointmentRecordCount: Array.from(
          document.querySelectorAll("[data-appointment-record]"),
        ).filter((element) => {
          if (!(element instanceof HTMLElement)) return false;
          const style = getComputedStyle(element);
          return element.getClientRects().length > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0";
        }).length,
      };
    });
    const normalizedBody = normalizeText(structural.bodyText);
    const explicitEmpty = EXPLICIT_EMPTY_PATTERNS.some((pattern) =>
      pattern.test(normalizedBody)
    );
    const state = recognizedState;
    const rejectionPage = hasCapability(capabilities, "blockedPage");
    const capabilityNames = CAPABILITY_NAMES.filter((name) =>
      hasCapability(capabilities, name)
    );
    const fingerprint = sha256(JSON.stringify({
      state,
      path: capabilities.path,
      capabilityNames,
      appointmentRecordCount: structural.appointmentRecordCount,
      explicitEmpty,
    }));
    return {
      state,
      capabilities,
      fingerprint,
      explicitEmpty,
      appointmentRecordCount: structural.appointmentRecordCount,
      documentReadyState: structural.documentReadyState,
      diagnostics: {
        finalUrl: capabilities.path,
        matchedText: capabilities.semanticText,
        cssFailureCount: 0,
        jsErrorCount: 0,
        rejectionPage,
        classification: state,
      },
    };
  }

  async #observePageChange(
    page: Page,
    observation: PageObservation,
    phase: "BEFORE" | "AFTER",
    budget: NavigationBudget,
  ): Promise<void> {
    if (!this.#pageChangeObserver) return;
    const startedAt = budget.now();
    try {
      await this.#pageChangeObserver.observe({
        phase,
        transition: budget.transitions,
        state: observation.state,
        page,
        capabilities: observation.capabilities,
        diagnostics: observation.diagnostics,
      });
    } catch {
      // Diagnostics are best-effort and must never replace a business result.
    } finally {
      budget.deadlineAt += Math.max(0, budget.now() - startedAt);
    }
  }

  async #uniqueReceiptTarget(page: Page): Promise<URL | null> {
    const controls = page.locator(
      "a, button, input[type=button], input[type=submit]",
    );
    const candidates: string[] = [];
    for (let index = 0; index < await controls.count(); index += 1) {
      const control = controls.nth(index);
      if (!(await control.isVisible())) continue;
      const value = await control.evaluate((element) => ({
        label: element instanceof HTMLInputElement
          ? element.value
          : element.textContent ?? "",
        href: element.getAttribute("href") ?? "",
        dataHref: element.getAttribute("data-receipt-href") ?? "",
        formAction: element.getAttribute("formaction") ?? "",
        formMethod:
          element.getAttribute("formmethod") ??
          element.closest("form")?.getAttribute("method") ??
          "get",
      }));
      const label = normalizeText(value.label);
      const target = value.href || value.dataHref ||
        (normalizeText(value.formMethod) === "get" ? value.formAction : "");
      if (
        target.trim() !== "" &&
        RECEIPT_CONTROL_TEXT.some((marker) => label === marker || label.includes(marker))
      ) {
        candidates.push(target);
      }
    }
    if (candidates.length > 1) {
      throw new LiveNavigationError("RECEIPT_ENTRY_NOT_UNIQUE");
    }
    if (candidates.length === 0) return null;
    const target = new URL(candidates[0]!, page.url());
    if (!/^https?:$/.test(target.protocol) || target.username !== "" || target.password !== "") {
      throw new LiveNavigationError("RECEIPT_CROSS_ORIGIN");
    }
    return target;
  }

  async #receiptWindowOpenTarget(
    control: Locator,
    origin: string,
  ): Promise<URL | null> {
    const value = await control.evaluate((element) => ({
      id: element.id,
      onclick: element.getAttribute("onclick") ?? "",
      baseUrl: document.location.href,
    }));
    if (value.id !== "btnImprimir") return null;
    const rawTarget = value.onclick.match(
      /^(?:javascript:\s*)?window\.open\(\s*(['"])([^'"]+)\1\s*(?:,|\))/i,
    )?.[2];
    if (rawTarget === undefined) return null;
    const target = this.#assertReceiptOrigin(new URL(rawTarget, value.baseUrl).href, origin);
    return target;
  }

  async #uniqueReceiptControl(
    page: Page,
    acceptedText: readonly string[] = RECEIPT_CONTROL_TEXT,
    acceptedIds: readonly string[] = ["btnImprimir", "descargarCodigo"],
  ): Promise<Locator | null> {
    const controls = page.locator(
      "a, button, input[type=button], input[type=submit]",
    );
    const candidates: Locator[] = [];
    for (let index = 0; index < await controls.count(); index += 1) {
      const control = controls.nth(index);
      if (!(await control.isVisible())) continue;
      const value = await control.evaluate((element) => ({
        id: element.id,
        label: element instanceof HTMLInputElement
          ? element.value
          : element.textContent ?? "",
        isSubmit:
          (element instanceof HTMLInputElement && element.type === "submit") ||
          (element instanceof HTMLButtonElement && element.type === "submit"),
        formMethod: element.closest("form")?.method ?? "",
      }));
      const label = normalizeText(value.label);
      const unsafePostSubmit = value.isSubmit &&
        normalizeText(value.formMethod) === "post";
      if (
        !unsafePostSubmit &&
        (
          acceptedIds.includes(value.id) ||
          acceptedText.some((marker) => label === marker || label.includes(marker))
        )
      ) {
        candidates.push(control);
      }
    }
    if (candidates.length > 1) {
      throw new LiveNavigationError("RECEIPT_ENTRY_NOT_UNIQUE");
    }
    return candidates[0] ?? null;
  }

  async #fetchReceiptPopup(
    confirmationPage: Page,
    control: Locator,
    origin: string,
    maxBytes: number,
    locator: string,
  ): Promise<Buffer> {
    let popup: Page | undefined;
    let disposeResponseCapture: (() => Promise<void>) | undefined;
    try {
      const opened = await this.#openReceiptPopup(
        confirmationPage,
        control,
        origin,
      );
      popup = opened.popup;
      disposeResponseCapture = opened.dispose;
      if (await popup.opener() !== confirmationPage) {
        throw new LiveNavigationError("RECEIPT_CROSS_ORIGIN");
      }
      const response = await this.#waitForPopupMainResponse(
        popup,
        opened.responses,
        opened.captureFailure,
      );
      this.#assertReceiptOrigin(response.url(), origin);
      if (!response.ok()) throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
      const mediaType = safeReceiptMediaType(response.headers()["content-type"]);
      if (mediaType === "application/pdf") {
        return await this.#downloadObservedPdf(
          popup,
          response,
          origin,
          maxBytes,
          locator,
          opened.download,
        );
      }
      if (mediaType !== "text/html") {
        throw new LiveNavigationError("RECEIPT_FORMAT_INVALID");
      }
      await this.#waitForReceiptPopupReady(popup);
      this.#assertReceiptOrigin(popup.url(), origin);
      const downloadControl = await this.#uniqueReceiptControl(
        popup,
        POPUP_RECEIPT_CONTROL_TEXT,
        ["descargarCodigo"],
      );
      if (downloadControl === null) {
        const body = await this.#printReceiptPopup(popup, maxBytes);
        if (
          !validPdf(body) ||
          !(await receiptHasExpectedLocator(body, "application/pdf", locator))
        ) {
          throw new LiveNavigationError("RECEIPT_FORMAT_INVALID");
        }
        return body;
      }
      return await this.#clickForReceiptAsset(
        popup,
        downloadControl,
        origin,
        maxBytes,
        locator,
      );
    } catch (error) {
      if (error instanceof LiveNavigationError) throw error;
      throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
    } finally {
      await disposeResponseCapture?.();
      if (popup !== undefined && !popup.isClosed()) {
        await popup.close({ runBeforeUnload: false }).catch(() => undefined);
      }
    }
  }

  async #waitForReceiptPopupReady(popup: Page): Promise<void> {
    await popup.waitForLoadState("domcontentloaded", {
      timeout: this.#transitionDwellMs,
    });
    await popup.waitForLoadState("load", {
      timeout: this.#transitionDwellMs,
    });
    await popup.waitForFunction(
      () => {
        for (const image of Array.from(document.images)) image.loading = "eager";
        return document.fonts.status === "loaded" &&
          Array.from(document.images).every((image) => image.complete);
      },
      null,
      { timeout: this.#transitionDwellMs, polling: 100 },
    );
  }

  async #printReceiptPopup(popup: Page, maxBytes: number): Promise<Buffer> {
    const cdp = await popup.context().newCDPSession(popup);
    let stream: string | undefined;
    try {
      const printed = await this.#boundedReceiptOperation(cdp.send("Page.printToPDF", {
        printBackground: true,
        preferCSSPageSize: true,
        transferMode: "ReturnAsStream",
      })) as { readonly stream?: string };
      stream = printed.stream;
      if (typeof stream !== "string" || stream === "") {
        throw new LiveNavigationError("RECEIPT_FORMAT_INVALID");
      }
      return await this.#readPdfStream(cdp, stream, maxBytes);
    } finally {
      if (stream !== undefined) {
        await this.#boundedReceiptOperation(
          cdp.send("IO.close", { handle: stream }),
        ).catch(() => undefined);
      }
      await this.#boundedReceiptOperation(cdp.detach()).catch(() => undefined);
    }
  }

  async #readPdfStream(
    cdp: CDPSession,
    stream: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let length = 0;
    while (true) {
      const read = await this.#boundedReceiptOperation(cdp.send("IO.read", {
        handle: stream,
        size: 64 * 1024,
      })) as {
        readonly data: string;
        readonly base64Encoded?: boolean;
        readonly eof: boolean;
      };
      const chunk = Buffer.from(
        read.data,
        read.base64Encoded === true ? "base64" : "utf8",
      );
      length += chunk.length;
      if (length > maxBytes) throw new LiveNavigationError("RECEIPT_OVERSIZE");
      chunks.push(chunk);
      if (read.eof) return Buffer.concat(chunks, length);
    }
  }

  async #boundedReceiptOperation<T>(operation: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new LiveNavigationError("RECEIPT_FETCH_FAILED")),
          this.#transitionDwellMs,
        );
      });
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #openReceiptPopup(
    confirmationPage: Page,
    control: Locator,
    origin: string,
  ): Promise<{
    readonly popup: Page;
    readonly responses: Response[];
    readonly download: Promise<Download>;
    readonly captureFailure: Promise<LiveNavigationError>;
    readonly dispose: () => Promise<void>;
  }> {
    const context = confirmationPage.context();
    const responses: Response[] = [];
    let resolveDownload!: (download: Download) => void;
    const download = new Promise<Download>((resolve) => {
      resolveDownload = resolve;
    });
    const downloadPages = new Set<Page>();
    const onDownload = (candidate: Download): void => resolveDownload(candidate);
    const watchDownloads = (candidate: Page): void => {
      if (downloadPages.has(candidate)) return;
      downloadPages.add(candidate);
      candidate.on("download", onDownload);
    };
    watchDownloads(confirmationPage);
    let resolveCaptureFailure!: (error: LiveNavigationError) => void;
    const captureFailure = new Promise<LiveNavigationError>((resolve) => {
      resolveCaptureFailure = resolve;
    });
    let captureFailed = false;
    const failCapture = (error: unknown): void => {
      if (captureFailed) return;
      captureFailed = true;
      resolveCaptureFailure(
        error instanceof LiveNavigationError
          ? error
          : new LiveNavigationError("RECEIPT_FETCH_FAILED"),
      );
    };
    const onRoute = async (route: Route): Promise<void> => {
      const request = route.request();
      if (
        !request.isNavigationRequest() ||
        !/^https?:/i.test(request.url())
      ) {
        await route.fallback();
        return;
      }
      try {
        this.#assertReceiptOrigin(request.url(), origin);
        await route.fallback();
      } catch (error) {
        failCapture(error);
        await route.abort().catch(() => undefined);
      }
    };
    await context.route("**/*", onRoute);
    const onResponse = (response: Response): void => {
      responses.push(response);
    };
    let resolvePopup!: (page: Page) => void;
    const popupPromise = new Promise<Page>((resolve) => {
      resolvePopup = resolve;
    });
    let settled = false;
    const acceptPopup = (candidate: Page): void => {
      if (settled || candidate === confirmationPage) return;
      settled = true;
      resolvePopup(candidate);
    };
    const acceptContextPage = (candidate: Page): void => {
      if (settled || candidate === confirmationPage) return;
      watchDownloads(candidate);
      void candidate.opener().then((opener) => {
        if (opener === confirmationPage) acceptPopup(candidate);
      }).catch(() => undefined);
    };
    confirmationPage.on("popup", acceptPopup);
    context.on("page", acceptContextPage);
    context.on("response", onResponse);
    const disposePageListeners = (): void => {
      confirmationPage.off("popup", acceptPopup);
      context.off("page", acceptContextPage);
    };
    const dispose = async (): Promise<void> => {
      disposePageListeners();
      for (const candidate of downloadPages) candidate.off("download", onDownload);
      context.off("response", onResponse);
      await context.unroute("**/*", onRoute).catch(() => undefined);
    };
    try {
      await this.#actions.click(confirmationPage, control, {
        timeout: this.#transitionDwellMs,
      });
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<Page>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new LiveNavigationError("RECEIPT_POPUP_NOT_OPENED")),
            this.#transitionDwellMs,
          );
        });
        const popup = await Promise.race([popupPromise, timeout]);
        disposePageListeners();
        return {
          popup,
          responses,
          download,
          captureFailure,
          dispose,
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } catch (error) {
      await dispose();
      if (error instanceof LiveNavigationError) throw error;
      throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
    }
  }

  async #waitForPopupMainResponse(
    popup: Page,
    captured: readonly Response[],
    captureFailure: Promise<LiveNavigationError>,
  ): Promise<Response> {
    const matches = (response: Response): boolean => {
      const status = response.status();
      return this.#isMainNavigationResponse(response, popup) &&
        !(status >= 300 && status <= 399);
    };
    const existing = [...captured].reverse().find(matches);
    if (existing !== undefined) return existing;
    try {
      const response = popup.context().waitForEvent("response", {
        predicate: matches,
        timeout: this.#transitionDwellMs,
      });
      return await Promise.race([
        response,
        captureFailure.then((error) => Promise.reject(error)),
      ]);
    } catch (error) {
      if (error instanceof LiveNavigationError) throw error;
      throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
    }
  }

  #isMainNavigationResponse(response: Response, page: Page): boolean {
    try {
      const request = response.request();
      return request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch {
      return false;
    }
  }

  #assertReceiptOrigin(value: string, origin: string): URL {
    let target: URL;
    try {
      target = new URL(value);
    } catch {
      throw new LiveNavigationError("RECEIPT_CROSS_ORIGIN");
    }
    if (
      !/^https?:$/.test(target.protocol) ||
      target.username !== "" ||
      target.password !== "" ||
      target.origin !== origin
    ) {
      throw new LiveNavigationError("RECEIPT_CROSS_ORIGIN");
    }
    return target;
  }

  async #downloadObservedPdf(
    page: Page,
    response: Response,
    origin: string,
    maxBytes: number,
    locator: string,
    initialDownload?: Promise<Download>,
  ): Promise<Buffer> {
    this.#assertReceiptOrigin(response.url(), origin);
    if (
      !response.ok() ||
      safeReceiptMediaType(response.headers()["content-type"]) !== "application/pdf" ||
      response.request().method() !== "GET" ||
      response.request().postData() !== null
    ) {
      throw new LiveNavigationError("RECEIPT_FORMAT_INVALID");
    }
    const declaredLength = safeContentLength(response.headers());
    if (declaredLength !== undefined && declaredLength > maxBytes) {
      throw new LiveNavigationError("RECEIPT_OVERSIZE");
    }
    const source = await this.#waitForPdfDownloadSource(page, initialDownload);
    if ("download" in source) {
      return await this.#readReceiptDownload(
        source.download,
        origin,
        maxBytes,
        locator,
      );
    }
    const download = page.waitForEvent("download", {
      timeout: this.#transitionDwellMs,
    });
    await this.#actions.click(page, source.control, {
      timeout: this.#transitionDwellMs,
    });
    return await this.#readReceiptDownload(
      await download,
      origin,
      maxBytes,
      locator,
    );
  }

  async #waitForPdfDownloadSource(
    page: Page,
    initialDownload: Promise<Download> | undefined,
  ): Promise<
    | { readonly download: Download }
    | { readonly control: Locator }
  > {
    const deadline = performance.now() + this.#transitionDwellMs;
    const viewerControl = (async (): Promise<{ readonly control: Locator }> => {
      do {
        const candidates: Locator[] = [];
        for (const frame of page.frames()) {
          if (!frame.url().startsWith("chrome-extension://")) continue;
          const control = frame.locator("#save");
          if (
            await control.count().catch(() => 0) === 1 &&
            await control.isVisible().catch(() => false) &&
            await control.isEnabled().catch(() => false)
          ) {
            candidates.push(control);
          }
        }
        if (candidates.length > 1) {
          throw new LiveNavigationError("RECEIPT_ENTRY_NOT_UNIQUE");
        }
        if (candidates.length === 1) return { control: candidates[0]! };
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
        }
        await page.waitForTimeout(Math.min(50, remaining));
      } while (true);
    })();
    const sources: Array<Promise<
      { readonly download: Download } | { readonly control: Locator }
    >> = [viewerControl];
    if (initialDownload !== undefined) {
      sources.push(initialDownload.then((download) => ({ download })));
    }
    return await Promise.race(sources);
  }

  async #clickForReceiptAsset(
    popup: Page,
    control: Locator,
    origin: string,
    maxBytes: number,
    locator: string,
  ): Promise<Buffer> {
    const outcome = await this.#receiptAssetAfterClick(popup, control);
    if ("download" in outcome) {
      return await this.#readReceiptDownload(
        outcome.download,
        origin,
        maxBytes,
        locator,
      );
    }
    return await this.#downloadObservedPdf(
      popup,
      outcome.response,
      origin,
      maxBytes,
      locator,
    );
  }

  async #receiptAssetAfterClick(
    popup: Page,
    control: Locator,
  ): Promise<
    | { readonly download: Download }
    | { readonly response: Response }
  > {
    const context = popup.context();
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    let resolveOutcome!: (
      value: { readonly download: Download } | { readonly response: Response },
    ) => void;
    const outcome = new Promise<
      { readonly download: Download } | { readonly response: Response }
    >((resolve) => {
      resolveOutcome = resolve;
    });
    const settle = (
      value: { readonly download: Download } | { readonly response: Response },
    ): void => {
      if (settled) return;
      settled = true;
      resolveOutcome(value);
    };
    const onDownload = (download: Download): void => settle({ download });
    const onResponse = (response: Response): void => {
      if (!this.#isMainNavigationResponse(response, popup)) return;
      if (response.status() >= 300 && response.status() <= 399) return;
      const disposition = response.headers()["content-disposition"] ?? "";
      if (/\battachment\b/i.test(disposition)) return;
      settle({ response });
    };
    popup.on("download", onDownload);
    context.on("response", onResponse);
    try {
      await this.#actions.click(popup, control, {
        timeout: this.#transitionDwellMs,
      });
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new LiveNavigationError("RECEIPT_FETCH_FAILED")),
          this.#transitionDwellMs,
        );
      });
      return await Promise.race([outcome, timeout]);
    } catch (error) {
      if (error instanceof LiveNavigationError) throw error;
      throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      popup.off("download", onDownload);
      context.off("response", onResponse);
    }
  }

  async #readReceiptDownload(
    download: Download,
    origin: string,
    maxBytes: number,
    locator: string,
  ): Promise<Buffer> {
    this.#assertReceiptOrigin(download.url(), origin);
    try {
      const stream = await download.createReadStream();
      if (stream === null) throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        if (length > maxBytes) {
          stream.destroy();
          throw new LiveNavigationError("RECEIPT_OVERSIZE");
        }
        chunks.push(bytes);
      }
      if (await download.failure() !== null) {
        throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
      }
      const body = Buffer.concat(chunks, length);
      if (
        !validPdf(body) ||
        !(await receiptHasExpectedLocator(body, "application/pdf", locator))
      ) {
        throw new LiveNavigationError("RECEIPT_FORMAT_INVALID");
      }
      return body;
    } catch (error) {
      if (error instanceof LiveNavigationError) throw error;
      throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
    } finally {
      await download.delete().catch(() => undefined);
    }
  }

  async #fetchReceiptTarget(
    page: Page,
    initialTarget: URL,
    origin: string,
    maxBytes: number,
    locator: string,
  ): Promise<Buffer> {
    let target = initialTarget;
    let response: APIResponse | undefined;
    try {
      for (let redirects = 0; redirects <= this.#maxReceiptRedirects; redirects += 1) {
        if (target.origin !== origin) {
          throw new LiveNavigationError("RECEIPT_CROSS_ORIGIN");
        }
        response = await page.context().request.get(target.href, {
          failOnStatusCode: false,
          maxRedirects: 0,
          timeout: this.#transitionDwellMs,
        });
        if (response.status() >= 300 && response.status() <= 399) {
          const location = response.headers()["location"];
          await response.dispose();
          response = undefined;
          if (!location || redirects === this.#maxReceiptRedirects) {
            throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
          }
          target = new URL(location, target);
          continue;
        }
        if (!response.ok()) throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
        const headers = response.headers();
        const contentLength = safeContentLength(headers);
        if (contentLength !== undefined && contentLength > maxBytes) {
          throw new LiveNavigationError("RECEIPT_OVERSIZE");
        }
        const body = await response.body();
        if (body.length > maxBytes) throw new LiveNavigationError("RECEIPT_OVERSIZE");
        const mediaType = safeReceiptMediaType(headers["content-type"]);
        const valid = mediaType === "application/pdf"
          ? validPdf(body)
          : mediaType === "text/html"
            ? validHtml(body) &&
              await receiptHasExpectedLocator(body, "text/html", locator)
            : false;
        if (!valid) throw new LiveNavigationError("RECEIPT_FORMAT_INVALID");
        return Buffer.from(body);
      }
      throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
    } catch (error) {
      if (error instanceof LiveNavigationError) throw error;
      throw new LiveNavigationError("RECEIPT_FETCH_FAILED");
    } finally {
      await response?.dispose().catch(() => undefined);
    }
  }
}

export interface RawErrorEvidence {
  readonly httpStatus?: unknown;
  readonly httpStatusSource?: unknown;
  readonly blockedPageTemplate?: unknown;
  readonly navigationError?: unknown;
  readonly browserError?: unknown;
  readonly proxyErrorCode?: unknown;
  readonly sessionExpired?: unknown;
  readonly validationError?: unknown;
  readonly semanticText?: unknown;
  readonly retryAfter?: unknown;
}

// Error evidence may carry only canonical, low-cardinality page markers. Do
// not persist arbitrary page text (which could contain applicant data).
const SAFE_ERROR_SEMANTIC_MARKERS = new Set([
  "request rejected",
  "access denied",
  "access blocked",
  "intrusion prevention",
  "acceso denegado",
  "ip bloqueada",
]);

function safeErrorCode(
  value: unknown,
  allowlist: ReadonlySet<string> = SAFE_NAVIGATION_ERROR_CODES,
): string | undefined {
  if (typeof value !== "string") return undefined;
  for (const match of value.toUpperCase().matchAll(/\b(?:NET::)?((?:ERR_|PROXY_)[A-Z0-9_]+)\b/g)) {
    const code = match[1];
    if (code !== undefined && allowlist.has(code)) return code;
  }
  return undefined;
}

function safeBrowserCategory(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (isBrowserTimeout(value)) return "BROWSER_TIMEOUT";
  return "BROWSER_ERROR";
}

interface StableRejectionTemplate {
  readonly marker:
    | "request rejected"
    | "access denied"
    | "access blocked"
    | "intrusion prevention"
    | "acceso denegado"
    | "ip bloqueada";
}

interface CommittedDocumentRejection {
  readonly response: Response;
  readonly request: Request;
  readonly frame: ReturnType<Response["frame"]>;
  readonly canonicalUrl: string;
  readonly navigationSequence: number;
}

function navigationRequest(request: Request): boolean {
  try {
    return typeof request.isNavigationRequest === "function" &&
      request.isNavigationRequest();
  } catch {
    return false;
  }
}

async function readVisibleRejectionTemplate(
  page: Page,
): Promise<StableRejectionTemplate | null> {
  try {
    const result = await page.evaluate(() => {
      const normalize = (value: string): string => value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLocaleLowerCase("en");
      const markerFor = (value: string): StableRejectionTemplate["marker"] | null => {
        const normalized = normalize(value);
        if (normalized === "request rejected" ||
            normalized === "the requested url was rejected" ||
            normalized === "requested url was rejected") return "request rejected";
        if (normalized === "access denied") return "access denied";
        if (normalized === "access blocked") return "access blocked";
        if (normalized === "intrusion prevention") return "intrusion prevention";
        if (normalized === "acceso denegado") return "acceso denegado";
        if (normalized === "ip bloqueada") return "ip bloqueada";
        return null;
      };
      const visible = (element: Element): boolean => {
        if (!(element instanceof HTMLElement)) return false;
        if (element.closest("[hidden], [aria-hidden=\"true\"]")) return false;
        const style = getComputedStyle(element);
        return element.getClientRects().length > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.opacity !== "0";
      };
      const matches = Array.from(document.querySelectorAll("h1, h2, h3"))
        .filter(visible)
        .map((element) => markerFor(element.textContent ?? ""))
        .filter((marker): marker is StableRejectionTemplate["marker"] => marker !== null);
      const unique = [...new Set(matches)];
      return unique.length === 1 && matches.length === 1
        ? { marker: unique[0]! }
        : null;
    });
    if (result === null || typeof result !== "object") return null;
    const marker = (result as { readonly marker?: unknown }).marker;
    return typeof marker === "string" &&
        SAFE_ERROR_SEMANTIC_MARKERS.has(marker)
      ? { marker: marker as StableRejectionTemplate["marker"] }
      : null;
  } catch {
    return null;
  }
}

/**
 * This membership is intentionally not serializable or constructible by an
 * adapter. The enumerable fields on ErrorEvidence are report data only.
 */
export function isVerifiedExplicitProxyRejectionEvidence(
  value: unknown,
): value is ErrorEvidence {
  return value !== null && typeof value === "object" &&
    EXPLICIT_PROXY_REJECTION_PROOFS.has(value);
}

/**
 * Collects only stable categories. It never stores response text, request URLs,
 * headers, cookies, tokens, or arbitrary Error messages.
 */
export class SanitizedErrorEvidenceCollector {
  readonly #page: Page | undefined;
  readonly #initialRequestUsesProxy: boolean;
  #httpStatus: number | null | undefined;
  #httpStatusSource: "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE" | undefined;
  #navigationError: string | undefined;
  #proxyErrorCode: string | undefined;
  #navigationSequence = 0;
  #currentDocumentUrl: string | null = null;
  #pendingDocumentRejection: CommittedDocumentRejection | undefined;
  #committedDocumentRejection: CommittedDocumentRejection | undefined;
  readonly #onResponse: (response: Response) => void;
  readonly #onRequestFailed: (request: Request) => void;
  readonly #onFrameNavigated: (frame: Frame) => void;

  public constructor(page?: Page, initialRequestUsesProxy = false) {
    this.#page = page;
    this.#initialRequestUsesProxy = initialRequestUsesProxy;
    this.#onResponse = (response) => {
      if (this.#page === undefined) return;
      let request: Request;
      let frame: Frame | null;
      let responseUrl: string;
      try {
        request = response.request();
        frame = response.frame();
        responseUrl = response.url();
      } catch {
        return;
      }
      if (request.resourceType() !== "document" || frame !== this.#page.mainFrame()) return;
      this.#httpStatus = response.status();
      this.#httpStatusSource = "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE";
      this.#navigationError = undefined;
      this.#proxyErrorCode = undefined;
      this.#pendingDocumentRejection = undefined;
      this.#committedDocumentRejection = undefined;
      if (response.status() !== 403 || !navigationRequest(request)) return;
      const canonicalUrl = canonicalIcpDocument(responseUrl, ICP_DOCUMENT_PATH_PATTERN);
      if (canonicalUrl === null) return;
      this.#pendingDocumentRejection = {
        response,
        request,
        frame,
        canonicalUrl,
        navigationSequence: this.#navigationSequence + 1,
      };
    };
    this.#onRequestFailed = (request) => {
      const resourceType = request.resourceType();
      const isMainFrame = request.frame() === request.frame().page().mainFrame();
      if (!isMainFrame) return;
      if (resourceType === "script" && this.#initialRequestUsesProxy) {
        const proxyErrorCode = safeErrorCode(
          request.failure()?.errorText,
          SAFE_PROXY_ERROR_CODES,
        );
        if (proxyErrorCode !== undefined) this.#proxyErrorCode = proxyErrorCode;
      }
      if (resourceType === "document") {
        this.#httpStatus = undefined;
        this.#httpStatusSource = undefined;
        this.#pendingDocumentRejection = undefined;
        this.#committedDocumentRejection = undefined;
        const navigationError = safeErrorCode(request.failure()?.errorText);
        if (navigationError !== undefined && SAFE_PROXY_ERROR_CODES.has(navigationError)) {
          if (this.#initialRequestUsesProxy) this.#proxyErrorCode = navigationError;
          this.#navigationError = undefined;
        } else {
          this.#navigationError = navigationError;
        }
      }
    };
    this.#onFrameNavigated = (frame) => {
      if (this.#page === undefined || frame !== this.#page.mainFrame()) return;
      this.#navigationSequence += 1;
      let currentUrl: string;
      try {
        currentUrl = frame.url();
      } catch {
        this.#currentDocumentUrl = null;
        this.#pendingDocumentRejection = undefined;
        this.#committedDocumentRejection = undefined;
        return;
      }
      this.#currentDocumentUrl = canonicalIcpDocument(
        currentUrl,
        ICP_DOCUMENT_PATH_PATTERN,
      );
      const pending = this.#pendingDocumentRejection;
      this.#pendingDocumentRejection = undefined;
      this.#committedDocumentRejection = pending !== undefined &&
          pending.navigationSequence === this.#navigationSequence &&
          pending.canonicalUrl === this.#currentDocumentUrl
        ? { ...pending, navigationSequence: this.#navigationSequence }
        : undefined;
    };
    page?.on("response", this.#onResponse);
    page?.on("requestfailed", this.#onRequestFailed);
    page?.on("framenavigated", this.#onFrameNavigated);
  }

  public static sanitize(input: RawErrorEvidence): ErrorEvidence {
    const result: {
      httpStatus?: number | null;
      httpStatusSource?:
        | "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE"
        | "ADAPTER_STATE_CLASSIFICATION";
      blockedPageTemplate?: "REQUEST_REJECTED";
      navigationError?: string | null;
      browserError?: string | null;
      proxyErrorCode?: string | null;
      sessionExpired?: boolean;
      validationError?: boolean;
      semanticText?: readonly string[];
    } = {};
    if (input.httpStatus === null) result.httpStatus = null;
    else if (
      typeof input.httpStatus === "number" &&
      Number.isInteger(input.httpStatus) &&
      input.httpStatus >= 100 &&
      input.httpStatus <= 599
    ) result.httpStatus = input.httpStatus;
    if (
      input.httpStatusSource === "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE" ||
      input.httpStatusSource === "ADAPTER_STATE_CLASSIFICATION"
    ) {
      result.httpStatusSource = input.httpStatusSource;
    }
    if (input.blockedPageTemplate === "REQUEST_REJECTED") {
      result.blockedPageTemplate = input.blockedPageTemplate;
    }
    const navigationError = safeErrorCode(input.navigationError);
    if (navigationError !== undefined) result.navigationError = navigationError;
    const browserError = safeBrowserCategory(input.browserError);
    if (browserError !== undefined) result.browserError = browserError;
    const proxyErrorCode = safeErrorCode(input.proxyErrorCode, SAFE_PROXY_ERROR_CODES);
    if (proxyErrorCode !== undefined) {
      result.proxyErrorCode = proxyErrorCode;
    }
    if (typeof input.sessionExpired === "boolean") {
      result.sessionExpired = input.sessionExpired;
    }
    if (typeof input.validationError === "boolean") {
      result.validationError = input.validationError;
    }
    if (Array.isArray(input.semanticText)) {
      const markers = input.semanticText
        .filter((value): value is string => typeof value === "string")
        .map((value) => normalizeText(value))
        .filter((value) => SAFE_ERROR_SEMANTIC_MARKERS.has(value));
      if (markers.length > 0) result.semanticText = [...new Set(markers)];
    }
    return result;
  }

  public capture(input: RawErrorEvidence = {}): ErrorEvidence {
    return SanitizedErrorEvidenceCollector.sanitize({
      ...input,
      ...(input.httpStatus === undefined ? { httpStatus: this.#httpStatus } : {}),
      ...(input.httpStatusSource === undefined
        ? this.#httpStatusSource === undefined
          ? {}
          : { httpStatusSource: this.#httpStatusSource }
        : {}),
      ...(input.navigationError === undefined
        ? { navigationError: this.#navigationError }
        : {}),
    });
  }

  /**
   * Captures the destructive-rejection proof without accepting any
   * caller-supplied provenance, template, or semantic marker. The returned
   * object's enumerable fields are still report-only; the private WeakSet
   * membership is the only authorization carried to the destructive gate.
   */
  public async captureVerified(input: RawErrorEvidence = {}): Promise<ErrorEvidence> {
    const captured = this.capture({
      ...input,
      ...(this.#httpStatus === undefined ? {} : { httpStatus: this.#httpStatus }),
      ...(this.#httpStatusSource === undefined
        ? {}
        : { httpStatusSource: this.#httpStatusSource }),
    });
    const committed = this.#committedDocumentRejection;
    if (this.#page === undefined || committed === undefined ||
        committed.navigationSequence !== this.#navigationSequence ||
        committed.frame !== this.#page.mainFrame() ||
        committed.response.status() !== 403 ||
        !navigationRequest(committed.request)) return captured;
    let pageUrl: string;
    try {
      pageUrl = this.#page.url();
    } catch {
      return captured;
    }
    if (canonicalIcpDocument(pageUrl, ICP_DOCUMENT_PATH_PATTERN) !== committed.canonicalUrl) {
      return captured;
    }
    const template = await readVisibleRejectionTemplate(this.#page);
    if (template === null || committed.navigationSequence !== this.#navigationSequence) {
      return captured;
    }
    let documentUrl: string | null = null;
    try {
      documentUrl = await this.#page.evaluate(() => location.href);
    } catch {
      return captured;
    }
    if (typeof documentUrl !== "string" ||
        canonicalIcpDocument(documentUrl, ICP_DOCUMENT_PATH_PATTERN) !== committed.canonicalUrl ||
        this.#currentDocumentUrl !== committed.canonicalUrl ||
        committed.navigationSequence !== this.#navigationSequence) return captured;
    const verified = Object.freeze(SanitizedErrorEvidenceCollector.sanitize({
      ...captured,
      httpStatus: 403,
      httpStatusSource: "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE",
      blockedPageTemplate: "REQUEST_REJECTED",
      semanticText: [template.marker],
    }));
    EXPLICIT_PROXY_REJECTION_PROOFS.add(verified);
    return verified;
  }

  public captureStallErrorEvidence(): ErrorEvidence {
    return SanitizedErrorEvidenceCollector.sanitize({
      proxyErrorCode: this.#proxyErrorCode,
    });
  }

  public dispose(): void {
    this.#page?.off("response", this.#onResponse);
    this.#page?.off("requestfailed", this.#onRequestFailed);
    this.#page?.off("framenavigated", this.#onFrameNavigated);
  }
}
