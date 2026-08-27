import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface SafeConfigurationSummary {
  readonly networkMode: string | null;
  readonly proxyConfigured: boolean;
  readonly persistentProfiles: boolean | null;
  readonly maxPersistentProfiles: number | null;
  readonly onExitIpChange: "switch-profile" | "stop" | null;
  readonly verificationStorageEnabled: boolean;
}

export async function loadLocalConfigurationSummary(
  workspaceRoot: string,
): Promise<SafeConfigurationSummary> {
  const [network, verification] = await Promise.all([
    readJsonObject(resolve(workspaceRoot, "network.local.json")),
    readJsonObject(resolve(workspaceRoot, "verification.local.json")),
  ]);
  return Object.freeze({
    networkMode: safeMode(network.networkMode),
    proxyConfigured:
      typeof network.proxyFile === "string" && network.proxyFile.trim().length > 0,
    persistentProfiles: safeBoolean(network.persistentProfiles),
    maxPersistentProfiles: safeMaxPersistentProfiles(network.maxPersistentProfiles),
    onExitIpChange: safeOnExitIpChange(network.onExitIpChange),
    verificationStorageEnabled: verification.enabled === true,
  });
}

async function readJsonObject(
  path: string,
): Promise<Readonly<Record<string, unknown>>> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function safeMode(value: unknown): string | null {
  if (typeof value !== "string") return null;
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
      return null;
  }
}

function safeBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function safeMaxPersistentProfiles(value: unknown): number | null {
  return typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= 1_000
    ? value
    : null;
}

function safeOnExitIpChange(value: unknown): "switch-profile" | "stop" | null {
  return value === "switch-profile" || value === "stop" ? value : null;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
