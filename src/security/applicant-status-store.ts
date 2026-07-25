import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { prepareEncryptedApplicantVault } from "./applicant-vault.js";

interface ApplicantDocument {
  readonly applicants: Array<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

interface ApplicantStatusTransaction {
  readonly schemaVersion: 1;
  readonly operation: "DISABLE";
  readonly applicantId: string;
}

export type ApplicantStatusTransactionPhase =
  | "JOURNAL_WRITTEN"
  | "VAULT_WRITTEN"
  | "SOURCE_WRITTEN";

export interface ApplicantStatusStoreOptions {
  readonly workspaceRoot: string;
  readonly source: string;
  readonly encryptedDestination: string;
  readonly keyPath: string;
  /**
   * Transaction observation seam used by fault-recovery tests and process
   * instrumentation. Throwing simulates interruption at the reported phase.
   */
  readonly transactionHook?: (
    phase: ApplicantStatusTransactionPhase,
  ) => void | Promise<void>;
}

/**
 * Serializes status changes and records their intent before either copy changes.
 * A surviving journal makes an interrupted encrypted/plaintext pair recoverable.
 */
export class ApplicantStatusStore {
  #tail: Promise<void> = Promise.resolve();
  readonly #journalPath: string;

  public constructor(private readonly options: ApplicantStatusStoreOptions) {
    this.#journalPath = `${options.encryptedDestination}.status-transaction.json`;
  }

  public disable(applicantId: string): Promise<void> {
    return this.#enqueue(async () => {
      if (typeof applicantId !== "string" || applicantId.trim() === "") {
        throw new Error("INVALID_APPLICANT_ID");
      }
      await this.#reconcile();
      await this.#writeJournal({
        schemaVersion: 1,
        operation: "DISABLE",
        applicantId,
      });
      await this.#notify("JOURNAL_WRITTEN");
      await this.#applyDisable(applicantId);
      await rm(this.#journalPath, { force: true });
    });
  }

  /**
   * Call once during startup before reading enabled applicants. With a journal,
   * the pending disable wins; without one, plaintext is the source of truth and
   * the encrypted vault is rebuilt to repair legacy plaintext-first failures.
   */
  public reconcile(): Promise<void> {
    return this.#enqueue(() => this.#reconcile());
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const queued = this.#tail.then(operation);
    this.#tail = queued.catch(() => undefined);
    return queued;
  }

  async #reconcile(): Promise<void> {
    const transaction = await this.#readJournal();
    if (transaction === null) {
      await this.#writeVaultFrom(this.options.source);
      return;
    }
    await this.#applyDisable(transaction.applicantId);
    await rm(this.#journalPath, { force: true });
  }

  async #applyDisable(applicantId: string): Promise<void> {
    const raw = JSON.parse(await readFile(this.options.source, "utf8")) as unknown;
    if (!isApplicantDocument(raw)) throw new Error("INVALID_APPLICANT_DOCUMENT");
    const matches = raw.applicants.filter(({ id }) => id === applicantId);
    if (matches.length !== 1) throw new Error("APPLICANT_NOT_UNIQUE");
    const updated: ApplicantDocument = {
      ...raw,
      applicants: raw.applicants.map((applicant) =>
        applicant.id === applicantId ? { ...applicant, enabled: false } : applicant
      ),
    };
    const temporary = `${this.options.source}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await this.#writeVaultFrom(temporary);
      await this.#notify("VAULT_WRITTEN");
      await rename(temporary, this.options.source);
      await this.#notify("SOURCE_WRITTEN");
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async #writeVaultFrom(source: string): Promise<void> {
    await prepareEncryptedApplicantVault({
      workspaceRoot: this.options.workspaceRoot,
      source,
      destination: this.options.encryptedDestination,
      keyPath: this.options.keyPath,
    });
  }

  async #writeJournal(transaction: ApplicantStatusTransaction): Promise<void> {
    await mkdir(dirname(this.#journalPath), { recursive: true, mode: 0o700 });
    const temporary = `${this.#journalPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(transaction)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await rename(temporary, this.#journalPath);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async #readJournal(): Promise<ApplicantStatusTransaction | null> {
    let text: string;
    try {
      text = await readFile(this.#journalPath, "utf8");
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    }
    const value = JSON.parse(text) as unknown;
    if (!isTransaction(value)) throw new Error("INVALID_APPLICANT_STATUS_TRANSACTION");
    return value;
  }

  async #notify(phase: ApplicantStatusTransactionPhase): Promise<void> {
    await this.options.transactionHook?.(phase);
  }
}

function isApplicantDocument(value: unknown): value is ApplicantDocument {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Array.isArray((value as { applicants?: unknown }).applicants) &&
    (value as { applicants: unknown[] }).applicants.every((applicant) =>
      typeof applicant === "object" && applicant !== null && !Array.isArray(applicant) &&
      typeof (applicant as { id?: unknown }).id === "string" &&
      typeof (applicant as { enabled?: unknown }).enabled === "boolean"
    );
}

function isTransaction(value: unknown): value is ApplicantStatusTransaction {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const transaction = value as Partial<ApplicantStatusTransaction>;
  return transaction.schemaVersion === 1 &&
    transaction.operation === "DISABLE" &&
    typeof transaction.applicantId === "string" &&
    transaction.applicantId.trim() !== "";
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { code?: unknown }).code === code;
}
