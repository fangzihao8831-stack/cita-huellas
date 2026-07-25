import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
  type BookingCase,
} from "../domain/index.js";
import {
  decryptJsonValue,
  encryptJsonValue,
  type EncryptedEnvelope,
} from "../security/encrypted-json-store.js";

export const DISCORD_BOOKING_EVENT_KIND = "BOOKING_CONFIRMED" as const;

export interface DiscordBookingNotification {
  readonly notificationId: string;
  readonly receiptTaskId: string;
  readonly fullName: string;
  readonly procedure: string;
  readonly office: string;
  readonly appointmentDate: string;
  readonly appointmentTime: string;
  readonly locator: string;
  readonly pdfUri: string;
  readonly pdfSha256: string;
  readonly pdfByteLength: number;
}

export interface DiscordOutboxClaim {
  readonly notification: DiscordBookingNotification;
  readonly workerId: string;
  readonly leaseVersion: number;
  readonly attempts: number;
}

export interface EnqueueDiscordBookingNotificationInput {
  readonly database: DatabaseSync;
  readonly encryptionKey: Buffer;
  readonly bookingCase: BookingCase;
  readonly receiptTaskId: string;
  readonly receiptLocator: string;
  readonly receiptRef: string;
  readonly artifactSha256: string;
  readonly artifactByteLength: number;
  readonly now: number;
}

type OutboxStatus = "PENDING" | "SENDING" | "SENT" | "PERMANENT_FAILURE";

interface StoredNotification extends DiscordBookingNotification {}

interface OutboxRow {
  readonly notification_id: string;
  readonly event_kind: typeof DISCORD_BOOKING_EVENT_KIND;
  readonly receipt_task_id: string;
  readonly payload: string;
  readonly artifact_sha256: string;
  readonly artifact_byte_length: number;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly next_attempt_at: number;
  readonly worker_id: string | null;
  readonly lease_version: number;
  readonly lease_expires_at: number | null;
}

export interface SqliteDiscordOutboxOptions {
  readonly workspaceRoot: string;
  readonly claimTtlMs?: number;
  readonly workerIdFactory?: () => string;
}

const DEFAULT_CLAIM_TTL_MS = 60_000;

export function ensureDiscordNotificationOutboxSchema(
  database: DatabaseSync,
): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS discord_notification_outbox (
      notification_id TEXT PRIMARY KEY,
      event_kind TEXT NOT NULL CHECK (event_kind = 'BOOKING_CONFIRMED'),
      receipt_task_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      artifact_sha256 TEXT NOT NULL,
      artifact_byte_length INTEGER NOT NULL CHECK (artifact_byte_length > 0),
      status TEXT NOT NULL CHECK (
        status IN ('PENDING', 'SENDING', 'SENT', 'PERMANENT_FAILURE')
      ),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_attempt_at INTEGER NOT NULL,
      worker_id TEXT,
      lease_version INTEGER NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
      lease_expires_at INTEGER,
      remote_message_id TEXT,
      last_error_code TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      sent_at INTEGER,
      UNIQUE(event_kind, receipt_task_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS discord_notification_due
      ON discord_notification_outbox(status, next_attempt_at, lease_expires_at);
  `);
}

/**
 * Must be called from the receipt store's existing BEGIN IMMEDIATE transaction.
 * The caller has already verified and published the PDF and is about to commit
 * the same BookingCase receipt as SAVED.
 */
export function enqueueDiscordBookingNotificationInTransaction(
  input: EnqueueDiscordBookingNotificationInput,
): string | null {
  validateKey(input.encryptionKey);
  validateNow(input.now);
  const bookingCase = input.bookingCase;
  if (!isDiscordBookingNotificationEligible(
    bookingCase,
    input.receiptLocator,
    input.receiptRef,
  )) {
    return null;
  }
  const receiptTaskId = requireIdentifier(input.receiptTaskId, "receiptTaskId");
  const receiptRef = requireIdentifier(input.receiptRef, "receiptRef");
  if (!receiptRef.startsWith("file:")) {
    throw new Error("Discord booking receipt must be a file URI");
  }
  const artifactSha256 = requireSha256(input.artifactSha256);
  const artifactByteLength = positiveInteger(
    input.artifactByteLength,
    "artifactByteLength",
  );
  const notificationId = createHmac("sha256", input.encryptionKey)
    .update(`discord:booked:v1\u0000${receiptTaskId}`, "utf8")
    .digest("hex");
  const notification: StoredNotification = {
    notificationId,
    receiptTaskId,
    fullName: requireIdentifier(bookingCase.fullName, "fullName"),
    procedure: requireIdentifier(
      bookingCase.confirmation!.procedure ?? bookingCase.procedure,
      "procedure",
    ),
    office: requireIdentifier(
      bookingCase.confirmation!.office ??
        bookingCase.acceptableOffices[0] ??
        bookingCase.provincePreference,
      "office",
    ),
    appointmentDate:
      bookingCase.confirmation!.appointmentDate ??
      bookingCase.confirmation!.appointmentAt?.slice(0, 10) ??
      "未提供",
    appointmentTime:
      bookingCase.confirmation!.appointmentTime ??
      appointmentTime(bookingCase.confirmation!.appointmentAt),
    locator: requireIdentifier(
      bookingCase.confirmation!.confirmationId,
      "confirmationId",
    ),
    pdfUri: receiptRef,
    pdfSha256: artifactSha256,
    pdfByteLength: artifactByteLength,
  };
  const payload = JSON.stringify(
    encryptJsonValue(
      input.encryptionKey,
      notification,
      notificationAdditionalData(notificationId),
    ),
  );
  input.database
    .prepare(`
      INSERT INTO discord_notification_outbox(
        notification_id, event_kind, receipt_task_id, payload,
        artifact_sha256, artifact_byte_length, status, attempts,
        next_attempt_at, worker_id, lease_version, lease_expires_at,
        remote_message_id, last_error_code, created_at, updated_at, sent_at
      ) VALUES (
        ?, 'BOOKING_CONFIRMED', ?, ?, ?, ?, 'PENDING', 0,
        ?, NULL, 0, NULL, NULL, NULL, ?, ?, NULL
      )
      ON CONFLICT(event_kind, receipt_task_id) DO UPDATE SET
        payload = excluded.payload,
        artifact_sha256 = excluded.artifact_sha256,
        artifact_byte_length = excluded.artifact_byte_length,
        status = CASE
          WHEN discord_notification_outbox.artifact_sha256 <> excluded.artifact_sha256
            OR discord_notification_outbox.artifact_byte_length <> excluded.artifact_byte_length
          THEN 'PENDING'
          ELSE discord_notification_outbox.status
        END,
        next_attempt_at = CASE
          WHEN discord_notification_outbox.artifact_sha256 <> excluded.artifact_sha256
            OR discord_notification_outbox.artifact_byte_length <> excluded.artifact_byte_length
          THEN excluded.next_attempt_at
          ELSE discord_notification_outbox.next_attempt_at
        END,
        worker_id = CASE
          WHEN discord_notification_outbox.artifact_sha256 <> excluded.artifact_sha256
            OR discord_notification_outbox.artifact_byte_length <> excluded.artifact_byte_length
          THEN NULL
          ELSE discord_notification_outbox.worker_id
        END,
        lease_version = CASE
          WHEN discord_notification_outbox.artifact_sha256 <> excluded.artifact_sha256
            OR discord_notification_outbox.artifact_byte_length <> excluded.artifact_byte_length
          THEN discord_notification_outbox.lease_version + 1
          ELSE discord_notification_outbox.lease_version
        END,
        lease_expires_at = CASE
          WHEN discord_notification_outbox.artifact_sha256 <> excluded.artifact_sha256
            OR discord_notification_outbox.artifact_byte_length <> excluded.artifact_byte_length
          THEN NULL
          ELSE discord_notification_outbox.lease_expires_at
        END,
        last_error_code = CASE
          WHEN discord_notification_outbox.artifact_sha256 <> excluded.artifact_sha256
            OR discord_notification_outbox.artifact_byte_length <> excluded.artifact_byte_length
          THEN NULL
          ELSE discord_notification_outbox.last_error_code
        END,
        updated_at = excluded.updated_at
      WHERE discord_notification_outbox.status = 'PENDING'
        OR (
          discord_notification_outbox.status IN ('SENDING', 'PERMANENT_FAILURE')
          AND (
            discord_notification_outbox.artifact_sha256 <> excluded.artifact_sha256
            OR discord_notification_outbox.artifact_byte_length <> excluded.artifact_byte_length
          )
        )
    `)
    .run(
      notificationId,
      receiptTaskId,
      payload,
      artifactSha256,
      artifactByteLength,
      input.now,
      input.now,
      input.now,
    );
  return notificationId;
}

export function isDiscordBookingNotificationEligible(
  bookingCase: BookingCase,
  receiptLocator: string,
  receiptRef: string,
): boolean {
  return (
    bookingCase.status !== BookingCaseStatus.CONFIRMED ||
    bookingCase.appointmentIntent !== AppointmentIntent.CREATE_NEW ||
    bookingCase.submission.count !== 1 ||
    bookingCase.submission.dispatchedByRunId === null ||
    bookingCase.confirmation === null ||
    bookingCase.confirmation.source !== ConfirmationSource.CREATED_BY_THIS_ATTEMPT ||
    bookingCase.confirmation.confirmationId !== receiptLocator ||
    bookingCase.receipt.status !== ReceiptStatus.SAVED ||
    bookingCase.receipt.receiptRef !== receiptRef
  ) === false;
}

export class SqliteDiscordOutbox {
  readonly #database: DatabaseSync;
  readonly #key: Buffer;
  readonly #pdfRoot: string;
  readonly #claimTtlMs: number;
  readonly #workerIdFactory: () => string;

  public constructor(
    path: string,
    encryptionKey: Buffer,
    options: SqliteDiscordOutboxOptions,
  ) {
    validateKey(encryptionKey);
    this.#key = Buffer.from(encryptionKey);
    this.#pdfRoot = resolve(options.workspaceRoot, "output", "pdf");
    this.#claimTtlMs = positiveInteger(
      options.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS,
      "claimTtlMs",
    );
    this.#workerIdFactory = options.workerIdFactory ?? randomUUID;
    this.#database = new DatabaseSync(path);
    this.#database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    ensureDiscordNotificationOutboxSchema(this.#database);
  }

  public close(): void {
    this.#key.fill(0);
    this.#database.close();
  }

  public claimDue(now: number): DiscordOutboxClaim | null {
    validateNow(now);
    return this.#transaction(() => {
      const rows = this.#database
        .prepare(`
          SELECT notification_id, event_kind, receipt_task_id, payload,
                 artifact_sha256, artifact_byte_length, status, attempts,
                 next_attempt_at, worker_id, lease_version, lease_expires_at
          FROM discord_notification_outbox
          WHERE (
            status = 'PENDING' AND next_attempt_at <= ?
          ) OR (
            status = 'SENDING' AND lease_expires_at <= ?
          )
          ORDER BY next_attempt_at, created_at, notification_id
        `)
        .all(now, now) as unknown as OutboxRow[];
      for (const row of rows) {
        let notification: DiscordBookingNotification;
        try {
          notification = this.#decode(row);
        } catch {
          // A damaged row must not block later valid notifications. It remains
          // untouched because the same symptom can also mean a wrong key.
          continue;
        }
        const workerId = requireIdentifier(this.#workerIdFactory(), "workerId");
        const leaseVersion = row.lease_version + 1;
        const result = this.#database
          .prepare(`
            UPDATE discord_notification_outbox
            SET status = 'SENDING', attempts = attempts + 1,
                worker_id = ?, lease_version = ?, lease_expires_at = ?,
                updated_at = ?
            WHERE notification_id = ? AND lease_version = ?
              AND (
                (status = 'PENDING' AND next_attempt_at <= ?)
                OR (status = 'SENDING' AND lease_expires_at <= ?)
              )
          `)
          .run(
            workerId,
            leaseVersion,
            now + this.#claimTtlMs,
            now,
            row.notification_id,
            row.lease_version,
            now,
            now,
          );
        if (result.changes !== 1) continue;
        return {
          notification,
          workerId,
          leaseVersion,
          attempts: row.attempts + 1,
        };
      }
      return null;
    });
  }

  public markSent(
    claim: DiscordOutboxClaim,
    now: number,
    remoteMessageId: string | null = null,
  ): void {
    validateNow(now);
    if (remoteMessageId !== null) {
      requireIdentifier(remoteMessageId, "remoteMessageId");
    }
    const result = this.#database
      .prepare(`
        UPDATE discord_notification_outbox
        SET status = 'SENT', remote_message_id = ?, sent_at = ?,
            worker_id = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE notification_id = ? AND status = 'SENDING'
          AND worker_id = ? AND lease_version = ?
      `)
      .run(
        remoteMessageId,
        now,
        now,
        claim.notification.notificationId,
        claim.workerId,
        claim.leaseVersion,
      );
    if (result.changes !== 1) throw new Error("Discord outbox lease was lost");
  }

  public releaseForRetry(
    claim: DiscordOutboxClaim,
    now: number,
    delayMs: number,
    errorCode: string,
  ): void {
    validateNow(now);
    const delay = nonNegativeInteger(delayMs, "delayMs");
    const normalizedCode = safeErrorCode(errorCode);
    const result = this.#database
      .prepare(`
        UPDATE discord_notification_outbox
        SET status = 'PENDING', next_attempt_at = ?, worker_id = NULL,
            lease_expires_at = NULL, last_error_code = ?, updated_at = ?
        WHERE notification_id = ? AND status = 'SENDING'
          AND worker_id = ? AND lease_version = ?
      `)
      .run(
        now + delay,
        normalizedCode,
        now,
        claim.notification.notificationId,
        claim.workerId,
        claim.leaseVersion,
      );
    if (result.changes !== 1) throw new Error("Discord outbox lease was lost");
  }

  public markPermanentFailure(
    claim: DiscordOutboxClaim,
    now: number,
    errorCode: string,
  ): void {
    validateNow(now);
    const result = this.#database
      .prepare(`
        UPDATE discord_notification_outbox
        SET status = 'PERMANENT_FAILURE', worker_id = NULL,
            lease_expires_at = NULL, last_error_code = ?, updated_at = ?
        WHERE notification_id = ? AND status = 'SENDING'
          AND worker_id = ? AND lease_version = ?
      `)
      .run(
        safeErrorCode(errorCode),
        now,
        claim.notification.notificationId,
        claim.workerId,
        claim.leaseVersion,
      );
    if (result.changes !== 1) throw new Error("Discord outbox lease was lost");
  }

  public counts(): Readonly<Record<OutboxStatus, number>> {
    const rows = this.#database
      .prepare(`
        SELECT status, COUNT(*) AS count
        FROM discord_notification_outbox
        GROUP BY status
      `)
      .all() as unknown as Array<{ status: OutboxStatus; count: number }>;
    const count = (status: OutboxStatus) =>
      rows.find((row) => row.status === status)?.count ?? 0;
    return {
      PENDING: count("PENDING"),
      SENDING: count("SENDING"),
      SENT: count("SENT"),
      PERMANENT_FAILURE: count("PERMANENT_FAILURE"),
    };
  }

  public async readVerifiedPdf(
    notification: DiscordBookingNotification,
  ): Promise<{ readonly fileName: string; readonly bytes: Uint8Array }> {
    if (!notification.pdfUri.startsWith("file:")) {
      throw new Error("Discord receipt must be a file URI");
    }
    const path = resolve(fileURLToPath(notification.pdfUri));
    if (!isInside(path, this.#pdfRoot)) {
      throw new Error("Discord receipt is outside output/pdf");
    }
    const bytes = await readFile(path);
    if (
      bytes.length !== notification.pdfByteLength ||
      bytes.length < 10 ||
      !bytes.subarray(0, 5).equals(Buffer.from("%PDF-", "ascii")) ||
      !bytes
        .subarray(Math.max(0, bytes.length - 128))
        .toString("ascii")
        .includes("%%EOF")
    ) {
      throw new Error("Discord receipt PDF verification failed");
    }
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (digest !== notification.pdfSha256) {
      throw new Error("Discord receipt PDF verification failed");
    }
    return { fileName: safePdfFileName(basename(path)), bytes };
  }

  #decode(row: OutboxRow): DiscordBookingNotification {
    const payload = decryptJsonValue<StoredNotification>(
      this.#key,
      parseEnvelope(row.payload),
      notificationAdditionalData(row.notification_id),
    );
    if (
      !validNotification(payload) ||
      payload.notificationId !== row.notification_id ||
      payload.receiptTaskId !== row.receipt_task_id ||
      payload.pdfSha256 !== row.artifact_sha256 ||
      payload.pdfByteLength !== row.artifact_byte_length
    ) {
      throw new Error("Discord notification integrity verification failed");
    }
    return payload;
  }

  #transaction<T>(operation: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw error;
    }
  }
}

function appointmentTime(value: string | null): string {
  if (value === null) return "未提供";
  return /T(\d{2}:\d{2})/.exec(value)?.[1] ?? "未提供";
}

function validNotification(value: StoredNotification): boolean {
  if (!value || typeof value !== "object") return false;
  for (const field of [
    "notificationId",
    "receiptTaskId",
    "fullName",
    "procedure",
    "office",
    "appointmentDate",
    "appointmentTime",
    "locator",
    "pdfUri",
    "pdfSha256",
  ] as const) {
    if (typeof value[field] !== "string" || value[field].trim() === "") {
      return false;
    }
  }
  return Number.isSafeInteger(value.pdfByteLength) && value.pdfByteLength > 0;
}

function parseEnvelope(value: string): EncryptedEnvelope {
  const parsed = JSON.parse(value) as Partial<EncryptedEnvelope>;
  if (
    parsed.version !== 1 ||
    parsed.algorithm !== "aes-256-gcm" ||
    typeof parsed.iv !== "string" ||
    typeof parsed.authTag !== "string" ||
    typeof parsed.ciphertext !== "string"
  ) {
    throw new Error("Discord outbox encrypted payload is invalid");
  }
  return parsed as EncryptedEnvelope;
}

function notificationAdditionalData(notificationId: string): string {
  return `cita-huellas:discord-booking:v1:${notificationId}`;
}

function requireIdentifier(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 2_048) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function requireSha256(value: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new TypeError("artifactSha256 must be a sha256 digest");
  }
  return value;
}

function validateKey(value: Buffer): void {
  if (!Buffer.isBuffer(value) || value.length !== 32) {
    throw new TypeError("Discord outbox encryption key must be 32 bytes");
  }
}

function validateNow(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("now must be a non-negative safe integer");
  }
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function safeErrorCode(value: string): string {
  if (!/^[A-Z0-9_]{1,80}$/.test(value)) return "DISCORD_DELIVERY_ERROR";
  return value;
}

function isInside(path: string, root: string): boolean {
  const fromRoot = relative(resolve(root), resolve(path));
  return fromRoot === "" ||
    (!isAbsolute(fromRoot) && !fromRoot.startsWith(".."));
}

function safePdfFileName(value: string): string {
  if (
    value.length === 0 ||
    value.length > 255 ||
    !value.toLowerCase().endsWith(".pdf") ||
    /[\\/\u0000-\u001f\u007f]/.test(value)
  ) {
    return "cita-confirmada.pdf";
  }
  return value;
}
