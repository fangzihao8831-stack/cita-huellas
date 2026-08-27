import {
  formatLiveNetworkMode,
  formatLiveProxyType,
  parseLiveNetworkMode,
  parseLiveProxyType,
  type LiveNetworkMode,
  type LiveProxyType,
} from "./live-network-route.js";

export interface LiveNetworkSettings {
  readonly networkMode: LiveNetworkMode;
  readonly proxyType: LiveProxyType;
  readonly proxyFile: string | null;
  readonly threads: number;
  readonly routeCooldownSeconds: number;
  readonly cycleDelaySeconds: number;
  readonly persistentProfiles: boolean;
  readonly maxPersistentProfiles: number;
  readonly onExitIpChange: "switch-profile" | "stop";
}

export const DEFAULT_LIVE_NETWORK_SETTINGS: LiveNetworkSettings = Object.freeze({
  networkMode: "DIRECT_ONLY",
  proxyType: "HTTP",
  proxyFile: "proxies.local.txt",
  threads: 1,
  routeCooldownSeconds: 300,
  cycleDelaySeconds: 300,
  persistentProfiles: true,
  maxPersistentProfiles: 25,
  onExitIpChange: "switch-profile",
});

const ALLOWED_KEYS = new Set([
  "_说明",
  "networkMode",
  "proxyType",
  "proxyFile",
  "threads",
  "routeCooldownSeconds",
  "cycleDelaySeconds",
  "persistentProfiles",
  "maxPersistentProfiles",
  "onExitIpChange",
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
  const proxyType = record.proxyType === undefined
    ? DEFAULT_LIVE_NETWORK_SETTINGS.proxyType
    : typeof record.proxyType === "string"
      ? parseProxyType(record.proxyType)
      : invalidConfig();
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
  const persistentProfiles = parseBooleanSetting(
    record.persistentProfiles,
    DEFAULT_LIVE_NETWORK_SETTINGS.persistentProfiles,
  );
  const maxPersistentProfiles = parseIntegerSetting(
    record.maxPersistentProfiles,
    DEFAULT_LIVE_NETWORK_SETTINGS.maxPersistentProfiles,
    1,
    1_000,
  );
  const onExitIpChange = parseOnExitIpChange(
    record.onExitIpChange,
    DEFAULT_LIVE_NETWORK_SETTINGS.onExitIpChange,
  );
  return Object.freeze({
    networkMode,
    proxyType,
    proxyFile,
    threads,
    routeCooldownSeconds,
    cycleDelaySeconds,
    persistentProfiles,
    maxPersistentProfiles,
    onExitIpChange,
  });
}

export function serializeLiveNetworkSettings(
  settings: LiveNetworkSettings,
): Readonly<Record<string, unknown>> {
  return {
    _说明: "threads 控制同时运行的浏览器数量；routeCooldownSeconds 是单个 Route 冷却时间；cycleDelaySeconds 是切换到下一个 Route 前的等待时间；代理每行一个写在 proxies.local.txt。",
    networkMode: formatLiveNetworkMode(settings.networkMode),
    proxyType: formatLiveProxyType(settings.proxyType),
    proxyFile: settings.proxyFile,
    threads: settings.threads,
    routeCooldownSeconds: settings.routeCooldownSeconds,
    cycleDelaySeconds: settings.cycleDelaySeconds,
    persistentProfiles: settings.persistentProfiles,
    maxPersistentProfiles: settings.maxPersistentProfiles,
    onExitIpChange: settings.onExitIpChange,
  };
}

function parseProxyType(value: string): LiveProxyType {
  try {
    return parseLiveProxyType(value);
  } catch {
    throw new Error("INVALID_NETWORK_CONFIG");
  }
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

function parseBooleanSetting(value: unknown, fallback: boolean): boolean {
  const selected = value === undefined ? fallback : value;
  if (typeof selected !== "boolean") invalidConfig();
  return selected;
}

function parseOnExitIpChange(
  value: unknown,
  fallback: LiveNetworkSettings["onExitIpChange"],
): LiveNetworkSettings["onExitIpChange"] {
  const selected = value === undefined ? fallback : value;
  if (selected !== "switch-profile" && selected !== "stop") invalidConfig();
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
