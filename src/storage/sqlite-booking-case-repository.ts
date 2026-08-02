import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import {
  createAuthorizationRecord,
  reserveFinalSubmission,
  type AuthorizationRecord,
  type BookingCase,
} from "../domain/index.js";
import { LeaseLostError, leaseStorageKey } from "../lease/index.js";
import type { FencingToken } from "../lease/index.js";
import {
  decryptJsonValue,
  encryptJsonValue,
  type EncryptedEnvelope,
} from "../security/encrypted-json-store.js";
import {
  AuthorizationVerifier,
  type AuthorizationFailureReason,
} from "../security/authorization-verifier.js";
import {
  BookingCaseAlreadyExistsError,
  BookingCaseNotFoundError,
  RevisionConflictError,
  SubmissionInvariantError,
} from "./errors.js";
import type { BookingCaseRepository } from "./types.js";

type CaseRow = {
  payload: string;
  revision: number;
  submit_count: number;
  submit_dispatched_at: string | null;
  submit_run_id: string | null;
};

type FenceRow = {
  run_id: string;
  worker_id: string;
  lease_version: number;
  expires_at: number;
  released: number;
};

export class FinalSubmitAuthorizationError extends Error {
  constructor(readonly reason: AuthorizationFailureReason) {
    super(`final submit authorization failed: ${reason}`);
    this.name = "FinalSubmitAuthorizationError";
  }
}

export class StoredBookingCaseIntegrityError extends Error {
  constructor(
    message = "stored booking case integrity check failed",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "StoredBookingCaseIntegrityError";
  }
}

export class PersistentBookingCaseContractMismatchError extends Error {
  public constructor() {
    super("persistent booking case contract does not match live input");
    this.name = "PersistentBookingCaseContractMismatchError";
  }
}

export class ExpiredAuthorizationRenewalError extends Error {
  public constructor(readonly reason: AuthorizationFailureReason) {
    super(`expired authorization renewal failed: ${reason}`);
    this.name = "ExpiredAuthorizationRenewalError";
  }
}

export interface SqliteBookingCaseRepositoryOptions {
  readonly readOnly?: boolean;
}

export class SqliteBookingCaseRepository implements BookingCaseRepository {
  private readonly database: DatabaseSync;
  private readonly authorizationVerifier = new AuthorizationVerifier();

  constructor(
    path: string,
    private readonly encryptionKey: Buffer,
    options: SqliteBookingCaseRepositoryOptions = {},
  ) {
    if (encryptionKey.length !== 32) throw new Error("booking case encryption key must be 32 bytes");
    if (options.readOnly) {
      this.database = new DatabaseSync(path, {
        readOnly: true,
        timeout: 5_000,
      });
      return;
    }
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS booking_cases (
        case_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        submit_count INTEGER NOT NULL CHECK (submit_count IN (0, 1)),
        submit_dispatched_at TEXT,
        submit_run_id TEXT
      ) STRICT;
    `);
  }

  close(): void {
    this.database.close();
  }

  async get(id: string): Promise<BookingCase | null> {
    const row = this.find(id);
    return row ? this.decode(row, id) : null;
  }

  /**
   * Imports the immutable live contract exactly once. Existing runtime state is
   * authoritative and is never reset by a stale external READY document.
   */
  async importOrLoadContract(contract: BookingCase): Promise<BookingCase> {
    return this.transaction(() => {
      const existing = this.find(contract.caseId);
      if (existing) {
        const stored = this.decode(existing, contract.caseId);
        if (!sameImmutableContract(stored, contract)) {
          throw new PersistentBookingCaseContractMismatchError();
        }
        return structuredClone(stored);
      }

      const stored = structuredClone(contract);
      this.database
        .prepare(`
          INSERT INTO booking_cases(
            case_key, payload, revision, submit_count,
            submit_dispatched_at, submit_run_id
          ) VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(
          leaseStorageKey(stored.caseId),
          JSON.stringify(
            encryptJsonValue(
              this.encryptionKey,
              stored,
              bookingCaseAdditionalData(stored.caseId),
            ),
          ),
          stored.revision,
          stored.submission.count,
          stored.submission.dispatchedAt,
          stored.submission.dispatchedByRunId,
        );
      return structuredClone(stored);
    });
  }

  /**
   * Administrative preparation operation. It preserves all durable runtime
   * state and rotates only an authorization that is already expired.
   */
  async renewExpiredAuthorization(
    caseId: string,
    replacement: AuthorizationRecord,
    now: Date,
  ): Promise<BookingCase> {
    const nowMs = now.getTime();
    if (!Number.isFinite(nowMs)) throw new Error("INVALID_AUTHORIZATION_RENEWAL_TIME");
    const normalizedReplacement = createAuthorizationRecord(replacement);
    return this.transaction(() => {
      const row = this.find(caseId);
      if (!row) throw new BookingCaseNotFoundError(caseId);
      const current = this.decode(row, caseId);
      const currentVerification = this.authorizationVerifier.verify(current, now);
      if (currentVerification.valid) return structuredClone(current);
      if (currentVerification.reason !== "EXPIRED") {
        throw new ExpiredAuthorizationRenewalError(currentVerification.reason);
      }
      const renewed: BookingCase = {
        ...structuredClone(current),
        authorizationRecord: normalizedReplacement,
        revision: row.revision + 1,
        updatedAt: now.toISOString(),
      };
      const replacementVerification = this.authorizationVerifier.verify(renewed, now);
      if (!replacementVerification.valid) {
        throw new ExpiredAuthorizationRenewalError(replacementVerification.reason);
      }
      this.write(renewed);
      return structuredClone(renewed);
    });
  }

  async insert(
    bookingCase: BookingCase,
    fence: FencingToken,
    now: number,
  ): Promise<void> {
    this.transaction(() => {
      this.assertFence(bookingCase.caseId, fence, now);
      if (this.find(bookingCase.caseId)) {
        throw new BookingCaseAlreadyExistsError(bookingCase.caseId);
      }
      const stored = structuredClone(bookingCase);
      stored.revision = 0;
      this.database
        .prepare(`
          INSERT INTO booking_cases(case_key, payload, revision, submit_count, submit_dispatched_at, submit_run_id)
          VALUES (?, ?, 0, ?, ?, ?)
        `)
        .run(
          leaseStorageKey(stored.caseId),
          JSON.stringify(
            encryptJsonValue(
              this.encryptionKey,
              stored,
              bookingCaseAdditionalData(stored.caseId),
            ),
          ),
          stored.submission.count,
          stored.submission.dispatchedAt,
          stored.submission.dispatchedByRunId,
        );
    });
  }

  async save(
    bookingCase: BookingCase,
    expectedRevision: number,
    fence: FencingToken,
    now: number,
  ): Promise<BookingCase> {
    return this.transaction(() => {
      this.assertFence(bookingCase.caseId, fence, now);
      const row = this.find(bookingCase.caseId);
      if (!row) throw new BookingCaseNotFoundError(bookingCase.caseId);
      this.decode(row, bookingCase.caseId);
      if (row.revision !== expectedRevision) {
        throw new RevisionConflictError(bookingCase.caseId, expectedRevision, row.revision);
      }
      if (
        row.submit_count !== bookingCase.submission.count ||
        row.submit_dispatched_at !== bookingCase.submission.dispatchedAt ||
        row.submit_run_id !== bookingCase.submission.dispatchedByRunId
      ) {
        throw new SubmissionInvariantError();
      }
      const stored = structuredClone(bookingCase);
      stored.revision = row.revision + 1;
      this.write(stored);
      return structuredClone(stored);
    });
  }

  async reserveFinalSubmit(
    bookingCaseId: string,
    fence: FencingToken,
    dispatchedAt: string,
    now: number,
  ): Promise<BookingCase> {
    return this.transaction(() => {
      this.assertFence(bookingCaseId, fence, now);
      const row = this.find(bookingCaseId);
      if (!row) throw new BookingCaseNotFoundError(bookingCaseId);
      const current = this.decode(row, bookingCaseId);
      const verification = this.authorizationVerifier.verify(current, new Date(now));
      if (!verification.valid) {
        throw new FinalSubmitAuthorizationError(verification.reason);
      }
      const reserved = reserveFinalSubmission(current, fence.runId, dispatchedAt);
      reserved.revision = row.revision + 1;
      this.write(reserved);
      return structuredClone(reserved);
    });
  }

  private find(caseId: string): CaseRow | undefined {
    return this.database
      .prepare(
        "SELECT payload, revision, submit_count, submit_dispatched_at, submit_run_id FROM booking_cases WHERE case_key = ?",
      )
      .get(leaseStorageKey(caseId)) as CaseRow | undefined;
  }

  private decode(row: CaseRow, expectedCaseId: string): BookingCase {
    let bookingCase: BookingCase;
    try {
      bookingCase = decryptJsonValue<BookingCase>(
        this.encryptionKey,
        JSON.parse(row.payload) as EncryptedEnvelope,
        bookingCaseAdditionalData(expectedCaseId),
      );
    } catch (cause) {
      throw new StoredBookingCaseIntegrityError(undefined, { cause });
    }
    if (
      bookingCase.caseId !== expectedCaseId ||
      bookingCase.revision !== row.revision ||
      bookingCase.submission?.count !== row.submit_count ||
      bookingCase.submission.dispatchedAt !== row.submit_dispatched_at ||
      bookingCase.submission.dispatchedByRunId !== row.submit_run_id
    ) {
      throw new StoredBookingCaseIntegrityError();
    }
    return bookingCase;
  }

  private write(bookingCase: BookingCase): void {
    const result = this.database
      .prepare(`
        UPDATE booking_cases
        SET payload = ?, revision = ?, submit_count = ?, submit_dispatched_at = ?, submit_run_id = ?
        WHERE case_key = ?
      `)
      .run(
        JSON.stringify(
          encryptJsonValue(
            this.encryptionKey,
            bookingCase,
            bookingCaseAdditionalData(bookingCase.caseId),
          ),
        ),
        bookingCase.revision,
        bookingCase.submission.count,
        bookingCase.submission.dispatchedAt,
        bookingCase.submission.dispatchedByRunId,
        leaseStorageKey(bookingCase.caseId),
      );
    if (result.changes !== 1) throw new BookingCaseNotFoundError(bookingCase.caseId);
  }

  private assertFence(caseId: string, fence: FencingToken, now: number): void {
    if (fence.bookingCaseId !== caseId) throw new LeaseLostError("fence belongs to another case");
    const row = this.database
      .prepare(
        "SELECT run_id, worker_id, lease_version, expires_at, released FROM case_leases WHERE case_key = ?",
      )
      .get(leaseStorageKey(caseId)) as FenceRow | undefined;
    if (
      !row ||
      row.released !== 0 ||
      row.run_id !== fence.runId ||
      row.worker_id !== fence.workerId ||
      row.lease_version !== fence.leaseVersion ||
      row.expires_at <= now
    ) {
      throw new LeaseLostError("stale or expired lease fence");
    }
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

export function bookingCaseAdditionalData(caseId: string): string {
  return `cita-huellas:booking-case:v1:${leaseStorageKey(caseId)}`;
}

function immutableContract(bookingCase: BookingCase): object {
  return {
    caseId: bookingCase.caseId,
    documentType: bookingCase.documentType,
    documentNumber: bookingCase.documentNumber,
    fullName: bookingCase.fullName,
    nationality: bookingCase.nationality,
    phone: bookingCase.phone,
    email: bookingCase.email,
    provincePreference: bookingCase.provincePreference,
    procedure: bookingCase.procedure,
    acceptableOffices: bookingCase.acceptableOffices,
    acceptableDates: bookingCase.acceptableDates,
    acceptableTimeRanges: bookingCase.acceptableTimeRanges,
    appointmentIntent: bookingCase.appointmentIntent,
    existingAppointmentLocator: bookingCase.existingAppointmentLocator,
    authorizationRecord: bookingCase.authorizationRecord,
    createdAt: bookingCase.createdAt,
  };
}

function sameImmutableContract(left: BookingCase, right: BookingCase): boolean {
  return isDeepStrictEqual(immutableContract(left), immutableContract(right));
}
