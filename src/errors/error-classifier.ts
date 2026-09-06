import { ErrorKind } from "../domain/index.js";
import { normalizeText } from "../recognition/normalize.js";

export interface ErrorEvidence {
  readonly httpStatus?: number | null;
  /** Provenance of a status. Synthetic adapter classifications are not
   * eligible for destructive proxy/Profile actions. */
  readonly httpStatusSource?: ErrorEvidenceHttpStatusSource;
  /** Fixed template marker extracted from title/heading structure. */
  readonly blockedPageTemplate?: "REQUEST_REJECTED";
  readonly retryAfter?: string | null;
  readonly semanticText?: readonly string[];
  readonly navigationError?: string | null;
  readonly browserError?: string | null;
  readonly proxyErrorCode?: string | null;
  readonly sessionExpired?: boolean;
  readonly validationError?: boolean;
}

export type ErrorEvidenceHttpStatusSource =
  | "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE"
  | "ADAPTER_STATE_CLASSIFICATION";

export interface ErrorClassification {
  readonly kind: ErrorKind;
  readonly reason: string;
  readonly retryAfterMs?: number;
}

const BLOCK_MARKERS = [
  "intrusion prevention",
  "access denied",
  "access blocked",
  "request rejected",
  "acceso denegado",
  "ip bloqueada",
];

const EXPLICIT_PROXY_CODES = [
  "ERR_INVALID_AUTH_CREDENTIALS",
  "ERR_NO_SUPPORTED_PROXIES",
  "ERR_PROXY_CONNECTION_FAILED",
  "ERR_PROXY_AUTH_UNSUPPORTED",
  "ERR_PROXY_CERTIFICATE_INVALID",
  "ERR_TUNNEL_CONNECTION_FAILED",
  "PROXY_DNS_FAILED",
  "PROXY_HANDSHAKE_FAILED",
];

const EXPLICIT_PROXY_ERROR_CODES = [
  ...EXPLICIT_PROXY_CODES,
  "ERR_EMPTY_RESPONSE",
  "ERR_SOCKS_CONNECTION_FAILED",
];

function retryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return undefined;
  return Math.max(0, instant - Date.now());
}

export class ErrorClassifier {
  classify(evidence: ErrorEvidence): ErrorClassification {
    const text = normalizeText((evidence.semanticText ?? []).join(" "));

    if (
      evidence.httpStatus === 403 ||
      BLOCK_MARKERS.some((marker) => text.includes(marker))
    ) {
      return { kind: ErrorKind.BLOCKED, reason: "explicit-block-evidence" };
    }
    if (evidence.httpStatus === 429 || /\btoo many requests\b/.test(text)) {
      const delay = retryAfterMs(evidence.retryAfter);
      return {
        kind: ErrorKind.RATE_LIMITED,
        reason: "rate-limit-evidence",
        ...(delay === undefined ? {} : { retryAfterMs: delay }),
      };
    }
    if (
      evidence.httpStatus !== null &&
      evidence.httpStatus !== undefined &&
      evidence.httpStatus >= 500 &&
      evidence.httpStatus <= 599
    ) {
      return { kind: ErrorKind.ORIGIN_ERROR, reason: "origin-http-status" };
    }
    if (
      ((evidence.proxyErrorCode &&
        EXPLICIT_PROXY_ERROR_CODES.includes(evidence.proxyErrorCode.toUpperCase())) ||
        (evidence.navigationError &&
          EXPLICIT_PROXY_CODES.includes(evidence.navigationError.toUpperCase())))
    ) {
      return {
        kind: ErrorKind.PROXY_TRANSPORT_ERROR,
        reason: "explicit-proxy-transport-evidence",
      };
    }
    if (evidence.sessionExpired) {
      return { kind: ErrorKind.SESSION_EXPIRED, reason: "session-expired" };
    }
    if (evidence.validationError) {
      return { kind: ErrorKind.VALIDATION_ERROR, reason: "validation-error" };
    }
    return {
      kind: ErrorKind.UNKNOWN_NETWORK,
      reason:
        evidence.navigationError || evidence.browserError
          ? "unattributed-network-or-browser-error"
          : "insufficient-error-evidence",
    };
  }
}
