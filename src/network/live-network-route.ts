import { createHash } from "node:crypto";

const PROXY_ENVIRONMENT_KEYS = [
  "ALL_PROXY",
  "all_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "CITA_PROXY_URL",
  "CITA_REQUIRE_PROXY",
] as const;

const LIVE_ROUTE_RETRY_OUTCOMES = new Set([
  "NAVIGATION_FAILED",
  "DEADLINE_EXCEEDED",
  "DWELL_EXCEEDED",
  "NO_PROGRESS",
  "ROUTE_RETRY_REQUIRED",
  "RETRY_SCHEDULED",
  "RATE_LIMITED",
  "BLOCKED",
  "SITE_ERROR",
  "ADAPTER_RETRY_SCHEDULED",
  "ADAPTER_BLOCKED",
]);

// This is a defensive parser budget, not an operator tuning knob. It is kept
// deliberately well above ordinary pools so every configured route remains
// available while accidentally enormous inputs still fail closed.
const INTERNAL_PROXY_ENTRY_BUDGET = 10_000;

export interface LiveNetworkRoute {
  readonly id: string;
  readonly kind: "DIRECT" | "PROXY";
  readonly fingerprint: () => string;
  readonly environment: (base: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

export interface LiveNetworkRouteOptions {
  readonly includeDirect?: boolean;
  readonly proxyType?: LiveProxyType;
}

export type LiveNetworkMode =
  | "DIRECT_ONLY"
  | "DIRECT_THEN_PROXY"
  | "PROXY_ONLY"
  | "SMART_AUTO"
  | "SMART_PROXY";

export type LiveProxyType = "HTTP" | "SOCKS5";

export function parseLiveProxyType(value: string): LiveProxyType {
  switch (value.trim().toLowerCase()) {
    case "http":
      return "HTTP";
    case "socks5":
      return "SOCKS5";
    default:
      throw new Error("INVALID_PROXY_TYPE");
  }
}

export function formatLiveProxyType(value: LiveProxyType): string {
  return value === "SOCKS5" ? "socks5" : "http";
}

export function isSmartLiveNetworkMode(mode: LiveNetworkMode): boolean {
  return mode === "SMART_AUTO" || mode === "SMART_PROXY";
}

export function liveNetworkModeIncludesDirect(mode: LiveNetworkMode): boolean {
  return mode === "DIRECT_ONLY" ||
    mode === "DIRECT_THEN_PROXY" ||
    mode === "SMART_AUTO";
}

export function liveNetworkModeUsesProxy(mode: LiveNetworkMode): boolean {
  return mode !== "DIRECT_ONLY";
}

export function formatLiveNetworkMode(mode: LiveNetworkMode): string {
  switch (mode) {
    case "DIRECT_ONLY":
      return "direct-only";
    case "DIRECT_THEN_PROXY":
      return "direct-then-proxy";
    case "PROXY_ONLY":
      return "proxy-only";
    case "SMART_AUTO":
      return "smart-auto";
    case "SMART_PROXY":
      return "smart-proxy";
  }
}

export function isLiveAppointmentEntryResponse(
  body: string,
  httpStatus: number,
): boolean {
  if (!Number.isSafeInteger(httpStatus) || httpStatus < 200 || httpStatus >= 400) {
    return false;
  }
  const normalized = body
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .toUpperCase();
  if (
    /REQUEST REJECTED|ACCESS DENIED|TOO MANY REQUESTS|SERVICE UNAVAILABLE/.test(
      normalized,
    )
  ) return false;
  const provincePrompt =
    /PROVINCIAS? DISPONIBLES|SELECCIONE (?:UNA )?PROVINCIA/.test(normalized);
  return provincePrompt && /<SELECT\b/.test(normalized) && /<OPTION\b/.test(normalized);
}

export function parseLiveNetworkMode(value: string): LiveNetworkMode {
  switch (value.trim().toLowerCase()) {
    case "direct-only":
      return "DIRECT_ONLY";
    case "direct-then-proxy":
      return "DIRECT_THEN_PROXY";
    case "proxy-only":
      return "PROXY_ONLY";
    case "smart-auto":
      return "SMART_AUTO";
    case "smart-proxy":
      return "SMART_PROXY";
    default:
      throw new Error("INVALID_NETWORK_MODE");
  }
}

export function createLiveNetworkRoutes(
  proxyEntries: readonly string[],
  options: LiveNetworkRouteOptions = {},
): readonly LiveNetworkRoute[] {
  const includeDirect = options.includeDirect ?? true;
  const proxyType = options.proxyType ?? "HTTP";
  if (proxyEntries.length > INTERNAL_PROXY_ENTRY_BUDGET) {
    throw new Error("PROXY_POOL_SAFETY_BUDGET_EXCEEDED");
  }

  const normalized = proxyEntries.map((entry) => normalizeProxyEntry(entry, proxyType));
  if (new Set(normalized).size !== normalized.length) {
    throw new Error("DUPLICATE_PROXY_CONFIGURATION");
  }
  const routes: LiveNetworkRoute[] = [];
  if (includeDirect) routes.push(directRoute());
  for (let index = 0; index < normalized.length; index += 1) {
    routes.push(proxyRoute(index + 1, normalized[index]!));
  }
  if (routes.length === 0) throw new Error("LIVE_NETWORK_ROUTE_REQUIRED");
  return Object.freeze(routes);
}

export function isLiveRouteRetryOutcome(outcome: string): boolean {
  return LIVE_ROUTE_RETRY_OUTCOMES.has(outcome);
}

function directRoute(): LiveNetworkRoute {
  return Object.freeze({
    id: "DIRECT",
    kind: "DIRECT" as const,
    fingerprint: () => "DIRECT",
    environment: (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
      const environment = { ...base };
      for (const key of PROXY_ENVIRONMENT_KEYS) delete environment[key];
      environment.CITA_FORCE_DIRECT = "1";
      return environment;
    },
  });
}

function proxyRoute(index: number, proxyUrl: string): LiveNetworkRoute {
  const fingerprint = createHash("sha256").update(proxyUrl).digest("hex");
  return Object.freeze({
    id: `PROXY_${index}`,
    kind: "PROXY" as const,
    fingerprint: () => fingerprint,
    environment: (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
      const environment = { ...base };
      delete environment.CITA_FORCE_DIRECT;
      return {
        ...environment,
        CITA_PROXY_URL: proxyUrl,
        CITA_REQUIRE_PROXY: "1",
        ALL_PROXY: proxyUrl,
        all_proxy: proxyUrl,
        HTTP_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: "",
        no_proxy: "",
      };
    },
  });
}

function normalizeProxyEntry(entry: string, proxyType: LiveProxyType): string {
  const trimmed = entry.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error("INVALID_PROXY_CONFIGURATION");
  }
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `${formatLiveProxyType(proxyType)}://${trimmed}`;
  try {
    const proxy = new URL(candidate);
    const validProtocol = proxyType === "SOCKS5"
      ? proxy.protocol === "socks5:"
      : ["http:", "https:"].includes(proxy.protocol);
    if (
      !validProtocol ||
      !proxy.hostname ||
      (proxyType === "SOCKS5" && !isUsableProxyPort(proxy.port)) ||
      (proxy.pathname !== "" && proxy.pathname !== "/") ||
      proxy.search ||
      proxy.hash
    ) throw new Error("invalid proxy URL");
    decodeURIComponent(proxy.username);
    decodeURIComponent(proxy.password);
    return proxy.toString();
  } catch {
    throw new Error("INVALID_PROXY_CONFIGURATION");
  }
}

function isUsableProxyPort(value: string): boolean {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65_535;
}
