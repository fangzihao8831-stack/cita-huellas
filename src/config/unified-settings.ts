import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  SETTINGS_FILE_NAME,
  UNIFIED_SETTINGS_ANNOTATIONS as A,
  UNIFIED_SETTINGS_CONSTRAINTS as C,
  UNIFIED_SETTINGS_DEFAULTS as D,
} from "./unified-settings-definitions.js";

export type UnifiedNetworkMode = typeof C.networkModes[number];
export type UnifiedBrowserSystem = typeof C.browserSystems[number];

export interface UnifiedSettingsSnapshot {
  readonly schemaVersion: 2;
  readonly runtime: Readonly<{ concurrentBrowsers: number; caseLimit: number | null; attemptIntervalSeconds: number; noSlotsRetrySeconds?: number }>;
  readonly network: Readonly<{ mode: UnifiedNetworkMode; routeCooldownSeconds: number }>;
  readonly profiles: Readonly<{
    headless?: boolean;
    maxProfiles: number;
    protectedIds: readonly string[];
    /** Systems used only when a new AdsPower profile is created. */
    browserSystems?: readonly UnifiedBrowserSystem[];
  }>;
  readonly autoVerification: Readonly<{ username: string; apiKey: string }>;
  readonly discordWebhook: string;
  readonly debug: boolean;
}

export interface UnifiedSettingsWriteOptions {
  readonly testFaultInjection?: (stage: "direct-replace" | "install-replacement") => void;
}

export async function loadUnifiedSettings(workspaceRoot: string): Promise<UnifiedSettingsSnapshot> {
  const path = resolve(workspaceRoot, SETTINGS_FILE_NAME);
  try {
    const document: unknown = JSON.parse(await readFile(path, "utf8"));
    const snapshot = parseDocument(document);
    await cleanupCompletedWriteArtifacts(path);
    if (JSON.stringify(document) !== JSON.stringify(toDocument(snapshot))) {
      await writeUnifiedSettings(workspaceRoot, snapshot);
    }
    return snapshot;
  } catch (error) {
    if (!isMissing(error)) throw normalizeReadError(error);
  }
  if (await recoverInterruptedWrite(path)) {
    const document: unknown = JSON.parse(await readFile(path, "utf8"));
    const snapshot = parseDocument(document);
    if (JSON.stringify(document) !== JSON.stringify(toDocument(snapshot))) {
      await writeUnifiedSettings(workspaceRoot, snapshot);
    }
    return snapshot;
  }
  const migrated = await migrateLegacySettings(workspaceRoot);
  await writeUnifiedSettings(workspaceRoot, migrated);
  return migrated;
}

async function recoverInterruptedWrite(path: string): Promise<boolean> {
  const fileName = basename(path);
  let entries: string[];
  try {
    entries = await readdir(dirname(path));
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  const suspicious = entries.filter((entry) =>
    entry.startsWith(`${fileName}.`) && (entry.endsWith(".bak") || entry.endsWith(".tmp"))
  );
  if (suspicious.length === 0) return false;
  const artifactPattern = writerArtifactPattern(fileName);
  const classified = suspicious.map((name) => ({ name, match: artifactPattern.exec(name) }));
  const backups = classified.filter(({ match }) => match?.[1]?.toLowerCase() === "bak");
  const temporaries = classified.filter(({ match }) => match?.[1]?.toLowerCase() === "tmp");
  if (
    classified.some(({ match }) => match === null) ||
    backups.length !== 1 ||
    temporaries.length > 1
  ) {
    throw new Error("AMBIGUOUS_UNIFIED_SETTINGS_RECOVERY");
  }
  const backupPath = resolve(dirname(path), backups[0]!.name);
  try {
    parseDocument(JSON.parse(await readFile(backupPath, "utf8")));
  } catch {
    throw new Error("INVALID_UNIFIED_SETTINGS_RECOVERY_BACKUP");
  }
  await rename(backupPath, path);
  if (temporaries[0] !== undefined) {
    await rm(resolve(dirname(path), temporaries[0].name), { force: true });
  }
  return true;
}

async function cleanupCompletedWriteArtifacts(path: string): Promise<void> {
  const fileName = basename(path);
  const pattern = writerArtifactPattern(fileName);
  const entries = await readdir(dirname(path));
  const artifacts = entries.filter((entry) => pattern.test(entry));
  await Promise.all(artifacts.map((entry) => rm(resolve(dirname(path), entry), { force: true })));
}

function writerArtifactPattern(fileName: string): RegExp {
  return new RegExp(
    `^${escapeRegExp(fileName)}\\.\\d+\\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(bak|tmp)$`,
    "i",
  );
}

export async function writeUnifiedSettings(
  workspaceRoot: string,
  input: UnifiedSettingsSnapshot,
  options: UnifiedSettingsWriteOptions = {},
): Promise<void> {
  if (options.testFaultInjection !== undefined && process.env.NODE_ENV !== "test") {
    throw new Error("UNIFIED_SETTINGS_TEST_FAULT_FORBIDDEN");
  }
  const snapshot = validateSnapshot(input);
  const path = resolve(workspaceRoot, SETTINGS_FILE_NAME);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(toDocument(snapshot), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  let backup: string | undefined;
  try {
    options.testFaultInjection?.("direct-replace");
    await rename(temporary, path);
  } catch (error) {
    if (!isReplacementError(error)) throw error;
    backup = `${path}.${process.pid}.${randomUUID()}.bak`;
    await rename(path, backup);
    try {
      options.testFaultInjection?.("install-replacement");
      await rename(temporary, path);
    } catch (installError) {
      try {
        await rename(backup, path);
        backup = undefined;
      } catch (rollbackError) {
        // Keep the backup in place for manual recovery if even rollback fails.
        throw new AggregateError(
          [installError, rollbackError],
          `UNIFIED_SETTINGS_REPLACE_AND_ROLLBACK_FAILED:${backup}`,
        );
      }
      throw installError;
    }
    await rm(backup, { force: true });
    backup = undefined;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export function maskUnifiedSettingsSummary(settings: UnifiedSettingsSnapshot): Readonly<Record<string, unknown>> {
  const checked = validateSnapshot(settings);
  return deepFreeze({
    ...checked,
    autoVerification: { username: checked.autoVerification.username, apiKey: mask(checked.autoVerification.apiKey) },
    discordWebhook: mask(checked.discordWebhook),
  });
}

function parseDocument(value: unknown): UnifiedSettingsSnapshot {
  const root = objectAt(value, "settings", ["schemaVersion", "runtime", "network", "profiles", "autoVerification", "discordWebhook", "debug"]);
  if (root.schemaVersion === 1) return migrateV1Document(root);
  if (root.schemaVersion !== 2) invalid("schemaVersion");
  const runtime = objectAt(root.runtime, "runtime", ["concurrentBrowsers", "caseLimit", "attemptIntervalSeconds", "noSlotsRetrySeconds"], ["concurrentBrowsers", "caseLimit", "attemptIntervalSeconds"]);
  const network = objectAt(root.network, "network", ["mode", "routeCooldownSeconds"]);
  const profiles = objectAt(
    root.profiles,
    "profiles",
    ["maxProfiles", "protectedIds", "browserSystems", "headless"],
    ["maxProfiles", "protectedIds"],
  );
  const verification = objectAt(root.autoVerification, "autoVerification", ["username", "apiKey"]);
  return validateSnapshot({
    schemaVersion: 2,
    runtime: {
      concurrentBrowsers: leaf(runtime.concurrentBrowsers, "runtime.concurrentBrowsers"),
      caseLimit: leaf(runtime.caseLimit, "runtime.caseLimit"),
      attemptIntervalSeconds: leaf(runtime.attemptIntervalSeconds, "runtime.attemptIntervalSeconds"),
      noSlotsRetrySeconds: runtime.noSlotsRetrySeconds === undefined ? D.runtime.noSlotsRetrySeconds : leaf(runtime.noSlotsRetrySeconds, "runtime.noSlotsRetrySeconds"),
    },
    network: {
      mode: leaf(network.mode, "network.mode"),
      routeCooldownSeconds: leaf(network.routeCooldownSeconds, "network.routeCooldownSeconds"),
    },
    profiles: {
      maxProfiles: leaf(profiles.maxProfiles, "profiles.maxProfiles"),
      headless: profiles.headless === undefined ? D.profiles.headless : leaf(profiles.headless, "profiles.headless"),
      protectedIds: leaf(profiles.protectedIds, "profiles.protectedIds"),
      browserSystems: profiles.browserSystems === undefined
        ? D.profiles.browserSystems
        : leaf(profiles.browserSystems, "profiles.browserSystems"),
    },
    autoVerification: { username: leaf(verification.username, "autoVerification.username"), apiKey: leaf(verification.apiKey, "autoVerification.apiKey") },
    discordWebhook: leaf(root.discordWebhook, "discordWebhook"), debug: leaf(root.debug, "debug"),
  });
}

function migrateV1Document(root: Record<string, unknown>): UnifiedSettingsSnapshot {
  const runtime = objectAt(root.runtime, "runtime", ["concurrentBrowsers", "caseLimit", "attemptIntervalSeconds"]);
  const network = objectAt(root.network, "network", ["mode", "proxyType", "routeCooldownSeconds"]);
  const profiles = objectAt(root.profiles, "profiles", ["enabled", "maxProfiles"]);
  const verification = objectAt(root.autoVerification, "autoVerification", ["username", "apiKey"]);
  return validateSnapshot({
    schemaVersion: 2,
    runtime: {
      concurrentBrowsers: leaf(runtime.concurrentBrowsers, "runtime.concurrentBrowsers"),
      caseLimit: leaf(runtime.caseLimit, "runtime.caseLimit"),
      attemptIntervalSeconds: leaf(runtime.attemptIntervalSeconds, "runtime.attemptIntervalSeconds"),
    },
    network: {
      mode: leaf(network.mode, "network.mode"),
      routeCooldownSeconds: leaf(network.routeCooldownSeconds, "network.routeCooldownSeconds"),
    },
    profiles: {
      maxProfiles: migratedMaxProfiles(leaf(profiles.maxProfiles, "profiles.maxProfiles")),
      protectedIds: D.profiles.protectedIds,
      browserSystems: D.profiles.browserSystems,
    },
    autoVerification: {
      username: leaf(verification.username, "autoVerification.username"),
      apiKey: leaf(verification.apiKey, "autoVerification.apiKey"),
    },
    discordWebhook: leaf(root.discordWebhook, "discordWebhook"),
    debug: leaf(root.debug, "debug"),
  });
}

function migratedMaxProfiles(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) ||
    value < C.maxProfiles.minimum || value > C.maxProfiles.maximum) {
    invalid("profiles.maxProfiles");
  }
  return value;
}

function validateSnapshot(value: unknown): UnifiedSettingsSnapshot {
  const root = objectAt(value, "settings", ["schemaVersion", "runtime", "network", "profiles", "autoVerification", "discordWebhook", "debug"]);
  if (root.schemaVersion !== 2) invalid("schemaVersion");
  const runtime = objectAt(root.runtime, "runtime", ["concurrentBrowsers", "caseLimit", "attemptIntervalSeconds", "noSlotsRetrySeconds"], ["concurrentBrowsers", "caseLimit", "attemptIntervalSeconds"]);
  const network = objectAt(root.network, "network", ["mode", "routeCooldownSeconds"]);
  const profiles = objectAt(
    root.profiles,
    "profiles",
    ["maxProfiles", "protectedIds", "browserSystems", "headless"],
    ["maxProfiles", "protectedIds"],
  );
  const verification = objectAt(root.autoVerification, "autoVerification", ["username", "apiKey"]);
  const username = stringAt(verification.username, "autoVerification.username");
  const apiKey = stringAt(verification.apiKey, "autoVerification.apiKey");
  if ((username === "") !== (apiKey === "")) invalid("autoVerification credentials");
  const discordWebhook = stringAt(root.discordWebhook, "discordWebhook");
  if (discordWebhook !== "") validateWebhook(discordWebhook);
  return deepFreeze({
    schemaVersion: 2,
    runtime: {
      concurrentBrowsers: integerAt(runtime.concurrentBrowsers, "runtime.concurrentBrowsers", C.concurrentBrowsers.minimum, C.concurrentBrowsers.maximum),
      caseLimit: runtime.caseLimit === null ? null : integerAt(runtime.caseLimit, "runtime.caseLimit", C.caseLimit.minimum, C.caseLimit.maximum),
      attemptIntervalSeconds: integerAt(runtime.attemptIntervalSeconds, "runtime.attemptIntervalSeconds", C.attemptIntervalSeconds.minimum, C.attemptIntervalSeconds.maximum),
      noSlotsRetrySeconds: integerAt(runtime.noSlotsRetrySeconds === undefined ? D.runtime.noSlotsRetrySeconds : runtime.noSlotsRetrySeconds, "runtime.noSlotsRetrySeconds", C.noSlotsRetrySeconds.minimum, C.noSlotsRetrySeconds.maximum),
    },
    network: {
      mode: enumAt(network.mode, "network.mode", C.networkModes),
      routeCooldownSeconds: integerAt(network.routeCooldownSeconds, "network.routeCooldownSeconds", C.routeCooldownSeconds.minimum, C.routeCooldownSeconds.maximum),
    },
    profiles: {
      maxProfiles: integerAt(profiles.maxProfiles, "profiles.maxProfiles", C.maxProfiles.minimum, C.maxProfiles.maximum),
      headless: booleanAt(profiles.headless === undefined ? D.profiles.headless : profiles.headless, "profiles.headless"),
      protectedIds: protectedIdsAt(profiles.protectedIds, "profiles.protectedIds"),
      browserSystems: browserSystemsAt(
        profiles.browserSystems === undefined
          ? D.profiles.browserSystems
          : profiles.browserSystems,
        "profiles.browserSystems",
      ),
    },
    autoVerification: { username, apiKey }, discordWebhook, debug: booleanAt(root.debug, "debug"),
  });
}

function toDocument(s: UnifiedSettingsSnapshot): unknown {
  const annotated = (value: unknown, annotation: string) => ({ value, annotation });
  return { schemaVersion: 2,
    runtime: { concurrentBrowsers: annotated(s.runtime.concurrentBrowsers, A.runtime.concurrentBrowsers), caseLimit: annotated(s.runtime.caseLimit, A.runtime.caseLimit), attemptIntervalSeconds: annotated(s.runtime.attemptIntervalSeconds, A.runtime.attemptIntervalSeconds), noSlotsRetrySeconds: annotated(s.runtime.noSlotsRetrySeconds ?? D.runtime.noSlotsRetrySeconds, A.runtime.noSlotsRetrySeconds) },
    network: { mode: annotated(s.network.mode, A.network.mode), routeCooldownSeconds: annotated(s.network.routeCooldownSeconds, A.network.routeCooldownSeconds) },
    profiles: {
      maxProfiles: annotated(s.profiles.maxProfiles, A.profiles.maxProfiles),
      headless: annotated(s.profiles.headless ?? D.profiles.headless, A.profiles.headless),
      protectedIds: annotated(s.profiles.protectedIds, A.profiles.protectedIds),
      browserSystems: annotated(
        s.profiles.browserSystems ?? D.profiles.browserSystems,
        A.profiles.browserSystems,
      ),
    },
    autoVerification: { username: annotated(s.autoVerification.username, A.autoVerification.username), apiKey: annotated(s.autoVerification.apiKey, A.autoVerification.apiKey) },
    discordWebhook: annotated(s.discordWebhook, A.discordWebhook), debug: annotated(s.debug, A.debug) };
}

async function migrateLegacySettings(root: string): Promise<UnifiedSettingsSnapshot> {
  const debug = await optionalJson(resolve(root, "debug.local.json"));
  const env = parseEnv(await optionalText(resolve(root, ".env")));
  return validateSnapshot({ schemaVersion: 2,
    runtime: D.runtime,
    network: D.network,
    profiles: D.profiles,
    autoVerification: { username: env.AUTOFICATIONS_USERNAME ?? "", apiKey: env.AUTOFICATIONS_API_KEY ?? "" },
    discordWebhook: legacyDiscordEnabled(env.DISCORD_NOTIFICATIONS_ENABLED) ? env.DISCORD_WEBHOOK_URL ?? "" : "",
    debug: debug.enabled ?? D.debug } as unknown);
}

function legacyDiscordEnabled(value: string | undefined): boolean { return value === "1" || value?.toLowerCase() === "true"; }
async function optionalText(path: string): Promise<string> { try { return await readFile(path, "utf8"); } catch (e) { if (isMissing(e)) return ""; throw e; } }
async function optionalJson(path: string): Promise<Record<string, unknown>> { const source = await optionalText(path); if (!source) return {}; try { const value = JSON.parse(source); return objectAt(value, path, Object.keys(value)); } catch { throw new Error(`INVALID_LEGACY_CONFIG:${path}`); } }
function parseEnv(source: string): Record<string, string> { const out: Record<string, string> = {}; for (const line of source.split(/\r?\n/)) { const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line); if (!match) continue; let v = match[2] ?? ""; if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1); out[match[1]!] = v; } return out; }
function leaf(value: unknown, path: string): unknown { const record = objectAt(value, path, ["value", "annotation"]); if (typeof record.annotation !== "string") invalid(`${path}.annotation`); return record.value; }
function objectAt(value: unknown, path: string, keys: readonly string[], requiredKeys: readonly string[] = keys): Record<string, unknown> { if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(path); const record = value as Record<string, unknown>; for (const key of Object.keys(record)) if (!keys.includes(key)) invalid(path === "settings" ? key : `${path}.${key}`); for (const key of requiredKeys) if (!(key in record)) invalid(path === "settings" ? key : `${path}.${key}`); return record; }
function integerAt(value: unknown, path: string, min: number, max: number): number { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(path); return value; }
function stringAt(value: unknown, path: string): string { if (typeof value !== "string" || /[\0\r\n]/.test(value)) invalid(path); return value.trim(); }
function booleanAt(value: unknown, path: string): boolean { if (typeof value !== "boolean") invalid(path); return value; }
function enumAt<T extends string>(value: unknown, path: string, allowed: readonly T[]): T { if (typeof value !== "string" || !allowed.includes(value as T)) invalid(path); return value as T; }
function protectedIdsAt(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value) || value.some((id) =>
    typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)
  ) || new Set(value).size !== value.length) invalid(path);
  return value.slice();
}
function browserSystemsAt(value: unknown, path: string): readonly UnifiedBrowserSystem[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((system) =>
    typeof system !== "string" || !C.browserSystems.includes(system as UnifiedBrowserSystem)
  ) || new Set(value).size !== value.length) invalid(path);
  return value.slice() as UnifiedBrowserSystem[];
}
function validateWebhook(value: string): void { let url: URL; try { url = new URL(value); } catch { invalid("discordWebhook"); } const hosts = new Set(["discord.com", "canary.discord.com", "ptb.discord.com", "discordapp.com", "canary.discordapp.com", "ptb.discordapp.com"]); if (url.protocol !== "https:" || !hosts.has(url.hostname.toLowerCase()) || url.port || url.username || url.password || url.search || url.hash || !/^\/api(?:\/v\d+)?\/webhooks\/\d+\/[^/]+$/.test(url.pathname)) invalid("discordWebhook"); }
function mask(value: string): string { return value === "" ? "" : "********"; }
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function invalid(path: string): never { throw new Error(`INVALID_UNIFIED_SETTINGS:${path}`); }
function normalizeReadError(error: unknown): Error { return error instanceof SyntaxError ? new Error("INVALID_UNIFIED_SETTINGS:json") : error as Error; }
function isMissing(value: unknown): boolean { return value instanceof Error && (value as NodeJS.ErrnoException).code === "ENOENT"; }
function isReplacementError(value: unknown): boolean { return value instanceof Error && ["EEXIST", "EPERM"].includes((value as NodeJS.ErrnoException).code ?? ""); }
function deepFreeze<T>(value: T): T { if (typeof value === "object" && value !== null) { for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested); Object.freeze(value); } return value; }
