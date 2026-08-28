import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

const DEBUG_MODE_CONFIG_FILE = "debug.local.json";

export interface DebugModeSettings {
  readonly enabled: boolean;
}

export interface DebugModeState extends DebugModeSettings {
  readonly configured: boolean;
}

export function debugModeStateFromUnifiedSettings(enabled: boolean): DebugModeState {
  return Object.freeze({ configured: true, enabled });
}

export async function readDebugModeSettings(
  workspaceRoot: string,
): Promise<DebugModeSettings> {
  const state = await readDebugModeState(workspaceRoot);
  return Object.freeze({ enabled: state.enabled });
}

export async function readDebugModeState(
  workspaceRoot: string,
): Promise<DebugModeState> {
  const configPath = debugModeConfigPath(workspaceRoot);
  let source: string;
  try {
    source = await readFile(configPath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return Object.freeze({ configured: false, enabled: false });
    }
    throw error;
  }

  try {
    const settings = parseDebugModeSettings(JSON.parse(source));
    return Object.freeze({ configured: true, enabled: settings.enabled });
  } catch {
    throw new Error("INVALID_DEBUG_MODE_CONFIG");
  }
}

export async function setDebugModeEnabled(
  workspaceRoot: string,
  enabled: boolean,
): Promise<DebugModeSettings> {
  const configPath = debugModeConfigPath(workspaceRoot);
  await readDebugModeState(workspaceRoot);
  const settings: DebugModeSettings = Object.freeze({ enabled });
  await writeSettingsAtomically(configPath, settings);
  return settings;
}

function parseDebugModeSettings(value: unknown): DebugModeSettings {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof (value as Record<string, unknown>).enabled !== "boolean"
  ) {
    throw new Error("INVALID_DEBUG_MODE_CONFIG");
  }
  return Object.freeze({
    enabled: (value as { enabled: boolean }).enabled,
  });
}

function debugModeConfigPath(workspaceRoot: string): string {
  const root = resolve(workspaceRoot);
  const path = resolve(root, DEBUG_MODE_CONFIG_FILE);
  const fromRoot = relative(root, path);
  if (
    isAbsolute(fromRoot) ||
    fromRoot === ".." ||
    fromRoot.startsWith(`..\\`) ||
    fromRoot.startsWith("../")
  ) {
    throw new Error("debug mode config must stay inside the workspace");
  }
  return path;
}

async function writeSettingsAtomically(
  path: string,
  settings: DebugModeSettings,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(
    temporaryPath,
    `${JSON.stringify(settings, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  try {
    await rename(temporaryPath, path);
  } catch (error) {
    if (
      !isNodeError(error) ||
      !["EEXIST", "EPERM"].includes(error.code ?? "")
    ) {
      throw error;
    }
    await rm(path, { force: true });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error;
}
