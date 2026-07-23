import {
  formatLiveNetworkMode,
  parseLiveNetworkMode,
  type LiveNetworkMode,
} from "./live-network-route.js";

export interface LiveNetworkSettings {
  readonly networkMode: LiveNetworkMode;
  readonly proxyFile: string | null;
}

export const DEFAULT_LIVE_NETWORK_SETTINGS: LiveNetworkSettings = Object.freeze({
  networkMode: "DIRECT_ONLY",
  proxyFile: "proxies.local.txt",
});

const ALLOWED_KEYS = new Set([
  "_说明",
  "networkMode",
  "proxyFile",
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
  return Object.freeze({
    networkMode,
    proxyFile,
  });
}

export function serializeLiveNetworkSettings(
  settings: LiveNetworkSettings,
): Readonly<Record<string, unknown>> {
  return {
    _说明: "这里只改联网方式。省份自动读取 applicant.local.json；代理放在 proxies.local.txt，一行一个。",
    networkMode: formatLiveNetworkMode(settings.networkMode),
    proxyFile: settings.proxyFile,
  };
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
