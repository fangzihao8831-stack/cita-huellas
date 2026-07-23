import { DatabaseSync } from "node:sqlite";

import { PageState } from "../domain/index.js";
import { LeaseLostError, leaseStorageKey, type FencingToken } from "../lease/index.js";

export interface PersistedCheckpoint {
  readonly state: PageState;
  readonly handlerId: string;
  readonly marker: string;
  readonly fingerprint: string;
  readonly transition: number;
}

type FenceRow = {
  run_id: string;
  worker_id: string;
  lease_version: number;
  expires_at: number;
  released: number;
};

type CheckpointRow = {
  case_key: string;
  worker_id: string;
  lease_version: number;
  state: string;
  handler_id: string;
  marker: string;
  fingerprint: string;
  transition: number;
};

export class SqliteCheckpointStore {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS run_checkpoints (
        run_id TEXT PRIMARY KEY,
        case_key TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        lease_version INTEGER NOT NULL,
        state TEXT NOT NULL,
        handler_id TEXT NOT NULL,
        marker TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        transition INTEGER NOT NULL CHECK (transition >= 0),
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
  }

  close(): void {
    this.database.close();
  }

  async save(
    fence: FencingToken,
    checkpoint: PersistedCheckpoint,
    now: number,
  ): Promise<void> {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const caseKey = leaseStorageKey(fence.bookingCaseId);
      this.assertFence(fence, now, caseKey);
      this.database
        .prepare(`
          INSERT INTO run_checkpoints(run_id, case_key, worker_id, lease_version, state, handler_id, marker, fingerprint, transition, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id) DO UPDATE SET
            case_key=excluded.case_key,
            worker_id=excluded.worker_id,
            lease_version=excluded.lease_version,
            state=excluded.state,
            handler_id=excluded.handler_id,
            marker=excluded.marker,
            fingerprint=excluded.fingerprint,
            transition=excluded.transition,
            updated_at=excluded.updated_at
        `)
        .run(
          fence.runId,
          caseKey,
          fence.workerId,
          fence.leaseVersion,
          checkpoint.state,
          checkpoint.handlerId,
          checkpoint.marker,
          checkpoint.fingerprint,
          checkpoint.transition,
          now,
        );
      this.database.exec("COMMIT");
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  async load(
    fence: FencingToken,
    now: number,
  ): Promise<PersistedCheckpoint | null> {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const caseKey = leaseStorageKey(fence.bookingCaseId);
      this.assertFence(fence, now, caseKey);
      const row = this.database
        .prepare(`
          SELECT case_key, worker_id, lease_version, state, handler_id, marker,
                 fingerprint, transition
          FROM run_checkpoints WHERE run_id = ?
        `)
        .get(fence.runId) as CheckpointRow | undefined;
      if (
        !row ||
        row.case_key !== caseKey ||
        row.worker_id !== fence.workerId ||
        row.lease_version !== fence.leaseVersion
      ) {
        this.database.exec("COMMIT");
        return null;
      }
      if (!Object.values(PageState).includes(row.state as PageState)) {
        throw new Error("checkpoint contains an unknown page state");
      }
      const checkpoint: PersistedCheckpoint = {
        state: row.state as PageState,
        handlerId: row.handler_id,
        marker: row.marker,
        fingerprint: row.fingerprint,
        transition: row.transition,
      };
      this.database.exec("COMMIT");
      return checkpoint;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private assertFence(
    fence: FencingToken,
    now: number,
    caseKey: string,
  ): void {
    if (!Number.isFinite(now)) throw new TypeError("now must be finite");
    const row = this.database
      .prepare(
        "SELECT run_id, worker_id, lease_version, expires_at, released FROM case_leases WHERE case_key = ?",
      )
      .get(caseKey) as FenceRow | undefined;
    if (
      !row ||
      row.released !== 0 ||
      row.run_id !== fence.runId ||
      row.worker_id !== fence.workerId ||
      row.lease_version !== fence.leaseVersion ||
      row.expires_at <= now
    ) {
      throw new LeaseLostError("stale or expired checkpoint fence");
    }
  }
}
