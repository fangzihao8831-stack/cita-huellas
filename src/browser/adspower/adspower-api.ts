import { randomUUID } from "node:crypto";

import {
  discoverAdsPowerEndpoint,
  validateAdsPowerEndpoint,
} from "./adspower-endpoint.js";
import type {
  AdsPowerApiClientOptions,
  AdsPowerCreatedProfile,
  AdsPowerCreateProfileInput,
  AdsPowerCreateProfileRequest,
  AdsPowerListProfilesOptions,
  AdsPowerListProfilesRequest,
  AdsPowerProfile,
  AdsPowerProfilePage,
  AdsPowerProfileStatus,
  AdsPowerProxyDescriptor,
  AdsPowerProxyInput,
  AdsPowerStartOptions,
  AdsPowerStartProfileRequest,
  AdsPowerStartResult,
  AdsPowerUpdateProfileRequest,
  AdsPowerUserProxyConfig,
} from "./adspower-types.js";

export * from "./adspower-types.js";
export * from "./adspower-endpoint.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_LIST_INTERVAL_MS = 1_000;
const DEFAULT_FINGERPRINT_CONFIG = Object.freeze({
  automatic_timezone: "1",
}) satisfies Readonly<Record<string, unknown>>;

const API_PREFIX = "/api/v2/browser-profile";

export type AdsPowerApiOperation =
  | "list"
  | "create"
  | "update"
  | "start"
  | "active"
  | "stop"
  | "delete";

export class AdsPowerApiError extends Error {
  readonly operation: AdsPowerApiOperation;
  readonly code: number | undefined;
  readonly httpStatus: number | undefined;
  readonly retryable: boolean;

  constructor(
    operation: AdsPowerApiOperation,
    kind: string,
    options: {
      readonly code?: number;
      readonly httpStatus?: number;
      readonly retryable?: boolean;
    } = {},
  ) {
    // Never include the AdsPower message or request body. Both may contain
    // proxy credentials supplied in user_proxy_config.
    super(kind.startsWith("ADSPOWER_") ? kind : `ADSPOWER_API_${kind}`);
    this.name = "AdsPowerApiError";
    this.operation = operation;
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.retryable = options.retryable ?? false;
  }
}

interface InternalResponse {
  readonly code: number;
  readonly message: string | undefined;
  readonly data: unknown;
}

interface RateLimitSignal {
  readonly kind: "rate-limit";
}

function isRateLimitSignal(value: unknown): value is RateLimitSignal {
  return typeof value === "object" && value !== null &&
    (value as { readonly kind?: unknown }).kind === "rate-limit";
}

/**
 * Small, dependency-injected wrapper around AdsPower's Local API V2.
 *
 * Every operation goes through one queue. This prevents two workers from
 * mutating the same Local API at once and gives profile-list calls their own
 * production spacing without adding a second concurrency mechanism.
 */
export class AdsPowerApiClient {
  readonly #endpoint: string | undefined;
  readonly #endpointFile: string | undefined;
  readonly #env: NodeJS.ProcessEnv | undefined;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #maxRateLimitRetries: number;
  readonly #retryDelayMs: number;
  readonly #delay: (milliseconds: number) => Promise<void>;
  readonly #listIntervalMs: number;
  readonly #marker: () => string;
  readonly #now: () => number;
  #queue: Promise<void> = Promise.resolve();
  #lastListStartedAt: number | undefined;

  constructor(options: AdsPowerApiClientOptions = {}) {
    this.#endpoint = options.endpoint === undefined
      ? undefined
      : validateAdsPowerEndpoint(options.endpoint);
    this.#endpointFile = options.endpointFile;
    this.#env = options.env;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = positiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      "ADSPOWER_TIMEOUT_INVALID");
    this.#maxResponseBytes = positiveInteger(
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      "ADSPOWER_RESPONSE_LIMIT_INVALID",
    );
    this.#maxRateLimitRetries = boundedInteger(
      options.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES,
      0,
      10,
      "ADSPOWER_RETRY_LIMIT_INVALID",
    );
    this.#retryDelayMs = nonNegativeInteger(
      options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      "ADSPOWER_RETRY_DELAY_INVALID",
    );
    this.#delay = options.delay ?? delay;
    this.#listIntervalMs = nonNegativeInteger(
      options.listIntervalMs ?? DEFAULT_LIST_INTERVAL_MS,
      "ADSPOWER_LIST_INTERVAL_INVALID",
    );
    this.#marker = options.marker ?? (() => `cita-huellas/${randomUUID()}`);
    this.#now = options.now ?? Date.now;
  }

  async listProfiles(
    options: AdsPowerListProfilesOptions = {},
  ): Promise<AdsPowerProfilePage> {
    const request = makeListRequest(options);
    return this.#enqueue("list", async () => {
      await this.#waitForListInterval();
      const data = await this.#request("list", "POST", `${API_PREFIX}/list`, request);
      return parseProfilePage(data, request.limit);
    });
  }

  /** Fetch every remote profile, including externally-created profiles. */
  async listAllProfiles(
    options: Omit<AdsPowerListProfilesOptions, "page"> = {},
  ): Promise<readonly AdsPowerProfile[]> {
    const profiles: AdsPowerProfile[] = [];
    let page = 1;
    const limit = options.limit ?? 100;
    while (true) {
      const result = await this.listProfiles({ ...options, page, limit });
      profiles.push(...result.profiles);
      if (!result.hasMore) return profiles;
      page += 1;
      if (page > 10_000) {
        throw new AdsPowerApiError("list", "PAGINATION_INVALID");
      }
    }
  }

  async createProfile(
    input: AdsPowerCreateProfileInput = {},
  ): Promise<AdsPowerCreatedProfile> {
    return this.#enqueue("create", async () => {
      const marker = input.marker ?? this.#marker();
      assertMarker(marker);
      const fingerprintConfig = input.fingerprintConfig ?? DEFAULT_FINGERPRINT_CONFIG;
      assertFingerprintConfig(fingerprintConfig);
      const request: AdsPowerCreateProfileRequest = {
        group_id: "0",
        remark: marker,
        user_proxy_config: toAdsPowerUserProxyConfig(input.proxy),
        fingerprint_config: fingerprintConfig,
      };
      const data = await this.#request("create", "POST", `${API_PREFIX}/create`, request);
      return parseCreatedProfile(data);
    });
  }

  async updateProfile(
    profileId: string,
    proxy: AdsPowerProxyInput = undefined,
  ): Promise<void> {
    assertProfileId(profileId, "update");
    return this.#enqueue("update", async () => {
      const request: AdsPowerUpdateProfileRequest = {
        profile_id: profileId,
        user_proxy_config: toAdsPowerUserProxyConfig(proxy),
      };
      const data = await this.#request("update", "POST", `${API_PREFIX}/update`, request);
      assertOptionalObjectData(data, "update");
    });
  }

  async startProfile(
    profileId: string,
    options: AdsPowerStartOptions = {},
  ): Promise<AdsPowerStartResult> {
    assertProfileId(profileId, "start");
    const request: AdsPowerStartProfileRequest = {
      profile_id: profileId,
      last_opened_tabs: "0",
      proxy_detection: "0",
      ...(options.headless === undefined ? {} : { headless: options.headless ? "1" : "0" }),
      ...(options.cdpMask === undefined ? {} : { cdp_mask: options.cdpMask ? "1" : "0" }),
      ...(options.deleteCache === undefined ? {} : {
        delete_cache: options.deleteCache ? "1" : "0",
      }),
      ...(options.launchArgs === undefined ? {} : { launch_args: options.launchArgs }),
    };
    return this.#enqueue("start", async () => {
      const data = await this.#request("start", "POST", `${API_PREFIX}/start`, request);
      return parseStartResult(profileId, data);
    });
  }

  async getProfileStatus(profileId: string): Promise<AdsPowerProfileStatus> {
    assertProfileId(profileId, "active");
    return this.#enqueue("active", async () => {
      const endpoint = await this.#resolveEndpoint();
      const query = `?profile_id=${encodeURIComponent(profileId)}`;
      const data = await this.#requestAtEndpoint(
        "active",
        "GET",
        `${API_PREFIX}/active${query}`,
        undefined,
        endpoint,
      );
      return parseStatus(profileId, data);
    });
  }

  async stopProfile(profileId: string): Promise<void> {
    assertProfileId(profileId, "stop");
    return this.#enqueue("stop", async () => {
      const data = await this.#request("stop", "POST", `${API_PREFIX}/stop`, {
        profile_id: profileId,
      });
      assertOptionalObjectData(data, "stop");
    });
  }

  async deleteProfiles(profileIds: readonly string[]): Promise<void> {
    assertProfileIds(profileIds);
    if (profileIds.length > 100) throw new AdsPowerApiError("delete", "ID_LIST_INVALID");
    const ids = profileIds.slice();
    return this.#enqueue("delete", async () => {
      const data = await this.#request("delete", "POST", `${API_PREFIX}/delete`, {
        profile_id: ids,
      });
      assertOptionalObjectData(data, "delete");
    });
  }

  async deleteProfile(profileId: string): Promise<void> {
    return this.deleteProfiles([profileId]);
  }

  /** Alias used by callers that name the endpoint after its action. */
  async status(profileId: string): Promise<AdsPowerProfileStatus> {
    return this.getProfileStatus(profileId);
  }

  #enqueue<T>(operation: AdsPowerApiOperation, task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(() => undefined, () => undefined);
    return run.catch((error: unknown) => {
      if (error instanceof AdsPowerApiError) throw error;
      if (error instanceof Error && /^ADSPOWER_[A-Z0-9_]+$/.test(error.message)) {
        throw error;
      }
      throw new AdsPowerApiError(operation, "UNEXPECTED_FAILURE");
    });
  }

  async #waitForListInterval(): Promise<void> {
    const now = this.#now();
    if (!Number.isFinite(now)) throw new AdsPowerApiError("list", "CLOCK_INVALID");
    const previous = this.#lastListStartedAt;
    if (previous !== undefined) {
      const remaining = this.#listIntervalMs - (now - previous);
      if (remaining > 0) await this.#delay(remaining);
    }
    this.#lastListStartedAt = this.#now();
  }

  async #request(
    operation: AdsPowerApiOperation,
    method: "GET" | "POST",
    path: string,
    body: unknown,
  ): Promise<unknown> {
    const endpoint = await this.#resolveEndpoint();
    return this.#requestAtEndpoint(operation, method, path, body, endpoint);
  }

  async #requestAtEndpoint(
    operation: AdsPowerApiOperation,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    endpoint: string,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await this.#fetchJson(operation, method, path, body, endpoint);
        return response.data;
      } catch (error: unknown) {
        if (!isRateLimitSignal(error) || attempt >= this.#maxRateLimitRetries) {
          if (isRateLimitSignal(error)) {
            throw new AdsPowerApiError(operation, "RATE_LIMITED", { retryable: true });
          }
          throw error;
        }
        await this.#delay(this.#retryDelayMs * (attempt + 1));
      }
    }
  }

  async #fetchJson(
    operation: AdsPowerApiOperation,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    endpoint: string,
  ): Promise<InternalResponse> {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timeoutError: AdsPowerApiError | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        timeoutError = new AdsPowerApiError(operation, "TIMEOUT", { retryable: true });
        reject(timeoutError);
      }, this.#timeoutMs);
    });
    try {
      const init: RequestInit = {
        method,
        signal: controller.signal,
        ...(method === "POST" ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        } : {}),
      };
      const response = await Promise.race([
        this.#fetch(`${endpoint}${path}`, init),
        timeoutPromise,
      ]);
      if (response.status === 429) {
        throw { kind: "rate-limit" } satisfies RateLimitSignal;
      }
      if (!response.ok) {
        throw new AdsPowerApiError(operation, "HTTP_ERROR", { httpStatus: response.status });
      }

      const text = await Promise.race([
        readBoundedResponse(response, this.#maxResponseBytes, operation),
        timeoutPromise,
      ]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new AdsPowerApiError(operation, "RESPONSE_INVALID");
      }
      const envelope = parseEnvelope(parsed, operation);
      if (envelope.code !== 0) {
        if (envelope.code === -1 && isTooManyRequests(envelope.message)) {
          throw { kind: "rate-limit" } satisfies RateLimitSignal;
        }
        throw new AdsPowerApiError(operation, "REMOTE_ERROR", { code: envelope.code });
      }
      return envelope;
    } catch (error: unknown) {
      if (error instanceof AdsPowerApiError || isRateLimitSignal(error)) {
        throw error;
      }
      if (timeoutError !== undefined || controller.signal.aborted) {
        throw timeoutError ?? new AdsPowerApiError(operation, "TIMEOUT", { retryable: true });
      }
      throw new AdsPowerApiError(operation, "UNAVAILABLE", { retryable: true });
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  async #resolveEndpoint(): Promise<string> {
    if (this.#endpoint !== undefined) return this.#endpoint;
    return discoverAdsPowerEndpoint({
      ...(this.#env === undefined ? {} : { env: this.#env }),
      ...(this.#endpointFile === undefined ? {} : { localApiPath: this.#endpointFile }),
    });
  }
}

export function parseAdsPowerProxyUrl(value: string): AdsPowerProxyDescriptor {
  if (typeof value !== "string" || /[\0\r\n]/.test(value)) {
    throw new Error("ADSPOWER_PROXY_INVALID");
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("ADSPOWER_PROXY_INVALID");
  }
  const protocol = url.protocol.slice(0, -1);
  if (!isProxyProtocol(protocol) || !url.hostname || !isUsablePort(url.port, protocol)) {
    throw new Error("ADSPOWER_PROXY_INVALID");
  }
  if (
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search !== "" ||
    url.hash !== ""
  ) throw new Error("ADSPOWER_PROXY_INVALID");
  try {
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if ((username === "") !== (password === "") || /[\0\r\n]/.test(username) ||
      /[\0\r\n]/.test(password)) {
      throw new Error("invalid credentials");
    }
    return {
      protocol,
      host: url.hostname.startsWith("[") && url.hostname.endsWith("]")
        ? url.hostname.slice(1, -1)
        : url.hostname,
      port: url.port === "" ? defaultProxyPort(protocol) : Number(url.port),
      username: username === "" ? null : username,
      password: password === "" ? null : password,
    };
  } catch {
    throw new Error("ADSPOWER_PROXY_INVALID");
  }
}

export function toAdsPowerUserProxyConfig(
  input: AdsPowerProxyInput,
): AdsPowerUserProxyConfig {
  if (input === undefined || input === null) return { proxy_soft: "no_proxy" };
  const descriptor = typeof input === "string" ? parseAdsPowerProxyUrl(input) : input;
  if (!isProxyDescriptor(descriptor)) throw new Error("ADSPOWER_PROXY_INVALID");
  if (
    !isProxyProtocol(descriptor.protocol) ||
    !descriptor.host ||
    !Number.isSafeInteger(descriptor.port) ||
    descriptor.port < 1 ||
    descriptor.port > 65_535 ||
    (descriptor.username === null) !== (descriptor.password === null) ||
    (descriptor.username !== null && /[\0\r\n]/.test(descriptor.username)) ||
    (descriptor.password !== null && /[\0\r\n]/.test(descriptor.password))
  ) throw new Error("ADSPOWER_PROXY_INVALID");
  return {
    proxy_soft: "other",
    proxy_type: descriptor.protocol,
    proxy_host: descriptor.host,
    proxy_port: String(descriptor.port),
    proxy_user: descriptor.username ?? "",
    proxy_password: descriptor.password ?? "",
  };
}

function makeListRequest(options: AdsPowerListProfilesOptions): AdsPowerListProfilesRequest {
  const page = options.page ?? 1;
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new AdsPowerApiError("list", "PAGE_INVALID");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new AdsPowerApiError("list", "ADSPOWER_LIST_LIMIT_INVALID");
  }
  const request: AdsPowerListProfilesRequest = { page, limit };
  if (options.profileIds !== undefined) {
    assertStringList(options.profileIds, "PROFILE_ID_LIST_INVALID");
    Object.assign(request, { profile_id: options.profileIds.slice() });
  }
  if (options.profileNos !== undefined) {
    assertStringList(options.profileNos, "PROFILE_NO_LIST_INVALID");
    Object.assign(request, { profile_no: options.profileNos.slice() });
  }
  return request;
}

function parseEnvelope(value: unknown, operation: AdsPowerApiOperation): InternalResponse {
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

function parseProfilePage(value: unknown, requestedLimit: number): AdsPowerProfilePage {
  if (!isRecord(value) || !Array.isArray(value.list)) {
    throw new AdsPowerApiError("list", "RESPONSE_INVALID");
  }
  const profiles = value.list.map(parseProfile);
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

function parseProfile(value: unknown): AdsPowerProfile {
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
  // Profiles created manually may use a named AdsPower proxy provider. Keep
  // the non-secret software name for catalog accounting without guessing its
  // provider-specific fields.
  return { proxy_soft: value.proxy_soft };
}

function parseCreatedProfile(value: unknown): AdsPowerCreatedProfile {
  if (!isRecord(value)) throw new AdsPowerApiError("create", "RESPONSE_INVALID");
  return {
    profileId: requiredString(value.profile_id, "create"),
    profileNo: requiredString(value.profile_no, "create"),
  };
}

function parseStartResult(profileId: string, value: unknown): AdsPowerStartResult {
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

function parseStatus(profileId: string, value: unknown): AdsPowerProfileStatus {
  if (!isRecord(value) || typeof value.status !== "string") {
    throw new AdsPowerApiError("active", "RESPONSE_INVALID");
  }
  const normalized = value.status.toLowerCase();
  if (normalized !== "active" && normalized !== "inactive") {
    throw new AdsPowerApiError("active", "STATUS_INVALID");
  }
  const ws = isRecord(value.ws) ? value.ws : undefined;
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

function assertOptionalObjectData(value: unknown, operation: AdsPowerApiOperation): void {
  if (value !== undefined && !isRecord(value)) {
    throw new AdsPowerApiError(operation, "RESPONSE_INVALID");
  }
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
  const text = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(text) || text < 0) {
    throw new AdsPowerApiError(operation, "TIMESTAMP_INVALID");
  }
  return text;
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

function nonNegativeInteger(value: number, errorKind: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(errorKind);
  return value;
}

function positiveInteger(value: number, errorKind: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(errorKind);
  return value;
}

function boundedInteger(value: unknown, minimum: number, maximum: number, errorKind: string): number {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new AdsPowerApiError("list", errorKind);
  }
  return parsed;
}

function assertStringList(value: readonly string[], errorKind: string): void {
  if (!Array.isArray(value) || value.some((item) =>
    typeof item !== "string" || item.trim() === "" || /[\0\r\n]/.test(item)
  )) throw new AdsPowerApiError("list", errorKind);
}

function assertProfileId(value: string, operation: AdsPowerApiOperation): void {
  if (typeof value !== "string" || value.trim() === "" || /[\0\r\n]/.test(value)) {
    throw new AdsPowerApiError(operation, "PROFILE_ID_INVALID");
  }
}

function assertProfileIds(values: readonly string[]): void {
  if (!Array.isArray(values) || values.length === 0 || values.some((value) =>
    typeof value !== "string" || value.trim() === "" || /[\0\r\n]/.test(value)
  )) throw new AdsPowerApiError("delete", "ID_LIST_INVALID");
}

function assertMarker(value: string): void {
  if (typeof value !== "string" || value.trim() === "" || value.length > 100 ||
    /[\0\r\n]/.test(value)) throw new AdsPowerApiError("create", "MARKER_INVALID");
}

function assertFingerprintConfig(value: Readonly<Record<string, unknown>>): void {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new AdsPowerApiError("create", "FINGERPRINT_CONFIG_INVALID");
  }
}

function isProxyDescriptor(value: unknown): value is AdsPowerProxyDescriptor {
  return isRecord(value) &&
    typeof value.protocol === "string" &&
    typeof value.host === "string" &&
    typeof value.port === "number" &&
    (value.username === null || typeof value.username === "string") &&
    (value.password === null || typeof value.password === "string");
}

function isProxyProtocol(value: unknown): value is "http" | "https" | "socks5" {
  return value === "http" || value === "https" || value === "socks5";
}

function isUsablePort(value: string, protocol: string): boolean {
  if (value === "") return protocol === "http" || protocol === "https" || protocol === "socks5";
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65_535;
}

function defaultProxyPort(protocol: string): number {
  return protocol === "http" ? 80 : protocol === "https" ? 443 : 1080;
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

async function readBoundedResponse(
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

function isTooManyRequests(message: string | undefined): boolean {
  return message !== undefined && /too\s+many\s+requests|rate\s*limit/i.test(message);
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}
