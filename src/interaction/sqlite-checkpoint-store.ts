import { DatabaseSync } from "node:sqlite";

import {
  BookingCaseStatus,
  ErrorKind,
  PageState,
  RunOutcome,
  RunStatus,
  type BookingCase,
  type BookingRun,
} from "../domain/index.js";
import { LeaseLostError, leaseStorageKey, type FencingToken } from "../lease/index.js";
import {
  decryptJsonValue,
  encryptJsonValue,
  type EncryptedEnvelope,
} from "../security/encrypted-json-store.js";
import { bookingCaseAdditionalData } from "../storage/sqlite-booking-case-repository.js";
import { bookingRunAdditionalData } from "../storage/sqlite-booking-run-repository.js";
import type { InteractionCheckpoint, InteractionResult } from "./provider.js";

export type InteractionCheckpointState =
  | "WAITING"
  | "COMPLETED"
  | "CANCELLED"
  | "TIMEOUT";

export interface PersistedInteractionCheckpoint extends InteractionCheckpoint {
  readonly pageState: PageState.INTERACTION_GATE;
  readonly state: InteractionCheckpointState;
  readonly fingerprint: string;
}

export interface CreateInteractionCheckpointInput {
  readonly fence: FencingToken;
  readonly checkpointId: string;
  readonly pageState: PageState.INTERACTION_GATE;
  readonly fingerprint: string;
  readonly deadlineAt: string;
  readonly at: string;
  readonly now: number;
}

export interface SqliteInteractionStateOptions {
  readonly encryptionKey: Buffer;
}

type FenceRow = {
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

export type InteractionCheckpointRow = {
  checkpoint_id: string;
  run_id: string;
  case_key: string;
  worker_id: string;
  lease_version: number;
  page_state: string;
  state: string;
  deadline_at: string;
  fingerprint: string;
  created_at: number;
  updated_at: number;
};

const FINGERPRINT = /^sha256:[a-f0-9]{64}$/;

export function ensureInteractionSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS interaction_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      case_key TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      lease_version INTEGER NOT NULL CHECK (lease_version > 0),
      page_state TEXT NOT NULL CHECK (page_state = 'INTERACTION_GATE'),
      state TEXT NOT NULL CHECK (state IN ('WAITING','COMPLETED','CANCELLED','TIMEOUT')),
      deadline_at TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS interaction_checkpoints_waiting_run
      ON interaction_checkpoints(run_id) WHERE state = 'WAITING';
  `);
}

export class SqliteInteractionCheckpointStore {
  private readonly database: DatabaseSync;
  private readonly encryptionKey: Buffer;

  public constructor(path: string, options: SqliteInteractionStateOptions) {
    if (!Buffer.isBuffer(options?.encryptionKey) || options.encryptionKey.length !== 32) {
      throw new Error("interaction checkpoint encryption key must be 32 bytes");
    }
    this.encryptionKey = options.encryptionKey;
    this.database = new DatabaseSync(path);
    this.database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    ensureInteractionSchema(this.database);
  }

  public close(): void {
    this.database.close();
  }

  public async create(
    input: CreateInteractionCheckpointInput,
  ): Promise<PersistedInteractionCheckpoint> {
    validateIdentifier(input.checkpointId, "checkpointId");
    if (input.pageState !== PageState.INTERACTION_GATE) {
      throw new TypeError("interaction checkpoint pageState must be INTERACTION_GATE");
    }
    if (!FINGERPRINT.test(input.fingerprint)) {
      throw new TypeError("interaction fingerprint must be a sanitized sha256 reference");
    }
    const deadlineMs = canonicalTimestamp(input.deadlineAt, "deadlineAt");
    canonicalTimestamp(input.at, "at");
    if (!Number.isFinite(input.now)) throw new TypeError("now must be finite");
    if (deadlineMs <= input.now) {
      throw new RangeError("interaction checkpoint deadline must be in the future");
    }

    return this.transaction(() => {
      const caseKey = leaseStorageKey(input.fence.bookingCaseId);
      this.assertFence(input.fence, input.now, caseKey);
      const runRow = this.requireRun(input.fence.runId);
      const run = this.decodeRun(runRow);
      if (
        run.id !== input.fence.runId ||
        run.bookingCaseId !== input.fence.bookingCaseId ||
        ![RunStatus.RUNNING, RunStatus.WAITING_INTERACTION].includes(run.status) ||
        run.submitCount !== 0 ||
        run.submitStartedAt !== null ||
        run.submitDispatchedAt !== null ||
        run.confirmation !== null
      ) {
        throw new Error("run is not eligible to wait at an interaction gate");
      }
      const existing = this.database
        .prepare(
          "SELECT * FROM interaction_checkpoints WHERE run_id = ? AND state = 'WAITING'",
        )
        .get(input.fence.runId) as InteractionCheckpointRow | undefined;
      if (existing) {
        if (
          existing.case_key === caseKey &&
          existing.worker_id === input.fence.workerId &&
          existing.lease_version === input.fence.leaseVersion &&
          existing.page_state === input.pageState &&
          existing.fingerprint === input.fingerprint &&
          existing.deadline_at === input.deadlineAt
        ) {
          if (run.status !== RunStatus.WAITING_INTERACTION) {
            this.writeRun({
              ...structuredClone(run),
              status: RunStatus.WAITING_INTERACTION,
              outcome: null,
              errorKind: null,
              updatedAt: input.at,
              revision: runRow.revision + 1,
            });
          }
          return checkpointFromRow(existing);
        }
        this.database
          .prepare(
            "UPDATE interaction_checkpoints SET state = 'CANCELLED', updated_at = ? WHERE checkpoint_id = ? AND state = 'WAITING'",
          )
          .run(input.now, existing.checkpoint_id);
      }
      this.database
        .prepare(`
          INSERT INTO interaction_checkpoints(
            checkpoint_id, run_id, case_key, worker_id, lease_version,
            page_state, state, deadline_at, fingerprint, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'WAITING', ?, ?, ?, ?)
        `)
        .run(
          input.checkpointId,
          input.fence.runId,
          caseKey,
          input.fence.workerId,
          input.fence.leaseVersion,
          input.pageState,
          input.deadlineAt,
          input.fingerprint,
          input.now,
          input.now,
        );
      if (run.status !== RunStatus.WAITING_INTERACTION) {
        const waiting: BookingRun = {
          ...structuredClone(run),
          status: RunStatus.WAITING_INTERACTION,
          outcome: null,
          errorKind: null,
          updatedAt: input.at,
          revision: runRow.revision + 1,
        };
        this.writeRun(waiting);
      }
      return {
        runId: input.fence.runId,
        workerId: input.fence.workerId,
        checkpointId: input.checkpointId,
        leaseVersion: input.fence.leaseVersion,
        deadlineAt: input.deadlineAt,
        pageState: input.pageState,
        state: "WAITING",
        fingerprint: input.fingerprint,
      };
    });
  }

  public async loadCurrent(
    fence: FencingToken,
    now: number,
  ): Promise<PersistedInteractionCheckpoint | null> {
    return this.transaction(() => {
      const caseKey = leaseStorageKey(fence.bookingCaseId);
      this.assertFence(fence, now, caseKey);
      const row = this.database
        .prepare(
          "SELECT * FROM interaction_checkpoints WHERE run_id = ? AND state = 'WAITING'",
        )
        .get(fence.runId) as InteractionCheckpointRow | undefined;
      if (!row) return null;
      if (
        row.case_key !== caseKey ||
        row.worker_id !== fence.workerId ||
        row.lease_version !== fence.leaseVersion
      ) return null;
      return checkpointFromRow(row);
    });
  }

  public async loadById(
    checkpointId: string,
    fence: FencingToken,
    now: number,
  ): Promise<PersistedInteractionCheckpoint | null> {
    validateIdentifier(checkpointId, "checkpointId");
    return this.transaction(() => {
      const caseKey = leaseStorageKey(fence.bookingCaseId);
      this.assertFence(fence, now, caseKey);
      const row = this.database
        .prepare("SELECT * FROM interaction_checkpoints WHERE checkpoint_id = ?")
        .get(checkpointId) as InteractionCheckpointRow | undefined;
      if (!row) return null;
      if (
        row.run_id !== fence.runId ||
        row.case_key !== caseKey ||
        row.worker_id !== fence.workerId ||
        row.lease_version !== fence.leaseVersion
      ) return null;
      return checkpointFromRow(row);
    });
  }

  /** Settles provider-side cancellation/timeout paths that have no event. */
  public async settle(
    checkpoint: InteractionCheckpoint,
    result: Extract<InteractionResult, "CANCELLED" | "TIMEOUT">,
    at: Date,
  ): Promise<void> {
    if (result !== "CANCELLED" && result !== "TIMEOUT") {
      throw new TypeError("only CANCELLED or TIMEOUT may be settled without an event");
    }
    validDate(at, "at");
    this.transaction(() => {
      const row = this.requireCheckpoint(checkpoint.checkpointId);
      assertCheckpointBinding(row, checkpoint);
      const run = this.decodeRun(this.requireRun(row.run_id));
      const fence: FencingToken = {
        bookingCaseId: run.bookingCaseId,
        runId: checkpoint.runId,
        workerId: checkpoint.workerId,
        leaseVersion: checkpoint.leaseVersion,
      };
      this.assertFence(fence, at.getTime(), row.case_key);
      if (row.state === result) return;
      if (row.state !== "WAITING") {
        throw new Error("interaction checkpoint has already been consumed");
      }
      this.persistResult(row, result, at);
    });
  }

  private persistResult(
    row: InteractionCheckpointRow,
    result: InteractionResult,
    at: Date,
  ): void {
    const runRow = this.requireRun(row.run_id);
    const run = this.decodeRun(runRow);
    if (
      run.status !== RunStatus.WAITING_INTERACTION ||
      run.submitCount !== 0 ||
      run.submitStartedAt !== null ||
      run.submitDispatchedAt !== null
    ) {
      throw new Error("run is not waiting for interaction");
    }
    const atIso = at.toISOString();
    const nextRun: BookingRun = result === "COMPLETED"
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
    const checkpointUpdate = this.database
      .prepare(
        "UPDATE interaction_checkpoints SET state = ?, updated_at = ? WHERE checkpoint_id = ? AND state = 'WAITING'",
      )
      .run(result, at.getTime(), row.checkpoint_id);
    if (checkpointUpdate.changes !== 1) {
      throw new Error("interaction checkpoint settlement raced with another result");
    }
    this.writeRun(nextRun);
    if (result !== "COMPLETED") {
      const caseRow = this.requireCaseByKey(row.case_key);
      const bookingCase = this.decodeCase(caseRow, nextRun.bookingCaseId);
      if (
        bookingCase.submission.count !== 0 ||
        bookingCase.submission.dispatchedAt !== null ||
        bookingCase.submission.dispatchedByRunId !== null
      ) {
        throw new Error("interaction failure cannot overwrite a submitted case");
      }
      this.writeCase({
        ...structuredClone(bookingCase),
        status: BookingCaseStatus.ACTION_REQUIRED,
        nextRunAt: null,
        updatedAt: atIso,
        revision: caseRow.revision + 1,
      });
    }
  }

  private requireCheckpoint(checkpointId: string): InteractionCheckpointRow {
    const row = this.database
      .prepare("SELECT * FROM interaction_checkpoints WHERE checkpoint_id = ?")
      .get(checkpointId) as InteractionCheckpointRow | undefined;
    if (!row) throw new Error("interaction checkpoint was not found");
    return row;
  }

  private requireRun(runId: string): RunRow {
    const row = this.database
      .prepare(`
        SELECT run_id, case_key, payload, revision, status, submit_count, submit_dispatched_at
        FROM booking_runs WHERE run_id = ?
      `)
      .get(runId) as RunRow | undefined;
    if (!row) throw new Error("interaction checkpoint run was not found");
    return row;
  }

  private requireCaseByKey(caseKey: string): CaseRow {
    const row = this.database
      .prepare(`
        SELECT payload, revision, submit_count, submit_dispatched_at, submit_run_id
        FROM booking_cases WHERE case_key = ?
      `)
      .get(caseKey) as CaseRow | undefined;
    if (!row) throw new Error("interaction checkpoint case was not found");
    return row;
  }

  private assertFence(fence: FencingToken, now: number, caseKey: string): void {
    if (!Number.isFinite(now)) throw new TypeError("now must be finite");
    if (leaseStorageKey(fence.bookingCaseId) !== caseKey) {
      throw new LeaseLostError("interaction fence belongs to another case");
    }
    const row = this.database
      .prepare(`
        SELECT run_id, worker_id, lease_version, expires_at, released
        FROM case_leases WHERE case_key = ?
      `)
      .get(caseKey) as FenceRow | undefined;
    if (
      !row ||
      row.released !== 0 ||
      row.run_id !== fence.runId ||
      row.worker_id !== fence.workerId ||
      row.lease_version !== fence.leaseVersion ||
      row.expires_at <= now
    ) {
      throw new LeaseLostError("stale or expired interaction checkpoint fence");
    }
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

function checkpointFromRow(
  row: InteractionCheckpointRow,
): PersistedInteractionCheckpoint {
  if (
    row.page_state !== PageState.INTERACTION_GATE ||
    !(["WAITING", "COMPLETED", "CANCELLED", "TIMEOUT"] as const).includes(
      row.state as InteractionCheckpointState,
    ) ||
    !FINGERPRINT.test(row.fingerprint)
  ) throw new Error("stored interaction checkpoint integrity check failed");
  canonicalTimestamp(row.deadline_at, "stored deadlineAt");
  return {
    runId: row.run_id,
    workerId: row.worker_id,
    checkpointId: row.checkpoint_id,
    leaseVersion: row.lease_version,
    deadlineAt: row.deadline_at,
    pageState: PageState.INTERACTION_GATE,
    state: row.state as InteractionCheckpointState,
    fingerprint: row.fingerprint,
  };
}

export function assertCheckpointBinding(
  row: InteractionCheckpointRow,
  checkpoint: InteractionCheckpoint,
): void {
  if (
    row.run_id !== checkpoint.runId ||
    row.worker_id !== checkpoint.workerId ||
    row.checkpoint_id !== checkpoint.checkpointId ||
    row.lease_version !== checkpoint.leaseVersion ||
    row.deadline_at !== checkpoint.deadlineAt
  ) throw new Error("interaction checkpoint binding mismatch");
}

function canonicalTimestamp(value: unknown, field: string): number {
  if (typeof value !== "string") throw new TypeError(`${field} must be canonical ISO`);
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) {
    throw new TypeError(`${field} must be canonical ISO`);
  }
  return epoch;
}

function validDate(value: Date, field: string): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError(`${field} must be a valid Date`);
  }
}

function validateIdentifier(value: unknown, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
}
