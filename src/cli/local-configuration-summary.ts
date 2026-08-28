import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadUnifiedSettings, maskUnifiedSettingsSummary } from "../config/unified-settings.js";

export interface SafeConfigurationSummary {
  readonly settings: Readonly<Record<string, unknown>>;
  readonly proxyConfigured: boolean;
}

export async function loadLocalConfigurationSummary(workspaceRoot: string): Promise<SafeConfigurationSummary> {
  const settings = maskUnifiedSettingsSummary(await loadUnifiedSettings(workspaceRoot));
  return Object.freeze({ settings, proxyConfigured: await hasProxyEntries(resolve(workspaceRoot, "proxies.local.txt")) });
}

async function hasProxyEntries(path: string): Promise<boolean> {
  try {
    return (await readFile(path, "utf8")).split(/\r?\n/).some((line) => {
      const trimmed = line.trim();
      return trimmed !== "" && !trimmed.startsWith("#");
    });
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
