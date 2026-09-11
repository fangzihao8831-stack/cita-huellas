import { AdsPowerApiError, type AdsPowerApiOperation } from "./adspower-errors.js";
import type {
  AdsPowerCreatedProfile,
  AdsPowerProfile,
  AdsPowerProfilePage,
  AdsPowerProfileStatus,
  AdsPowerStartResult,
  AdsPowerUserProxyConfig,
} from "./adspower-types.js";

export interface AdsPowerApiEnvelope {
  readonly code: number;
  readonly message: string | undefined;
  readonly data: unknown;
}

export interface AdsPowerRateLimitSignal {
  readonly kind: "rate-limit";
}

export function isAdsPowerRateLimitSignal(
  value: unknown,
): value is AdsPowerRateLimitSignal {
  return typeof value === "object" && value !== null &&
    (value as { readonly kind?: unknown }).kind === "rate-limit";
}

export function isAdsPowerTooManyRequests(message: string | undefined): boolean {
  return message !== undefined && /too\s+many\s+requests?\b|rate\s*limit/i.test(message);
}

export function parseAdsPowerEnvelope(
  value: unknown,
  operation: AdsPowerApiOperation,
): AdsPowerApiEnvelope {
  if (!isRecord(value) || typeof value.code !== "number" || !Number.isSafeInteger(value.code)) {
    throw new AdsPowerApiError(operation, "RESPONSE_INVALID");
  }
  if (value.msg !== undefined && typeof value.msg !== "string") {
    throw new AdsPowerApiError(operation, "RESPONSE_INVALID");
  }
  return {
    code: value.code,
    message: value.msg as string | undefined,
    data: value.data,
  };
}

export function parseAdsPowerProfilePage(
  value: unknown,
  requestedLimit: number,
): AdsPowerProfilePage {
  if (!isRecord(value) || !Array.isArray(value.list)) {
    throw new AdsPowerApiError("list", "RESPONSE_INVALID");
  }
  const profiles = value.list.map(parseAdsPowerProfile);
  const page = integerField(value.page, "list");
  const responseLimit = value.limit ?? value.page_size ?? requestedLimit;
  const limit = boundedInteger(responseLimit, 1, 100, "ADSPOWER_LIST_LIMIT_INVALID");
  const totalValue = value.total ?? value.total_count ?? value.totals;
  const total = totalValue === undefined
    ? undefined
    : nonNegativeIntegerValue(totalValue, "ADSPOWER_TOTAL_INVALID");
  const hasMore = total === undefined
    ? profiles.length === limit
    : page * limit < total;
  return {
    profiles,
    page,
    limit,
    ...(total === undefined ? {} : { total }),
    hasMore,
  };
}

export function parseAdsPowerProfile(value: unknown): AdsPowerProfile {
  if (!isRecord(value)) throw new AdsPowerApiError("list", "PROFILE_INVALID");
  const profileId = requiredString(value.profile_id, "list");
  const profileNo = requiredString(value.profile_no, "list");
  const name = optionalString(value.name, "list") ?? "";
  const remark = optionalString(value.remark, "list") ?? "";
  const groupId = optionalString(value.group_id, "list") ?? "";
  const createdTime = optionalTimestamp(value.created_time, "list");
  const lastOpenTime = optionalTimestamp(value.last_open_time, "list");
  const userProxyConfig = parseStoredProxyConfig(value.user_proxy_config);
  return {
    profileId,
    profileNo,
    name,
    remark,
    groupId,
    ...(createdTime === undefined ? {} : { createdTime }),
    ...(lastOpenTime === undefined ? {} : { lastOpenTime }),
    userProxyConfig,
  };
}

export function parseAdsPowerCreatedProfile(value: unknown): AdsPowerCreatedProfile {
  if (!isRecord(value)) throw new AdsPowerApiError("create", "RESPONSE_INVALID");
  return {
    profileId: requiredString(value.profile_id, "create"),
    profileNo: requiredString(value.profile_no, "create"),
  };
}

export function parseAdsPowerStartResult(
  profileId: string,
  value: unknown,
): AdsPowerStartResult {
  if (!isRecord(value) || !isRecord(value.ws)) {
    throw new AdsPowerApiError("start", "RESPONSE_INVALID");
  }
  const cdpUrl = requiredCdpUrl(value.ws.puppeteer, "start");
  const debugPort = value.debug_port === undefined
    ? undefined
    : requiredString(value.debug_port, "start");
  return {
    profileId,
    cdpUrl,
    ...(debugPort === undefined ? {} : { debugPort }),
  };
}

export function parseAdsPowerProfileStatus(
  profileId: string,
  value: unknown,
): AdsPowerProfileStatus {
  if (!isRecord(value) || typeof value.status !== "string") {
    throw new AdsPowerApiError("active", "RESPONSE_INVALID");
  }
  const normalized = value.status.toLowerCase();
  if (normalized !== "active" && normalized !== "inactive") {
    throw new AdsPowerApiError("active", "STATUS_INVALID");
  }
  const ws = isRecord(value.ws) ? value.ws : undefined;
  if (normalized === "active" && (ws === undefined || ws.puppeteer === undefined)) {
    throw new AdsPowerApiError("active", "CDP_URL_INVALID");
  }
  const cdpUrl = ws?.puppeteer === undefined
    ? undefined
    : requiredCdpUrl(ws.puppeteer, "active");
  const debugPort = value.debug_port === undefined
    ? undefined
    : requiredString(value.debug_port, "active");
  return {
    profileId,
    status: normalized === "active" ? "ACTIVE" : "INACTIVE",
    ...(cdpUrl === undefined ? {} : { cdpUrl }),
    ...(debugPort === undefined ? {} : { debugPort }),
  };
}

export function assertAdsPowerOptionalObjectData(
  value: unknown,
  operation: AdsPowerApiOperation,
): void {
  if (value !== undefined && !isRecord(value)) {
    throw new AdsPowerApiError(operation, "RESPONSE_INVALID");
  }
}

export async function readAdsPowerBoundedResponse(
  response: Response,
  maxBytes: number,
  operation: AdsPowerApiOperation,
): Promise<string> {
  if (response.body === null) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new AdsPowerApiError(operation, "RESPONSE_TOO_LARGE");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      total += result.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new AdsPowerApiError(operation, "RESPONSE_TOO_LARGE");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function parseStoredProxyConfig(value: unknown): AdsPowerUserProxyConfig {
  if (!isRecord(value) || typeof value.proxy_soft !== "string" || value.proxy_soft === "") {
    throw new AdsPowerApiError("list", "PROXY_CONFIG_INVALID");
  }
  if (value.proxy_soft === "no_proxy") return { proxy_soft: "no_proxy" };
  if (
    value.proxy_soft === "other" &&
    isProxyProtocol(value.proxy_type) &&
    typeof value.proxy_host === "string" &&
    typeof value.proxy_port === "string" &&
    typeof value.proxy_user === "string" &&
    typeof value.proxy_password === "string"
  ) {
    return {
      proxy_soft: "other",
      proxy_type: value.proxy_type,
      proxy_host: value.proxy_host,
      proxy_port: value.proxy_port,
      proxy_user: value.proxy_user,
      proxy_password: value.proxy_password,
    };
  }
  return { proxy_soft: value.proxy_soft };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, operation: AdsPowerApiOperation): string {
  if (typeof value !== "string" || value.trim() === "" || /[\0\r\n]/.test(value)) {
    throw new AdsPowerApiError(operation, "RESPONSE_INVALID");
  }
  return value;
}

function optionalString(value: unknown, operation: AdsPowerApiOperation): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || /[\0\r\n]/.test(value)) {
    throw new AdsPowerApiError(operation, "RESPONSE_INVALID");
  }
  return value;
}

function optionalTimestamp(value: unknown, operation: AdsPowerApiOperation): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new AdsPowerApiError(operation, "TIMESTAMP_INVALID");
  }
  return parsed;
}

function integerField(value: unknown, operation: AdsPowerApiOperation): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new AdsPowerApiError(operation, "PAGE_INVALID");
  }
  return value;
}

function nonNegativeIntegerValue(value: unknown, errorKind: string): number {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new AdsPowerApiError("list", errorKind);
  }
  return parsed;
}

function boundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  errorKind: string,
): number {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new AdsPowerApiError("list", errorKind);
  }
  return parsed;
}

function isProxyProtocol(value: unknown): value is "http" | "https" | "socks5" {
  return value === "http" || value === "https" || value === "socks5";
}

function requiredCdpUrl(value: unknown, operation: AdsPowerApiOperation): string {
  if (typeof value !== "string" || value.length > 2_048) {
    throw new AdsPowerApiError(operation, "CDP_URL_INVALID");
  }
  try {
    const url = new URL(value);
    if ((url.protocol !== "ws:" && url.protocol !== "wss:") ||
      url.username !== "" || url.password !== "" || url.hostname === "") {
      throw new Error("invalid cdp url");
    }
  } catch {
    throw new AdsPowerApiError(operation, "CDP_URL_INVALID");
  }
  return value;
}
