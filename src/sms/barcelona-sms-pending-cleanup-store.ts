import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { AutoFicationsActivation } from "./autofications-client.js";
import type {
  BarcelonaSmsPendingCleanupRecord,
  BarcelonaSmsPendingCleanupStore,
} from "./barcelona-sms-session.js";

const SCHEMA_VERSION = 1;

interface PendingCleanupDocument {
  readonly schemaVersion: 1;
  readonly pending: readonly BarcelonaSmsPendingCleanupRecord[];
}

export interface BarcelonaSmsPendingCleanupStoreFileSystem {
  readonly mkdir?: typeof mkdir;
  readonly readFile?: typeof readFile;
  readonly writeFile?: typeof writeFile;
  readonly rename?: typeof rename;
  readonly rm?: typeof rm;
}

/**
 * Small durable journal for provider activations whose blacklist call did not
 * complete.  Each update is serialized in this process and published with a
 * temporary-file rename, so a restart sees either the old or new complete
 * document, never a partially written JSON file.
 */
export class JsonBarcelonaSmsPendingCleanupStore
  implements BarcelonaSmsPendingCleanupStore {
  static readonly #tails = new Map<string, Promise<void>>();
  readonly #file: string;
  readonly #fileSystem: Required<BarcelonaSmsPendingCleanupStoreFileSystem>;
  readonly #now: () => Date;

  public constructor(
    file: string,
    options: {
      readonly fileSystem?: BarcelonaSmsPendingCleanupStoreFileSystem;
      readonly now?: () => Date;
    } = {},
  ) {
    if (typeof file !== "string" || file.trim() === "") {
      throw new Error("AUTOFICATIONS_PENDING_CLEANUP_PATH_REQUIRED");
    }
    this.#file = resolve(file);
    this.#fileSystem = {
      mkdir,
      readFile,
      writeFile,
      rename,
      rm,
      ...options.fileSystem,
    };
    this.#now = options.now ?? (() => new Date());
  }

  public async list(): Promise<readonly BarcelonaSmsPendingCleanupRecord[]> {
    return this.#enqueue(async () => cloneRecords(await this.#read()));
  }

  public async enqueue(activation: AutoFicationsActivation): Promise<void> {
    const validated = validateActivation(activation);
    await this.#enqueue(async () => {
      const current = await this.#read();
      const key = activationKey(validated);
      if (current.some((record) => activationKey(record.activation) === key)) return;
      const now = this.#now();
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
        throw new Error("AUTOFICATIONS_PENDING_CLEANUP_CLOCK_INVALID");
      }
      await this.#write([
        ...current,
        {
          activation: validated,
          enqueuedAt: now.toISOString(),
        },
      ]);
    });
  }

  public async remove(activation: AutoFicationsActivation): Promise<void> {
    const validated = validateActivation(activation);
    await this.#enqueue(async () => {
      const current = await this.#read();
      const key = activationKey(validated);
      const next = current.filter((record) => activationKey(record.activation) !== key);
      if (next.length !== current.length) await this.#write(next);
    });
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const previous = JsonBarcelonaSmsPendingCleanupStore.#tails.get(this.#file) ??
      Promise.resolve();
    const queued = previous.then(work);
    const retained = queued.then(() => undefined, () => undefined);
    JsonBarcelonaSmsPendingCleanupStore.#tails.set(this.#file, retained);
    return queued.finally(() => {
      if (JsonBarcelonaSmsPendingCleanupStore.#tails.get(this.#file) === retained) {
        JsonBarcelonaSmsPendingCleanupStore.#tails.delete(this.#file);
      }
    });
  }

  async #read(): Promise<readonly BarcelonaSmsPendingCleanupRecord[]> {
    let raw: string;
    try {
      raw = await this.#fileSystem.readFile(this.#file, "utf8");
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("AUTOFICATIONS_PENDING_CLEANUP_INVALID");
    }
    if (!isRecord(parsed) || parsed.schemaVersion !== SCHEMA_VERSION ||
        !Array.isArray(parsed.pending)) {
      throw new Error("AUTOFICATIONS_PENDING_CLEANUP_INVALID");
    }
    const records = parsed.pending.map(validateRecord);
    const keys = new Set(records.map(({ activation }) => activationKey(activation)));
    if (keys.size !== records.length) {
      throw new Error("AUTOFICATIONS_PENDING_CLEANUP_INVALID");
    }
    return records;
  }

  async #write(records: readonly BarcelonaSmsPendingCleanupRecord[]): Promise<void> {
    await this.#fileSystem.mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${process.pid}.${randomUUID()}.tmp`;
    const document: PendingCleanupDocument = {
      schemaVersion: SCHEMA_VERSION,
      pending: records,
    };
    try {
      await this.#fileSystem.writeFile(
        temporary,
        `${JSON.stringify(document, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await this.#fileSystem.rename(temporary, this.#file);
    } finally {
      await this.#fileSystem.rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

function validateRecord(value: unknown): BarcelonaSmsPendingCleanupRecord {
  if (!isRecord(value) || typeof value.enqueuedAt !== "string" ||
      !Number.isFinite(Date.parse(value.enqueuedAt))) {
    throw new Error("AUTOFICATIONS_PENDING_CLEANUP_INVALID");
  }
  return {
    activation: validateActivation(value.activation),
    enqueuedAt: new Date(value.enqueuedAt).toISOString(),
  };
}

function validateActivation(value: unknown): AutoFicationsActivation {
  if (!isRecord(value) || typeof value.country !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(value.country) ||
      typeof value.website !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(value.website) ||
      typeof value.providerNumber !== "string" ||
      !/^\d{8,15}$/.test(value.providerNumber)) {
    throw new Error("AUTOFICATIONS_PENDING_CLEANUP_INVALID");
  }
  return {
    country: value.country,
    website: value.website,
    providerNumber: value.providerNumber,
  };
}

function activationKey(activation: AutoFicationsActivation): string {
  return `${activation.country}\u0000${activation.website}\u0000${activation.providerNumber}`;
}

function cloneRecords(
  records: readonly BarcelonaSmsPendingCleanupRecord[],
): readonly BarcelonaSmsPendingCleanupRecord[] {
  return records.map((record) => ({
    activation: { ...record.activation },
    enqueuedAt: record.enqueuedAt,
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { readonly code?: unknown }).code === code;
}
