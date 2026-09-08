import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  relative,
  resolve,
} from "node:path";

import type { VerificationResult } from "./verification.js";
import type { DebugModeState } from "../observability/debug-mode.js";

const DEFAULT_VERIFICATION_STORAGE_CONFIG =
  "verification.local.json";
const DEFAULT_VERIFICATION_STORAGE_DIRECTORY =
  "reports/verification-samples";

export interface VerificationStorageSettings {
  readonly schemaVersion: 1;
  readonly enabled: boolean;
  readonly directory: string;
}

export interface VerificationStorageOptions {
  readonly workspaceRoot: string;
  readonly configFile?: string;
  readonly clock?: () => Date;
  readonly idFactory?: () => string;
  readonly debugModeState?: DebugModeState;
  readonly onFailure?: (failure: VerificationStorageFailure) => void;
}

export interface VerificationStorageFailure {
  readonly attemptedPath: string;
  readonly errorCode: string;
}

export interface StoredVerification {
  readonly filePath: string;
  readonly bytes: number;
}

const DEFAULT_SETTINGS: VerificationStorageSettings = Object.freeze({
  schemaVersion: 1,
  enabled: false,
  directory: DEFAULT_VERIFICATION_STORAGE_DIRECTORY,
});

export class VerificationStorage {
  readonly #workspaceRoot: string;
  readonly #configPath: string;
  readonly #clock: () => Date;
  readonly #idFactory: () => string;
  readonly #onFailure: VerificationStorageOptions["onFailure"];

  public constructor(options: VerificationStorageOptions) {
    this.#workspaceRoot = resolve(options.workspaceRoot);
    this.#configPath = pathInsideWorkspace(
      this.#workspaceRoot,
      options.configFile ?? DEFAULT_VERIFICATION_STORAGE_CONFIG,
      "verification storage config",
    );
    this.#clock = options.clock ?? (() => new Date());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#onFailure = options.onFailure;
  }

  public async settings(): Promise<VerificationStorageSettings> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.#configPath, "utf8"));
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return DEFAULT_SETTINGS;
      }
      throw error;
    }
    return parseVerificationStorageSettings(value);
  }

  public async setEnabled(
    enabled: boolean,
    directory?: string,
  ): Promise<VerificationStorageSettings> {
    const current = await this.settings();
    const settings: VerificationStorageSettings = Object.freeze({
      schemaVersion: 1,
      enabled,
      directory: normalizeDirectory(directory ?? current.directory),
    });
    pathInsideWorkspace(
      this.#workspaceRoot,
      settings.directory,
      "verification storage directory",
    );
    await writeSettingsAtomically(this.#configPath, settings);
    return settings;
  }

  public async store(
    result: VerificationResult,
  ): Promise<StoredVerification | null> {
    let attemptedPath = resolve(
      this.#workspaceRoot,
      DEFAULT_VERIFICATION_STORAGE_DIRECTORY,
    );
    try {
      let settings: VerificationStorageSettings;
      try {
        settings = await this.settings();
      } catch (error) {
        if (!isInvalidLegacySettings(error)) throw error;
        settings = DEFAULT_SETTINGS;
      }

      const directory = pathInsideWorkspace(
        this.#workspaceRoot,
        settings.directory,
        "verification storage directory",
      );
      attemptedPath = directory;
      const timestamp = safeTimestamp(this.#clock());
      const id = safeIdentifier(this.#idFactory());
      const filePath = resolve(directory, `verification-${timestamp}-${id}.png`);
      pathInsideWorkspace(directory, filePath, "verification image");

      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(filePath, result.image, {
        flag: "wx",
        mode: 0o600,
      });
      return { filePath, bytes: result.image.length };
    } catch (error) {
      try {
        this.#onFailure?.({
          attemptedPath,
          errorCode: storageFailureCode(error),
        });
      } catch {
        // Evidence reporting must not interrupt the appointment attempt.
      }
      return null;
    }
  }
}

function storageFailureCode(error: unknown): string {
  if (isNodeError(error) && typeof error.code === "string") return error.code;
  if (error instanceof SyntaxError) return "INVALID_JSON";
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,79}$/.test(error.message)) {
    return error.message;
  }
  return "VERIFICATION_IMAGE_WRITE_FAILED";
}

function parseVerificationStorageSettings(
  value: unknown,
): VerificationStorageSettings {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    throw new Error("INVALID_VERIFICATION_STORAGE_CONFIG");
  }
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== 1 ||
    typeof record.enabled !== "boolean" ||
    typeof record.directory !== "string"
  ) {
    throw new Error("INVALID_VERIFICATION_STORAGE_CONFIG");
  }
  return Object.freeze({
    schemaVersion: 1,
    enabled: record.enabled,
    directory: normalizeDirectory(record.directory),
  });
}

function normalizeDirectory(value: string): string {
  const directory = value.trim();
  if (
    directory.length === 0 ||
    directory.includes("\0")
  ) {
    throw new Error("INVALID_VERIFICATION_STORAGE_DIRECTORY");
  }
  return directory;
}

function pathInsideWorkspace(
  workspaceRoot: string,
  value: string,
  field: string,
): string {
  const path = resolve(workspaceRoot, value);
  const fromWorkspace = relative(workspaceRoot, path);
  if (
    isAbsolute(fromWorkspace) ||
    fromWorkspace === ".." ||
    fromWorkspace.startsWith(`..\\`) ||
    fromWorkspace.startsWith("../")
  ) {
    throw new Error(`${field} must stay inside the workspace`);
  }
  return path;
}

function safeTimestamp(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new Error("INVALID_VERIFICATION_STORAGE_CLOCK");
  }
  return value.toISOString().replace(/[:.]/g, "-");
}

function safeIdentifier(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error("INVALID_VERIFICATION_STORAGE_ID");
  }
  return value;
}

async function writeSettingsAtomically(
  path: string,
  settings: VerificationStorageSettings,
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

function isInvalidLegacySettings(value: unknown): boolean {
  return value instanceof SyntaxError ||
    (value instanceof Error && (
      value.message === "INVALID_VERIFICATION_STORAGE_CONFIG" ||
      value.message === "INVALID_VERIFICATION_STORAGE_DIRECTORY"
    ));
}
