import { DatabaseSync } from "node:sqlite";

import {
  BookingCaseStatus,
  ErrorKind,
  RunOutcome,
  RunStatus,
  type BookingCase,
  type BookingRun,
} from "../domain/index.js";
import { LeaseLostError, leaseStorageKey } from "../lease/index.js";
import {
  decryptJsonValue,
  encryptJsonValue,
  type EncryptedEnvelope,
} from "../security/encrypted-json-store.js";
import { bookingCaseAdditionalData } from "../storage/sqlite-booking-case-repository.js";
import { bookingRunAdditionalData } from "../storage/sqlite-booking-run-repository.js";
import type { InteractionEvent, InteractionEventStore } from "./provider.js";
import {
  assertCheckpointBinding,
  ensureInteractionSchema,
  type InteractionCheckpointRow,
  type SqliteInteractionStateOptions,
} from "./sqlite-checkpoint-store.js";

type LeaseRow = {
  run_id: string;
  worker_id: string;
  lease_version: number;
  expires_at: number;
  released: number;
};

type RunRow = {
  run_id: string;
  case_key: string;
  payload: string;
  revision: number;
  status: string;
  submit_count: number;
  submit_dispatched_at: string | null;
};

type CaseRow = {
  payload: string;
  revision: number;
  submit_count: number;
  submit_dispatched_at: string | null;
  submit_run_id: string | null;
};

export class SqliteInteractionEventStore implements InteractionEventStore {
  private readonly database: DatabaseSync;
  private readonly encryptionKey: Buffer;

  public constructor(path: string, options: SqliteInteractionStateOptions) {
    if (!Buffer.isBuffer(options?.encryptionKey) || options.encryptionKey.length !== 32) {
      throw new Error("interaction event encryption key must be 32 bytes");
    }
    this.encryptionKey = options.encryptionKey;
    this.database = new DatabaseSync(path);
    this.database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    ensureInteractionSchema(this.database);
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS consumed_interaction_events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        checkpoint_id TEXT NOT NULL,
        lease_version INTEGER NOT NULL CHECK (lease_version > 0),
        result TEXT NOT NULL CHECK (result IN ('COMPLETED','CANCELLED','TIMEOUT')),
        consumed_at TEXT NOT NULL
      ) STRICT;
    `);
  }

  public close(): void {
    this.database.close();
  }

  public async consume(event: InteractionEvent, consumedAt: Date): Promise<boolean> {
    validDate(consumedAt);
    validateEvent(event);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const replay = this.database
        .prepare("SELECT event_id FROM consumed_interaction_events WHERE event_id = ?")
        .get(event.eventId) as { event_id: string } | undefined;
      if (replay) {
        this.database.exec("COMMIT");
        return false;
      }
      const checkpoint = this.database
        .prepare("SELECT * FROM interaction_checkpoints WHERE checkpoint_id = ?")
        .get(event.checkpointId) as InteractionCheckpointRow | undefined;
      if (!checkpoint) throw new Error("interaction checkpoint was not found");
      assertCheckpointBinding(checkpoint, {
        runId: event.runId,
        workerId: event.workerId,
        checkpointId: event.checkpointId,
        leaseVersion: event.leaseVersion,
        deadlineAt: checkpoint.deadline_at,
      });
      this.assertFence(checkpoint, consumedAt.getTime());
      if (checkpoint.state !== "WAITING") {
        throw new Error("interaction checkpoint has already been consumed");
      }
      if (
        consumedAt.getTime() >= Date.parse(checkpoint.deadline_at) &&
        event.result !== "TIMEOUT"
      ) {
        throw new Error("interaction event missed the checkpoint deadline");
      }
      const runRow = this.requireRun(event.runId);
      const run = this.decodeRun(runRow);
      if (
        leaseStorageKey(run.bookingCaseId) !== checkpoint.case_key ||
        run.status !== RunStatus.WAITING_INTERACTION ||
        run.submitCount !== 0 ||
        run.submitStartedAt !== null ||
        run.submitDispatchedAt !== null ||
        run.confirmation !== null
      ) {
        throw new Error("run is not waiting for the exact interaction checkpoint");
      }
      const caseRow = this.requireCase(checkpoint.case_key);
      const bookingCase = this.decodeCase(caseRow, run.bookingCaseId);
      if (
        bookingCase.submission.count !== 0 ||
        bookingCase.submission.dispatchedAt !== null ||
        bookingCase.submission.dispatchedByRunId !== null ||
        bookingCase.confirmation !== null
      ) {
        throw new Error("interaction event cannot overwrite submitted case state");
      }
      const atIso = consumedAt.toISOString();
      const nextRun: BookingRun = event.result === "COMPLETED"
        ? {
            ...structuredClone(run),
            status: RunStatus.RUNNING,
            outcome: null,
            errorKind: null,
            updatedAt: atIso,
            revision: runRow.revision + 1,
          }
        : {
            ...structuredClone(run),
            status: RunStatus.TERMINATED,
            outcome: RunOutcome.ACTION_REQUIRED,
            errorKind: ErrorKind.INTERACTION_REQUIRED,
            updatedAt: atIso,
            revision: runRow.revision + 1,
          };

      this.database
        .prepare(`
          INSERT INTO consumed_interaction_events(
            event_id, run_id, worker_id, checkpoint_id, lease_version, result, consumed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          event.eventId,
          event.runId,
          event.workerId,
          event.checkpointId,
          event.leaseVersion,
          event.result,
          atIso,
        );
      const checkpointUpdate = this.database
        .prepare(`
          UPDATE interaction_checkpoints SET state = ?, updated_at = ?
          WHERE checkpoint_id = ? AND state = 'WAITING'
        `)
        .run(event.result, consumedAt.getTime(), event.checkpointId);
      if (checkpointUpdate.changes !== 1) {
        throw new Error("interaction checkpoint consume raced with another result");
      }
      this.writeRun(nextRun);
      if (event.result !== "COMPLETED") {
        this.writeCase({
          ...structuredClone(bookingCase),
          status: BookingCaseStatus.ACTION_REQUIRED,
          nextRunAt: null,
          updatedAt: atIso,
          revision: caseRow.revision + 1,
        });
      }
      this.database.exec("COMMIT");
      return true;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private assertFence(checkpoint: InteractionCheckpointRow, now: number): void {
    const row = this.database
      .prepare(`
        SELECT run_id, worker_id, lease_version, expires_at, released
        FROM case_leases WHERE case_key = ?
      `)
      .get(checkpoint.case_key) as LeaseRow | undefined;
    if (
      !row ||
      row.released !== 0 ||
      row.run_id !== checkpoint.run_id ||
      row.worker_id !== checkpoint.worker_id ||
      row.lease_version !== checkpoint.lease_version ||
      row.expires_at <= now
    ) {
      throw new LeaseLostError(
        "interaction event does not match the active checkpoint lease fence",
      );
    }
  }

  private requireRun(runId: string): RunRow {
    const row = this.database
      .prepare(`
        SELECT run_id, case_key, payload, revision, status, submit_count, submit_dispatched_at
        FROM booking_runs WHERE run_id = ?
      `)
      .get(runId) as RunRow | undefined;
    if (!row) throw new Error("interaction run was not found");
    return row;
  }

  private requireCase(caseKey: string): CaseRow {
    const row = this.database
      .prepare(`
        SELECT payload, revision, submit_count, submit_dispatched_at, submit_run_id
        FROM booking_cases WHERE case_key = ?
      `)
      .get(caseKey) as CaseRow | undefined;
    if (!row) throw new Error("interaction booking case was not found");
    return row;
  }

  private decodeRun(row: RunRow): BookingRun {
    const run = decryptJsonValue<BookingRun>(
      this.encryptionKey,
      JSON.parse(row.payload) as EncryptedEnvelope,
      bookingRunAdditionalData(row.run_id, row.case_key),
    );
    if (
      run.id !== row.run_id ||
      leaseStorageKey(run.bookingCaseId) !== row.case_key ||
      run.revision !== row.revision ||
      run.status !== row.status ||
      run.submitCount !== row.submit_count ||
      run.submitDispatchedAt !== row.submit_dispatched_at
    ) throw new Error("stored booking run integrity check failed");
    return run;
  }

  private decodeCase(row: CaseRow, caseId: string): BookingCase {
    const bookingCase = decryptJsonValue<BookingCase>(
      this.encryptionKey,
      JSON.parse(row.payload) as EncryptedEnvelope,
      bookingCaseAdditionalData(caseId),
    );
    if (
      bookingCase.caseId !== caseId ||
      bookingCase.revision !== row.revision ||
      bookingCase.submission.count !== row.submit_count ||
      bookingCase.submission.dispatchedAt !== row.submit_dispatched_at ||
      bookingCase.submission.dispatchedByRunId !== row.submit_run_id
    ) throw new Error("stored booking case integrity check failed");
    return bookingCase;
  }

  private writeRun(run: BookingRun): void {
    const caseKey = leaseStorageKey(run.bookingCaseId);
    const result = this.database
      .prepare(`
        UPDATE booking_runs SET payload = ?, revision = ?, status = ?,
          submit_count = ?, submit_dispatched_at = ? WHERE run_id = ?
      `)
      .run(
        JSON.stringify(
          encryptJsonValue(
            this.encryptionKey,
            run,
            bookingRunAdditionalData(run.id, caseKey),
          ),
        ),
        run.revision,
        run.status,
        run.submitCount,
        run.submitDispatchedAt,
        run.id,
      );
    if (result.changes !== 1) throw new Error("interaction run update failed");
  }

  private writeCase(bookingCase: BookingCase): void {
    const result = this.database
      .prepare(`
        UPDATE booking_cases SET payload = ?, revision = ?, submit_count = ?,
          submit_dispatched_at = ?, submit_run_id = ? WHERE case_key = ?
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
    if (result.changes !== 1) throw new Error("interaction case update failed");
  }
}

function validDate(value: Date): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("consumedAt must be a valid Date");
  }
}

function validateEvent(event: InteractionEvent): void {
  if (!event || typeof event !== "object") {
    throw new TypeError("interaction event must be an object");
  }
  for (const [field, value] of [
    ["eventId", event.eventId],
    ["runId", event.runId],
    ["workerId", event.workerId],
    ["checkpointId", event.checkpointId],
  ] as const) {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new TypeError(`${field} must be a non-empty string`);
    }
  }
  if (!Number.isSafeInteger(event.leaseVersion) || event.leaseVersion <= 0) {
    throw new TypeError("leaseVersion must be a positive safe integer");
  }
  if (!("COMPLETED" === event.result || "CANCELLED" === event.result || "TIMEOUT" === event.result)) {
    throw new TypeError("interaction result is invalid");
  }
}
