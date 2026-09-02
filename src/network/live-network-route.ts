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
  /** The unmodified proxy endpoint consumed by the AdsPower profile manager. */
  readonly proxy?: LiveProxyDescriptor;
  /** Explicit alias for consumers that need to distinguish this from prepared transport data. */
  readonly originalProxy?: LiveProxyDescriptor;
}

export interface LiveNetworkRouteOptions {
  readonly includeDirect?: boolean;
}

export type LiveNetworkMode =
  | "DIRECT_ONLY"
  | "DIRECT_THEN_PROXY"
  | "PROXY_ONLY"
  | "SMART_AUTO"
  | "SMART_PROXY";

export type LiveProxyType = "HTTP" | "SOCKS5";

export type LiveProxyProtocol = "http" | "https" | "socks5";

export interface LiveProxyDescriptor {
  readonly protocol: LiveProxyProtocol;
  readonly host: string;
  readonly port: number;
  readonly username: string | null;
  readonly password: string | null;
}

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
  if (proxyEntries.length > INTERNAL_PROXY_ENTRY_BUDGET) {
    throw new Error("PROXY_POOL_SAFETY_BUDGET_EXCEEDED");
  }

  const normalized = proxyEntries.map((entry) => normalizeProxyEntry(entry));
  if (new Set(normalized.map(({ url }) => url)).size !== normalized.length) {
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

function proxyRoute(index: number, normalized: NormalizedProxyEntry): LiveNetworkRoute {
  const fingerprint = createHash("sha256").update(normalized.url).digest("hex");
  const descriptor = Object.freeze(normalized.descriptor);
  const route: LiveNetworkRoute = {
    id: `PROXY_${index}`,
    kind: "PROXY" as const,
    fingerprint: () => fingerprint,
    environment: (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
      const environment = { ...base };
      delete environment.CITA_FORCE_DIRECT;
      return {
        ...environment,
        CITA_PROXY_URL: normalized.url,
        CITA_REQUIRE_PROXY: "1",
        ALL_PROXY: normalized.url,
        all_proxy: normalized.url,
        HTTP_PROXY: normalized.url,
        http_proxy: normalized.url,
        HTTPS_PROXY: normalized.url,
        https_proxy: normalized.url,
        NO_PROXY: "",
        no_proxy: "",
      };
    },
  };
  // Keep credentials out of incidental route snapshots and logs while exposing
  // the immutable original descriptor to the AdsPower integration.
  Object.defineProperties(route, {
    proxy: { value: descriptor, enumerable: false },
    originalProxy: { value: descriptor, enumerable: false },
  });
  return Object.freeze(route);
}

interface NormalizedProxyEntry {
  readonly url: string;
  readonly descriptor: LiveProxyDescriptor;
}

function normalizeProxyEntry(entry: string): NormalizedProxyEntry {
  const trimmed = entry.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error("INVALID_PROXY_CONFIGURATION");
  }
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) {
    throw new Error("INVALID_PROXY_CONFIGURATION");
  }
  try {
    const proxy = new URL(trimmed);
    const protocol = proxy.protocol.slice(0, -1) as LiveProxyProtocol;
    const validProtocol = ["http", "https", "socks5"].includes(protocol);
    const port = proxy.port === ""
      ? protocol === "http" ? 80 : protocol === "https" ? 443 : 0
      : Number(proxy.port);
    if (
      !validProtocol ||
      !proxy.hostname ||
      !isUsableProxyPort(String(port)) ||
      (proxy.pathname !== "" && proxy.pathname !== "/") ||
      proxy.search ||
      proxy.hash
    ) throw new Error("invalid proxy URL");
    const username = decodeURIComponent(proxy.username);
    const password = decodeURIComponent(proxy.password);
    if ((username === "") !== (password === "") ||
      /[\0\r\n]/.test(username) || /[\0\r\n]/.test(password)) {
      throw new Error("invalid proxy credentials");
    }
    const host = proxy.hostname.startsWith("[") && proxy.hostname.endsWith("]")
      ? proxy.hostname.slice(1, -1)
      : proxy.hostname;
    return {
      url: proxy.toString(),
      descriptor: {
        protocol,
        host,
        port,
        username: username === "" ? null : username,
        password: password === "" ? null : password,
      },
    };
  } catch {
    throw new Error("INVALID_PROXY_CONFIGURATION");
  }
}

function isUsableProxyPort(value: string): boolean {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65_535;
}
