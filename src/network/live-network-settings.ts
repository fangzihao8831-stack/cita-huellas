import {
  formatLiveNetworkMode,
  parseLiveNetworkMode,
  type LiveNetworkMode,
} from "./live-network-route.js";
import type { AdsPowerBrowserSystem } from "../browser/adspower/adspower-types.js";

export interface LiveNetworkSettings {
  readonly networkMode: LiveNetworkMode;
  readonly proxyFile: string | null;
  readonly threads: number;
  readonly routeCooldownSeconds: number;
  readonly cycleDelaySeconds: number;
  /** Protection IDs supplied by the v2 unified-settings adapter. */
  readonly protectedIds?: readonly string[];
  /** Desktop systems supplied by the v2 unified-settings adapter. */
  readonly browserSystems?: readonly AdsPowerBrowserSystem[];
  readonly headless?: boolean;
  /** Transitional fields consumed by the pre-AdsPower browser API. */
  readonly persistentProfiles: boolean;
  readonly maxPersistentProfiles: number;
  readonly onExitIpChange: "switch-profile" | "stop";
}

export const DEFAULT_LIVE_NETWORK_SETTINGS: LiveNetworkSettings = Object.freeze({
  networkMode: "DIRECT_ONLY",
  proxyFile: "proxies.local.txt",
  threads: 1,
  routeCooldownSeconds: 300,
  cycleDelaySeconds: 300,
  persistentProfiles: true,
  maxPersistentProfiles: 15,
  onExitIpChange: "switch-profile",
});

const ALLOWED_KEYS = new Set([
  "_说明",
  "networkMode",
  "proxyFile",
  "threads",
  "routeCooldownSeconds",
  "cycleDelaySeconds",
]);

export function parseLiveNetworkSettings(value: unknown): LiveNetworkSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("INVALID_NETWORK_CONFIG");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !ALLOWED_KEYS.has(key))) {
    throw new Error("INVALID_NETWORK_CONFIG");
  }
  if (record._说明 !== undefined && typeof record._说明 !== "string") {
    throw new Error("INVALID_NETWORK_CONFIG");
  }
  const networkMode = record.networkMode === undefined
    ? DEFAULT_LIVE_NETWORK_SETTINGS.networkMode
    : typeof record.networkMode === "string"
      ? parseLiveNetworkMode(record.networkMode)
      : invalidConfig();
  const proxyFile = record.proxyFile === undefined
    ? DEFAULT_LIVE_NETWORK_SETTINGS.proxyFile
    : parseProxyFile(record.proxyFile);
  const threads = parseIntegerSetting(
    record.threads,
    DEFAULT_LIVE_NETWORK_SETTINGS.threads,
    1,
    10,
  );
  const routeCooldownSeconds = parseIntegerSetting(
    record.routeCooldownSeconds,
    DEFAULT_LIVE_NETWORK_SETTINGS.routeCooldownSeconds,
    60,
    86_400,
  );
  const cycleDelaySeconds = parseIntegerSetting(
    record.cycleDelaySeconds,
    DEFAULT_LIVE_NETWORK_SETTINGS.cycleDelaySeconds,
    1,
    86_400,
  );
  // The parser is retained for callers that still read an old live-network
  // file, but the removed proxy/profile switches are deliberately not
  // accepted or emitted. The transitional fields remain type-only for the
  // pre-AdsPower browser API until that API is replaced.
  return Object.freeze({
    networkMode,
    proxyFile,
    threads,
    routeCooldownSeconds,
    cycleDelaySeconds,
  }) as LiveNetworkSettings;
}

export function serializeLiveNetworkSettings(
  settings: LiveNetworkSettings,
): Readonly<Record<string, unknown>> {
  return {
    _说明: "threads 控制同时运行的浏览器数量；routeCooldownSeconds 是单个 Route 冷却时间；cycleDelaySeconds 是切换到下一个 Route 前的等待时间；代理每行一个写在 proxies.local.txt。",
    networkMode: formatLiveNetworkMode(settings.networkMode),
    proxyFile: settings.proxyFile,
    threads: settings.threads,
    routeCooldownSeconds: settings.routeCooldownSeconds,
    cycleDelaySeconds: settings.cycleDelaySeconds,
  };
}

function parseIntegerSetting(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const selected = value === undefined ? fallback : value;
  if (
    typeof selected !== "number" ||
    !Number.isSafeInteger(selected) ||
    selected < minimum ||
    selected > maximum
  ) invalidConfig();
  return selected;
}

function parseProxyFile(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    /[\r\n\0]/.test(value)
  ) throw new Error("INVALID_NETWORK_CONFIG");
  return value.trim();
}

function invalidConfig(): never {
  throw new Error("INVALID_NETWORK_CONFIG");
}
