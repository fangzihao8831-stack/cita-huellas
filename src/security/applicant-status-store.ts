import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { applicantCaseFingerprint } from "./applicant-case-fingerprint.js";
import { validateLocalApplicant } from "./local-applicant-source.js";

interface ApplicantDocument {
  readonly applicants: Array<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

interface LegacyApplicantStatusTransaction {
  readonly schemaVersion: 1;
  readonly operation: "DISABLE";
  readonly applicantId: string;
}

interface ApplicantStatusTransaction {
  readonly schemaVersion: 2;
  readonly operation: "DISABLE";
  readonly applicantId: string;
  readonly applicantFingerprint: string;
  readonly sourceFingerprint: string;
}

export type ApplicantStatusTransactionPhase =
  | "JOURNAL_WRITTEN"
  | "SOURCE_WRITTEN";

export interface ApplicantStatusStoreOptions {
  readonly source: string;
  readonly journalPath: string;
  /**
   * Transaction observation seam used by fault-recovery tests and process
   * instrumentation. Throwing simulates interruption at the reported phase.
   */
  readonly transactionHook?: (
    phase: ApplicantStatusTransactionPhase,
  ) => void | Promise<void>;
}

/**
 * Serializes status changes and records their intent before changing the source.
 * A surviving journal makes an interrupted successful-booking disable recoverable.
 */
export class ApplicantStatusStore {
  #tail: Promise<void> = Promise.resolve();
  readonly #journalPath: string;

  public constructor(private readonly options: ApplicantStatusStoreOptions) {
    this.#journalPath = options.journalPath;
  }

  public disable(
    applicantId: string,
    applicantFingerprint: string,
  ): Promise<void> {
    return this.#enqueue(async () => {
      if (typeof applicantId !== "string" || applicantId.trim() === "") {
        throw new Error("INVALID_APPLICANT_ID");
      }
      if (
        typeof applicantFingerprint !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(applicantFingerprint)
      ) {
        throw new Error("INVALID_APPLICANT_FINGERPRINT");
      }
      await this.#reconcile();
      await this.#writeJournal({
        schemaVersion: 2,
        operation: "DISABLE",
        applicantId,
        applicantFingerprint,
        sourceFingerprint: this.#sourceFingerprint(),
      });
      await this.#notify("JOURNAL_WRITTEN");
      await this.#applyDisable(applicantId, applicantFingerprint);
      await rm(this.#journalPath, { force: true });
    });
  }

  /**
   * Call once during startup before reading enabled applicants. With a journal,
   * the pending disable wins; without one, the current JSON is already the
   * complete source of truth.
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
    if (transaction === null) return;
    if (
      transaction.schemaVersion === 2 &&
      transaction.sourceFingerprint === this.#sourceFingerprint()
    ) {
      await this.#applyDisable(
        transaction.applicantId,
        transaction.applicantFingerprint,
      );
    }
    await rm(this.#journalPath, { force: true });
  }

  async #applyDisable(
    applicantId: string,
    expectedFingerprint: string,
  ): Promise<void> {
    const raw = JSON.parse(await readFile(this.options.source, "utf8")) as unknown;
    if (!isApplicantDocument(raw)) throw new Error("INVALID_APPLICANT_DOCUMENT");
    const matches = raw.applicants.filter(({ id }) => id === applicantId);
    if (matches.length === 0) return;
    if (matches.length !== 1) throw new Error("APPLICANT_NOT_UNIQUE");
    const applicant = validateLocalApplicant(matches[0]);
    if (applicantCaseFingerprint(applicant) !== expectedFingerprint) return;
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
      await rename(temporary, this.options.source);
      await this.#notify("SOURCE_WRITTEN");
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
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

  async #readJournal(): Promise<
    ApplicantStatusTransaction | LegacyApplicantStatusTransaction | null
  > {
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

  #sourceFingerprint(): string {
    const normalized = resolve(this.options.source)
      .normalize("NFKC")
      .toLocaleLowerCase("en-US");
    return `sha256:${createHash("sha256").update(normalized, "utf8").digest("hex")}`;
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

function isTransaction(
  value: unknown,
): value is ApplicantStatusTransaction | LegacyApplicantStatusTransaction {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const transaction = value as Record<string, unknown>;
  if (
    transaction.operation !== "DISABLE" ||
    typeof transaction.applicantId !== "string" ||
    transaction.applicantId.trim() === ""
  ) return false;
  if (transaction.schemaVersion === 1) return true;
  return transaction.schemaVersion === 2 &&
    typeof transaction.applicantFingerprint === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(transaction.applicantFingerprint) &&
    typeof transaction.sourceFingerprint === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(transaction.sourceFingerprint);
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { code?: unknown }).code === code;
}
