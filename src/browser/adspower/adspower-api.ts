import { randomUUID } from "node:crypto";
import { AdsPowerTrashClient } from "./adspower-trash.js";

import {
  discoverAdsPowerEndpoint,
  validateAdsPowerEndpoint,
} from "./adspower-endpoint.js";
import {
  AdsPowerApiError,
  type AdsPowerApiOperation,
} from "./adspower-errors.js";
import {
  parseAdsPowerProxyUrl,
  toAdsPowerUserProxyConfig,
} from "./adspower-proxy-codec.js";
import {
  assertAdsPowerOptionalObjectData,
  isAdsPowerTooManyRequests,
  isAdsPowerRateLimitSignal,
  parseAdsPowerEnvelope,
  parseAdsPowerCreatedProfile,
  parseAdsPowerProfilePage,
  parseAdsPowerProfileStatus,
  parseAdsPowerStartResult,
  readAdsPowerBoundedResponse,
} from "./adspower-response-parsers.js";
import type {
  AdsPowerApiClientOptions,
  AdsPowerBrowserSystem,
  AdsPowerCreatedProfile,
  AdsPowerCreateProfileInput,
  AdsPowerCreateProfileRequest,
  AdsPowerListProfilesOptions,
  AdsPowerListProfilesRequest,
  AdsPowerProfile,
  AdsPowerProfilePage,
  AdsPowerProfileStatus,
  AdsPowerProxyInput,
  AdsPowerRequestScheduler,
  AdsPowerStartOptions,
  AdsPowerStartResult,
  AdsPowerStartProfileRequest,
  AdsPowerUpdateProfileRequest,
} from "./adspower-types.js";

export * from "./adspower-types.js";
export * from "./adspower-endpoint.js";
export { AdsPowerApiError } from "./adspower-errors.js";
export type { AdsPowerApiOperation } from "./adspower-errors.js";
export {
  parseAdsPowerProxyUrl,
  toAdsPowerUserProxyConfig,
} from "./adspower-proxy-codec.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_REQUEST_INTERVAL_MS = 500;
const DEFAULT_LIST_INTERVAL_MS = 1_000;
const DEFAULT_BROWSER_SYSTEMS = Object.freeze(["windows"] as const);
const DESKTOP_SYSTEM_UA_VERSIONS: Readonly<Record<AdsPowerBrowserSystem, readonly string[]>> = Object.freeze({
  windows: Object.freeze(["Windows 10", "Windows 11"]),
  macos: Object.freeze(["Mac OS X 11", "Mac OS X 12", "Mac OS X 13"]),
  linux: Object.freeze(["Linux"]),
});

const API_PREFIX = "/api/v2/browser-profile";

/** One scheduler is shared by all production Local API consumers. */
export class AdsPowerRateScheduler implements AdsPowerRequestScheduler {
  #lastRequestStartedAt: number | undefined;
  #lastListStartedAt: number | undefined;
  #queue: Promise<void> = Promise.resolve();

  schedule<T>(
    operation: AdsPowerApiOperation,
    listIntervalMs: number,
    now: () => number,
    delay: (milliseconds: number) => Promise<void>,
    task: () => Promise<T>,
  ): Promise<T> {
    const run = this.#queue.then(
      () => this.#runScheduled(operation, listIntervalMs, now, delay, task),
      () => this.#runScheduled(operation, listIntervalMs, now, delay, task),
    );
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async #runScheduled<T>(
    operation: AdsPowerApiOperation,
    listIntervalMs: number,
    now: () => number,
    delay: (milliseconds: number) => Promise<void>,
    task: () => Promise<T>,
  ): Promise<T> {
    const current = now();
    if (!Number.isFinite(current)) throw new AdsPowerApiError(operation, "CLOCK_INVALID");
    let wait = 0;
    if (this.#lastRequestStartedAt !== undefined) {
      wait = Math.max(wait, DEFAULT_REQUEST_INTERVAL_MS -
        (current - this.#lastRequestStartedAt));
    }
    if (operation === "list" && this.#lastListStartedAt !== undefined) {
      wait = Math.max(wait, listIntervalMs - (current - this.#lastListStartedAt));
    }
    if (wait > 0) await delay(wait);
    const startedAt = now();
    if (!Number.isFinite(startedAt)) throw new AdsPowerApiError(operation, "CLOCK_INVALID");
    this.#lastRequestStartedAt = startedAt;
    if (operation === "list") this.#lastListStartedAt = startedAt;
    return task();
  }
}

const sharedAdsPowerRateScheduler = new AdsPowerRateScheduler();
let defaultAdsPowerApiClient: AdsPowerApiClient | undefined;

/** Return the process-level client used by production profile acquisition. */
export function getDefaultAdsPowerApiClient(): AdsPowerApiClient {
  defaultAdsPowerApiClient ??= new AdsPowerApiClient({
    scheduler: sharedAdsPowerRateScheduler,
  });
  return defaultAdsPowerApiClient;
}

/**
 * Small, dependency-injected wrapper around AdsPower's Local API V2.
 *
 * Every operation goes through one queue. This prevents two workers from
 * mutating the same Local API at once and gives profile-list calls their own
 * production spacing without adding a second concurrency mechanism.
 */
export class AdsPowerApiClient {
  readonly #trash = new AdsPowerTrashClient();

  async findTrashedProfile(profileId: string): Promise<{ profileId: string; groupId: string } | null> {
    return this.#enqueue("list", () => this.#trash.findTrashedProfile(profileId));
  }

  async restoreProfile(profileId: string, groupId: string): Promise<void> {
    return this.#enqueue("update", () => this.#trash.restoreProfile(profileId, groupId));
  }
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
  readonly #scheduler: AdsPowerRequestScheduler;
  readonly #marker: () => string;
  readonly #now: () => number;
  #queue: Promise<void> = Promise.resolve();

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
    this.#scheduler = options.scheduler ?? new AdsPowerRateScheduler();
    this.#marker = options.marker ?? (() => `cita-huellas/${randomUUID()}`);
    this.#now = options.now ?? Date.now;
  }

  async listProfiles(
    options: AdsPowerListProfilesOptions = {},
  ): Promise<AdsPowerProfilePage> {
    const request = makeListRequest(options);
    return this.#enqueue("list", async () => {
      const data = await this.#request("list", "POST", `${API_PREFIX}/list`, request);
      return parseAdsPowerProfilePage(data, request.limit);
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
      const fingerprintConfig = input.fingerprintConfig ??
        fingerprintConfigForBrowserSystems(input.browserSystems);
      assertFingerprintConfig(fingerprintConfig);
      const request: AdsPowerCreateProfileRequest = {
        group_id: "0",
        remark: marker,
        user_proxy_config: toAdsPowerUserProxyConfig(input.proxy),
        fingerprint_config: fingerprintConfig,
      };
      const data = await this.#request("create", "POST", `${API_PREFIX}/create`, request);
      try {
        return parseAdsPowerCreatedProfile(data);
      } catch (error) {
        throw classifyMutationError("create", error);
      }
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
      try {
        assertAdsPowerOptionalObjectData(data, "update");
      } catch (error) {
        throw classifyMutationError("update", error);
      }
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
      try {
        return parseAdsPowerStartResult(profileId, data);
      } catch (error) {
        throw classifyMutationError("start", error);
      }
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
      return parseAdsPowerProfileStatus(profileId, data);
    });
  }

  async stopProfile(profileId: string): Promise<void> {
    assertProfileId(profileId, "stop");
    return this.#enqueue("stop", async () => {
      const data = await this.#request("stop", "POST", `${API_PREFIX}/stop`, {
        profile_id: profileId,
      });
      try {
        assertAdsPowerOptionalObjectData(data, "stop");
      } catch (error) {
        throw classifyMutationError("stop", error);
      }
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
      try {
        assertAdsPowerOptionalObjectData(data, "delete");
      } catch (error) {
        throw classifyMutationError("delete", error);
      }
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
        const response = await this.#scheduler.schedule(
          operation,
          this.#listIntervalMs,
          this.#now,
          this.#delay,
          () => this.#fetchJson(operation, method, path, body, endpoint),
        );
        return response.data;
      } catch (error: unknown) {
        if (isAdsPowerRateLimitSignal(error)) {
          // Reads may be retried safely. A mutation must be reconciled from
          // AdsPower state instead of being sent again and creating a
          // duplicate profile after an uncertain response.
          if (!isMutationOperation(operation) && attempt < this.#maxRateLimitRetries) {
            await this.#delay(this.#retryDelayMs * (attempt + 1));
            continue;
          }
          throw new AdsPowerApiError(operation, "RATE_LIMITED", {
            retryable: true,
            ambiguous: isMutationOperation(operation),
          });
        }
        throw classifyMutationError(operation, error);
      }
    }
  }

  async #fetchJson(
    operation: AdsPowerApiOperation,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    endpoint: string,
  ): Promise<import("./adspower-response-parsers.js").AdsPowerApiEnvelope> {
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
        throw { kind: "rate-limit" } satisfies import("./adspower-response-parsers.js").AdsPowerRateLimitSignal;
      }
      if (!response.ok) {
        throw new AdsPowerApiError(operation, "HTTP_ERROR", { httpStatus: response.status });
      }

      const text = await Promise.race([
        readAdsPowerBoundedResponse(response, this.#maxResponseBytes, operation),
        timeoutPromise,
      ]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new AdsPowerApiError(operation, "RESPONSE_INVALID");
      }
      const envelope = parseAdsPowerEnvelope(parsed, operation);
      if (envelope.code !== 0) {
        if (envelope.code === -1 && isAdsPowerTooManyRequests(envelope.message)) {
          throw { kind: "rate-limit" } satisfies import("./adspower-response-parsers.js").AdsPowerRateLimitSignal;
        }
        throw new AdsPowerApiError(operation, "REMOTE_ERROR", { code: envelope.code });
      }
      return envelope;
    } catch (error: unknown) {
      if (error instanceof AdsPowerApiError || isAdsPowerRateLimitSignal(error)) {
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

function fingerprintConfigForBrowserSystems(
  systems: readonly AdsPowerBrowserSystem[] | undefined,
): Readonly<Record<string, unknown>> {
  const selected = systems ?? DEFAULT_BROWSER_SYSTEMS;
  assertBrowserSystems(selected);
  const uaSystemVersions = selected.flatMap((system) =>
    DESKTOP_SYSTEM_UA_VERSIONS[system]);
  return Object.freeze({
    automatic_timezone: "1",
    random_ua: Object.freeze({
      ua_browser: Object.freeze(["chrome"]),
      ua_system_version: Object.freeze(uaSystemVersions),
    }),
    browser_kernel_config: Object.freeze({
      type: "chrome",
      version: "ua_auto",
    }),
  });
}

function assertBrowserSystems(value: readonly AdsPowerBrowserSystem[]): void {
  if (!Array.isArray(value) || value.length === 0 || value.some((system) =>
    typeof system !== "string" || !Object.hasOwn(DESKTOP_SYSTEM_UA_VERSIONS, system)
  ) || new Set(value).size !== value.length) {
    throw new AdsPowerApiError("create", "BROWSER_SYSTEMS_INVALID");
  }
}

function assertFingerprintConfig(value: Readonly<Record<string, unknown>>): void {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new AdsPowerApiError("create", "FINGERPRINT_CONFIG_INVALID");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function isMutationOperation(operation: AdsPowerApiOperation): boolean {
  return operation === "create" || operation === "update" || operation === "start" ||
    operation === "stop" || operation === "delete";
}

/**
 * Convert failures that can occur after a mutation was sent into an
 * explicit, retryable-but-ambiguous result. Callers must reconcile by marker,
 * catalog fingerprint, or status instead of sending the mutation again.
 */
function classifyMutationError(
  operation: AdsPowerApiOperation,
  error: unknown,
): unknown {
  if (!isMutationOperation(operation)) return error;
  if (!(error instanceof AdsPowerApiError)) {
    return new AdsPowerApiError(operation, "UNAVAILABLE", {
      retryable: true,
      ambiguous: true,
    });
  }
  if (error.ambiguous) return error;
  const uncertainHttp = error.kind === "HTTP_ERROR" && error.httpStatus !== undefined &&
    (error.httpStatus === 408 || error.httpStatus === 425 || error.httpStatus >= 500);
  const uncertainBody = error.kind === "RESPONSE_INVALID" ||
    error.kind === "RESPONSE_TOO_LARGE" || error.kind === "TIMEOUT" ||
    error.kind === "UNAVAILABLE" || error.kind === "CDP_URL_INVALID" ||
    error.kind === "STATUS_INVALID";
  if (!uncertainHttp && !uncertainBody && !error.retryable) return error;
  return new AdsPowerApiError(operation, error.kind, {
    ...(error.code === undefined ? {} : { code: error.code }),
    ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
    retryable: true,
    ambiguous: true,
  });
}
