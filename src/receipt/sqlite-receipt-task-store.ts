import { createHash, createHmac } from "node:crypto";
import { readFileSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  ReceiptStatus,
  updateReceipt,
  type BookingCase,
} from "../domain/index.js";
import { leaseStorageKey } from "../lease/index.js";
import {
  decryptJsonValue,
  encryptJsonValue,
  type EncryptedEnvelope,
} from "../security/encrypted-json-store.js";
import {
  enqueueDiscordBookingNotificationInTransaction,
  ensureDiscordNotificationOutboxSchema,
  isDiscordBookingNotificationEligible,
} from "../notifications/sqlite-discord-outbox.js";
import { bookingCaseAdditionalData } from "../storage/sqlite-booking-case-repository.js";

export class ReceiptLeaseConflictError extends Error {
  constructor() {
    super("receipt task is leased by another worker");
    this.name = "ReceiptLeaseConflictError";
  }
}

export class ReceiptLeaseLostError extends Error {
  constructor() {
    super("receipt task lease is stale or expired");
    this.name = "ReceiptLeaseLostError";
  }
}

class ReceiptTaskIntegrityError extends Error {
  constructor() {
    super("receipt task integrity verification failed");
    this.name = "ReceiptTaskIntegrityError";
  }
}

/** Raised only when a caller requests a BookingCase write without its state key. */
class ReceiptBookingStateKeyUnavailableError extends Error {
  constructor() {
    super("booking state encryption key is required for receipt persistence");
    this.name = "ReceiptBookingStateKeyUnavailableError";
  }
}

export interface ReceiptTaskFence {
  readonly taskId: string;
  readonly taskRunId: string;
  readonly workerId: string;
  readonly leaseVersion: number;
}

export interface ReceiptTaskLease extends ReceiptTaskFence {
  readonly acquiredAt: number;
  readonly heartbeatAt: number;
  readonly expiresAt: number;
}

export interface ReceiptTaskSnapshot {
  readonly taskId: string;
  readonly status: ReceiptStatus.PENDING | ReceiptStatus.RETRY_REQUIRED | ReceiptStatus.SAVED;
  readonly leaseVersion: number;
  readonly artifactSha256: string | null;
  readonly artifactByteLength: number | null;
}

export interface ReceiptTaskPayload {
  readonly caseId: string;
  readonly locator: string;
  readonly destination: string;
}

export interface EnsureReceiptTaskInput extends ReceiptTaskPayload {
  readonly receiptStatus: ReceiptStatus;
  readonly now: number;
}

export interface AcquireReceiptTaskInput {
  readonly taskId: string;
  readonly taskRunId: string;
  readonly workerId: string;
  readonly now: number;
  readonly ttlMs: number;
}

export interface ReceiptArtifactMetadata {
  readonly sha256: string;
  readonly byteLength: number;
}

/** Optional state-key capability for atomically updating the encrypted BookingCase. */
export interface SqliteReceiptTaskStoreOptions {
  readonly bookingStateEncryptionKey?: Buffer;
}

/**
 * The case id is always derived from the encrypted receipt-task payload, never
 * supplied by the caller. The receipt task fence is the sole write authority.
 */
export interface PersistBookingCaseReceiptInput {
  readonly fence: ReceiptTaskFence;
  readonly status: ReceiptStatus.SAVED | ReceiptStatus.RETRY_REQUIRED;
  readonly receiptRef: string | null;
  readonly publishedPdfSha256?: string | null;
  readonly publishedPdfByteLength?: number | null;
  readonly updatedAt: string;
  readonly now: number;
}

type TaskRow = {
  task_id: string;
  payload: string;
  status: string;
  artifact_sha256: string | null;
  artifact_byte_length: number | null;
  task_run_id: string | null;
  worker_id: string | null;
  lease_version: number;
  acquired_at: number | null;
  heartbeat_at: number | null;
  expires_at: number | null;
  released: number;
};

type BookingCaseRow = {
  payload: string;
  revision: number;
  submit_count: number;
  submit_dispatched_at: string | null;
  submit_run_id: string | null;
};

const DURABLE_RECEIPT_STATUSES = new Set<string>([
  ReceiptStatus.PENDING,
  ReceiptStatus.RETRY_REQUIRED,
  ReceiptStatus.SAVED,
]);

export class SqliteReceiptTaskStore {
  private readonly database: DatabaseSync;
  private readonly bookingStateEncryptionKey: Buffer | null;

  constructor(
    path: string,
    private readonly encryptionKey: Buffer,
    options: SqliteReceiptTaskStoreOptions = {},
  ) {
    if (encryptionKey.length !== 32) {
      throw new TypeError("receipt task encryption key must be 32 bytes");
    }
    const bookingStateEncryptionKey = options.bookingStateEncryptionKey;
    if (
      bookingStateEncryptionKey !== undefined &&
      (!Buffer.isBuffer(bookingStateEncryptionKey) ||
        bookingStateEncryptionKey.length !== 32)
    ) {
      throw new TypeError("booking state encryption key must be 32 bytes");
    }
    this.bookingStateEncryptionKey = bookingStateEncryptionKey ?? null;
    this.database = new DatabaseSync(path);
    this.database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS receipt_recovery_tasks (
        task_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'RETRY_REQUIRED', 'SAVED')),
        artifact_sha256 TEXT,
        artifact_byte_length INTEGER CHECK (artifact_byte_length IS NULL OR artifact_byte_length > 0),
        task_run_id TEXT,
        worker_id TEXT,
        lease_version INTEGER NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
        acquired_at INTEGER,
        heartbeat_at INTEGER,
        expires_at INTEGER,
        released INTEGER NOT NULL DEFAULT 1 CHECK (released IN (0, 1)),
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
    ensureDiscordNotificationOutboxSchema(this.database);
  }

  close(): void {
    this.database.close();
  }

  async ensureTask(input: EnsureReceiptTaskInput): Promise<ReceiptTaskSnapshot> {
    validateNow(input.now);
    requireIdentifier(input.caseId, "caseId");
    requireIdentifier(input.locator, "locator");
    requireIdentifier(input.destination, "destination");
    const taskId = this.taskId(input.caseId, input.locator);
    return this.transaction(() => {
      const current = this.find(taskId);
      if (current) {
        const payload = this.decodePayload(current);
        if (
          payload.caseId !== input.caseId ||
          payload.locator !== input.locator
        ) {
          throw new ReceiptTaskIntegrityError();
        }
        return this.snapshot(current);
      }
      const initialStatus = input.receiptStatus === ReceiptStatus.RETRY_REQUIRED
        ? ReceiptStatus.RETRY_REQUIRED
        : ReceiptStatus.PENDING;
      this.database
        .prepare(`
          INSERT INTO receipt_recovery_tasks(
            task_id, payload, status, artifact_sha256, artifact_byte_length,
            task_run_id, worker_id, lease_version, acquired_at, heartbeat_at,
            expires_at, released, updated_at
          ) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, 1, ?)
        `)
        .run(
          taskId,
          JSON.stringify(
            encryptJsonValue(
              this.encryptionKey,
              {
                caseId: input.caseId,
                locator: input.locator,
                destination: input.destination,
              } satisfies ReceiptTaskPayload,
              taskAdditionalData(taskId),
            ),
          ),
          initialStatus,
          input.now,
        );
      return this.snapshot(this.requireRow(taskId));
    });
  }

  async getTask(taskId: string): Promise<ReceiptTaskSnapshot | null> {
    requireIdentifier(taskId, "taskId");
    const row = this.find(taskId);
    return row ? this.snapshot(row) : null;
  }

  async listTasks(): Promise<readonly ReceiptTaskSnapshot[]> {
    const rows = this.database
      .prepare("SELECT * FROM receipt_recovery_tasks ORDER BY task_id")
      .all() as TaskRow[];
    return rows.map((row) => this.snapshot(row));
  }

  async acquire(input: AcquireReceiptTaskInput): Promise<ReceiptTaskLease> {
    validateAcquire(input);
    return this.transaction(() => {
      const row = this.requireRow(input.taskId);
      if (
        row.released === 0 &&
        row.expires_at !== null &&
        row.expires_at > input.now
      ) {
        if (
          row.task_run_id === input.taskRunId &&
          row.worker_id === input.workerId
        ) {
          return this.lease(row);
        }
        throw new ReceiptLeaseConflictError();
      }
      const leaseVersion = row.lease_version + 1;
      this.database
        .prepare(`
          UPDATE receipt_recovery_tasks SET
            task_run_id = ?, worker_id = ?, lease_version = ?, acquired_at = ?,
            heartbeat_at = ?, expires_at = ?, released = 0, updated_at = ?
          WHERE task_id = ?
        `)
        .run(
          input.taskRunId,
          input.workerId,
          leaseVersion,
          input.now,
          input.now,
          input.now + input.ttlMs,
          input.now,
          input.taskId,
        );
      return this.lease(this.requireRow(input.taskId));
    });
  }

  async heartbeat(
    fence: ReceiptTaskFence,
    now: number,
    ttlMs: number,
  ): Promise<ReceiptTaskLease> {
    validateNow(now);
    validateTtl(ttlMs);
    return this.transaction(() => {
      this.assertFenceRow(fence, now);
      const result = this.database
        .prepare(`
          UPDATE receipt_recovery_tasks
          SET heartbeat_at = ?, expires_at = ?, updated_at = ?
          WHERE task_id = ? AND task_run_id = ? AND worker_id = ?
            AND lease_version = ? AND released = 0 AND expires_at > ?
        `)
        .run(
          now,
          now + ttlMs,
          now,
          fence.taskId,
          fence.taskRunId,
          fence.workerId,
          fence.leaseVersion,
          now,
        );
      if (result.changes !== 1) throw new ReceiptLeaseLostError();
      return this.lease(this.requireRow(fence.taskId));
    });
  }

  async assertFence(fence: ReceiptTaskFence, now: number): Promise<void> {
    validateNow(now);
    this.assertFenceRow(fence, now);
  }

  async loadPayload(
    fence: ReceiptTaskFence,
    now: number,
  ): Promise<ReceiptTaskPayload> {
    validateNow(now);
    const row = this.assertFenceRow(fence, now);
    return this.decodePayload(row);
  }

  async commitVerifiedArtifact(
    fence: ReceiptTaskFence,
    now: number,
    temporaryPath: string,
    destinationPath: string,
    metadata: ReceiptArtifactMetadata,
  ): Promise<void> {
    validateNow(now);
    validateMetadata(metadata);
    this.transaction(() => {
      this.assertFenceRow(fence, now);
      try {
        renameSync(temporaryPath, destinationPath);
      } catch {
        throw new Error("receipt artifact atomic publish failed");
      }
      const result = this.database
        .prepare(`
          UPDATE receipt_recovery_tasks
          SET artifact_sha256 = ?, artifact_byte_length = ?,
              status = 'RETRY_REQUIRED', updated_at = ?
          WHERE task_id = ? AND task_run_id = ? AND worker_id = ?
            AND lease_version = ? AND released = 0 AND expires_at > ?
        `)
        .run(
          metadata.sha256,
          metadata.byteLength,
          now,
          fence.taskId,
          fence.taskRunId,
          fence.workerId,
          fence.leaseVersion,
          now,
        );
      if (result.changes !== 1) throw new ReceiptLeaseLostError();
    });
  }

  async recordExistingVerifiedArtifact(
    fence: ReceiptTaskFence,
    now: number,
    metadata: ReceiptArtifactMetadata,
  ): Promise<void> {
    validateNow(now);
    validateMetadata(metadata);
    this.transaction(() => {
      this.assertFenceRow(fence, now);
      const result = this.database
        .prepare(`
          UPDATE receipt_recovery_tasks
          SET artifact_sha256 = ?, artifact_byte_length = ?,
              status = 'RETRY_REQUIRED', updated_at = ?
          WHERE task_id = ? AND task_run_id = ? AND worker_id = ?
            AND lease_version = ? AND released = 0 AND expires_at > ?
        `)
        .run(
          metadata.sha256,
          metadata.byteLength,
          now,
          fence.taskId,
          fence.taskRunId,
          fence.workerId,
          fence.leaseVersion,
          now,
        );
      if (result.changes !== 1) throw new ReceiptLeaseLostError();
    });
  }

  async markSaved(fence: ReceiptTaskFence, now: number): Promise<void> {
    this.updateStatus(fence, now, ReceiptStatus.SAVED);
  }

  async markRetryRequired(fence: ReceiptTaskFence, now: number): Promise<void> {
    this.updateStatus(fence, now, ReceiptStatus.RETRY_REQUIRED);
  }

  /**
   * Fenced receipt-status bridge. It verifies the active receipt task, derives
   * the case identity from that task's encrypted payload, and writes the
   * encrypted BookingCase plus its public submission mirrors in one SQLite
   * transaction. It deliberately never consults or fabricates a case lease.
   */
  async persistBookingCaseReceipt(
    input: PersistBookingCaseReceiptInput,
  ): Promise<void> {
    validatePersistBookingCaseReceipt(input);
    const stateKey = this.bookingStateEncryptionKey;
    if (stateKey === null) throw new ReceiptBookingStateKeyUnavailableError();
    this.transaction(() => {
      const task = this.assertFenceRow(input.fence, input.now);
      const payload = this.decodePayload(task);
      const row = this.findBookingCase(payload.caseId);
      if (!row) throw new ReceiptTaskIntegrityError();
      const bookingCase = this.decodeBookingCase(row, payload.caseId, stateKey);
      if (bookingCase.confirmation?.confirmationId !== payload.locator) {
        throw new ReceiptTaskIntegrityError();
      }
      const updated = updateReceipt(bookingCase, {
        status: input.status,
        receiptRef: input.receiptRef,
        updatedAt: input.updatedAt,
      });
      updated.revision = row.revision + 1;
      const result = this.database
        .prepare(`
          UPDATE booking_cases
          SET payload = ?, revision = ?, submit_count = ?,
              submit_dispatched_at = ?, submit_run_id = ?
          WHERE case_key = ? AND revision = ? AND submit_count = ?
            AND submit_dispatched_at IS ? AND submit_run_id IS ?
        `)
        .run(
          JSON.stringify(
            encryptJsonValue(
              stateKey,
              updated,
              bookingCaseAdditionalData(updated.caseId),
            ),
          ),
          updated.revision,
          updated.submission.count,
          updated.submission.dispatchedAt,
          updated.submission.dispatchedByRunId,
          leaseStorageKey(payload.caseId),
          row.revision,
          row.submit_count,
          row.submit_dispatched_at,
          row.submit_run_id,
        );
      if (result.changes !== 1) throw new ReceiptTaskIntegrityError();
      if (
        input.status === ReceiptStatus.SAVED &&
        input.receiptRef !== null &&
        task.artifact_sha256 !== null &&
        task.artifact_byte_length !== null &&
        isDiscordBookingNotificationEligible(
          updated,
          payload.locator,
          input.receiptRef,
        )
      ) {
        const publishedPdf =
          input.publishedPdfSha256 !== undefined &&
            input.publishedPdfSha256 !== null &&
            input.publishedPdfByteLength !== undefined &&
            input.publishedPdfByteLength !== null
            ? {
                sha256: input.publishedPdfSha256,
                byteLength: input.publishedPdfByteLength,
              }
            : verifiedPublishedPdfMetadata(input.receiptRef);
        validateMetadata(publishedPdf);
        enqueueDiscordBookingNotificationInTransaction({
          database: this.database,
          encryptionKey: this.encryptionKey,
          bookingCase: updated,
          receiptTaskId: task.task_id,
          receiptLocator: payload.locator,
          receiptRef: input.receiptRef,
          artifactSha256: publishedPdf.sha256,
          artifactByteLength: publishedPdf.byteLength,
          now: input.now,
        });
      }
    });
  }

  async release(fence: ReceiptTaskFence, now: number): Promise<void> {
    validateNow(now);
    this.transaction(() => {
      this.assertFenceRow(fence, now);
      const result = this.database
        .prepare(`
          UPDATE receipt_recovery_tasks SET released = 1, expires_at = ?, updated_at = ?
          WHERE task_id = ? AND task_run_id = ? AND worker_id = ?
            AND lease_version = ? AND released = 0 AND expires_at > ?
        `)
        .run(
          now,
          now,
          fence.taskId,
          fence.taskRunId,
          fence.workerId,
          fence.leaseVersion,
          now,
        );
      if (result.changes !== 1) throw new ReceiptLeaseLostError();
    });
  }

  private updateStatus(
    fence: ReceiptTaskFence,
    now: number,
    status: ReceiptStatus.SAVED | ReceiptStatus.RETRY_REQUIRED,
  ): void {
    validateNow(now);
    this.transaction(() => {
      this.assertFenceRow(fence, now);
      const result = this.database
        .prepare(`
          UPDATE receipt_recovery_tasks SET status = ?, updated_at = ?
          WHERE task_id = ? AND task_run_id = ? AND worker_id = ?
            AND lease_version = ? AND released = 0 AND expires_at > ?
        `)
        .run(
          status,
          now,
          fence.taskId,
          fence.taskRunId,
          fence.workerId,
          fence.leaseVersion,
          now,
        );
      if (result.changes !== 1) throw new ReceiptLeaseLostError();
    });
  }

  private taskId(caseId: string, locator: string): string {
    return `receipt:${createHmac("sha256", this.encryptionKey)
      .update(caseId)
      .update("\0")
      .update(locator)
      .digest("hex")}`;
  }

  private find(taskId: string): TaskRow | undefined {
    return this.database
      .prepare("SELECT * FROM receipt_recovery_tasks WHERE task_id = ?")
      .get(taskId) as TaskRow | undefined;
  }

  private requireRow(taskId: string): TaskRow {
    const row = this.find(taskId);
    if (!row) throw new Error("receipt task was not found");
    return row;
  }

  private findBookingCase(caseId: string): BookingCaseRow | undefined {
    return this.database
      .prepare(`
        SELECT payload, revision, submit_count, submit_dispatched_at, submit_run_id
        FROM booking_cases WHERE case_key = ?
      `)
      .get(leaseStorageKey(caseId)) as BookingCaseRow | undefined;
  }

  private decodeBookingCase(
    row: BookingCaseRow,
    caseId: string,
    stateKey: Buffer,
  ): BookingCase {
    try {
      const bookingCase = decryptJsonValue<BookingCase>(
        stateKey,
        JSON.parse(row.payload) as EncryptedEnvelope,
        bookingCaseAdditionalData(caseId),
      );
      if (
        bookingCase.caseId !== caseId ||
        bookingCase.revision !== row.revision ||
        bookingCase.submission?.count !== row.submit_count ||
        bookingCase.submission.dispatchedAt !== row.submit_dispatched_at ||
        bookingCase.submission.dispatchedByRunId !== row.submit_run_id
      ) {
        throw new ReceiptTaskIntegrityError();
      }
      return bookingCase;
    } catch (error) {
      if (error instanceof ReceiptTaskIntegrityError) throw error;
      throw new ReceiptTaskIntegrityError();
    }
  }

  private assertFenceRow(fence: ReceiptTaskFence, now: number): TaskRow {
    validateFence(fence);
    const row = this.find(fence.taskId);
    if (
      !row ||
      row.released !== 0 ||
      row.task_run_id !== fence.taskRunId ||
      row.worker_id !== fence.workerId ||
      row.lease_version !== fence.leaseVersion ||
      row.expires_at === null ||
      row.expires_at <= now
    ) {
      throw new ReceiptLeaseLostError();
    }
    return row;
  }

  private decodePayload(row: TaskRow): ReceiptTaskPayload {
    try {
      const payload = decryptJsonValue<ReceiptTaskPayload>(
        this.encryptionKey,
        JSON.parse(row.payload) as EncryptedEnvelope,
        taskAdditionalData(row.task_id),
      );
      requireIdentifier(payload.caseId, "caseId");
      requireIdentifier(payload.locator, "locator");
      requireIdentifier(payload.destination, "destination");
      return payload;
    } catch (error) {
      if (error instanceof ReceiptTaskIntegrityError) throw error;
      throw new ReceiptTaskIntegrityError();
    }
  }

  private snapshot(row: TaskRow): ReceiptTaskSnapshot {
    if (!DURABLE_RECEIPT_STATUSES.has(row.status)) {
      throw new ReceiptTaskIntegrityError();
    }
    return {
      taskId: row.task_id,
      status: row.status as ReceiptTaskSnapshot["status"],
      leaseVersion: row.lease_version,
      artifactSha256: row.artifact_sha256,
      artifactByteLength: row.artifact_byte_length,
    };
  }

  private lease(row: TaskRow): ReceiptTaskLease {
    if (
      row.task_run_id === null ||
      row.worker_id === null ||
      row.acquired_at === null ||
      row.heartbeat_at === null ||
      row.expires_at === null ||
      row.lease_version <= 0 ||
      row.released !== 0
    ) {
      throw new ReceiptTaskIntegrityError();
    }
    return {
      taskId: row.task_id,
      taskRunId: row.task_run_id,
      workerId: row.worker_id,
      leaseVersion: row.lease_version,
      acquiredAt: row.acquired_at,
      heartbeatAt: row.heartbeat_at,
      expiresAt: row.expires_at,
    };
  }

  private transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

function taskAdditionalData(taskId: string): string {
  return `cita-huellas:receipt-task:v1:${taskId}`;
}

function verifiedPublishedPdfMetadata(
  receiptRef: string,
): ReceiptArtifactMetadata {
  let bytes: Buffer;
  try {
    if (!receiptRef.startsWith("file:")) throw new Error();
    bytes = readFileSync(fileURLToPath(receiptRef));
  } catch {
    throw new ReceiptTaskIntegrityError();
  }
  if (
    bytes.length < 10 ||
    !bytes.subarray(0, 5).equals(Buffer.from("%PDF-", "ascii")) ||
    !bytes
      .subarray(Math.max(0, bytes.length - 128))
      .toString("ascii")
      .includes("%%EOF")
  ) {
    throw new ReceiptTaskIntegrityError();
  }
  return {
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    byteLength: bytes.length,
  };
}

function validateAcquire(input: AcquireReceiptTaskInput): void {
  requireIdentifier(input.taskId, "taskId");
  requireIdentifier(input.taskRunId, "taskRunId");
  requireIdentifier(input.workerId, "workerId");
  validateNow(input.now);
  validateTtl(input.ttlMs);
}

function validateFence(fence: ReceiptTaskFence): void {
  requireIdentifier(fence.taskId, "taskId");
  requireIdentifier(fence.taskRunId, "taskRunId");
  requireIdentifier(fence.workerId, "workerId");
  if (!Number.isSafeInteger(fence.leaseVersion) || fence.leaseVersion <= 0) {
    throw new TypeError("receipt lease version must be a positive safe integer");
  }
}

function validateMetadata(metadata: ReceiptArtifactMetadata): void {
  if (!/^sha256:[0-9a-f]{64}$/.test(metadata.sha256)) {
    throw new TypeError("receipt artifact hash is invalid");
  }
  if (!Number.isSafeInteger(metadata.byteLength) || metadata.byteLength <= 0) {
    throw new TypeError("receipt artifact length is invalid");
  }
}

function validatePersistBookingCaseReceipt(
  input: PersistBookingCaseReceiptInput,
): void {
  validateFence(input.fence);
  validateNow(input.now);
  if (
    input.status !== ReceiptStatus.SAVED &&
    input.status !== ReceiptStatus.RETRY_REQUIRED
  ) {
    throw new TypeError("receipt persistence status is invalid");
  }
  if (input.receiptRef !== null && typeof input.receiptRef !== "string") {
    throw new TypeError("receipt persistence reference is invalid");
  }
  const publishedHash = input.publishedPdfSha256;
  const publishedLength = input.publishedPdfByteLength;
  if (
    (publishedHash === null || publishedHash === undefined) !==
      (publishedLength === null || publishedLength === undefined)
  ) {
    throw new TypeError("published PDF metadata is incomplete");
  }
  if (publishedHash !== null && publishedHash !== undefined) {
    validateMetadata({
      sha256: publishedHash,
      byteLength: publishedLength!,
    });
  }
  if (
    typeof input.updatedAt !== "string" ||
    Number.isNaN(Date.parse(input.updatedAt))
  ) {
    throw new TypeError("receipt persistence timestamp is invalid");
  }
}

function validateNow(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new TypeError("receipt task clock must be a non-negative safe integer");
  }
}

function validateTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new TypeError("receipt lease TTL must be a positive safe integer");
  }
}

function requireIdentifier(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
}
