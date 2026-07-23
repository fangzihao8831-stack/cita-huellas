import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { LeaseConflictError, LeaseLostError } from "./errors.js";
import type {
  AcquireLeaseInput,
  FencingToken,
  HeartbeatLeaseInput,
  Lease,
  LeaseRepository,
  ReleaseLeaseInput,
} from "./types.js";

export type DurableLease = Lease;

type LeaseRow = {
  run_id: string;
  worker_id: string;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
  lease_version: number;
  released: number;
};

export function leaseStorageKey(bookingCaseId: string): string {
  return createHash("sha256").update(`booking-case:${bookingCaseId}`).digest("hex");
}

function validate(input: AcquireLeaseInput): void {
  if (!input.bookingCaseId.trim()) throw new TypeError("bookingCaseId is required");
  if (!input.runId.trim()) throw new TypeError("runId is required");
  if (!input.workerId.trim()) throw new TypeError("workerId is required");
  if (!Number.isFinite(input.now)) throw new TypeError("now must be finite");
  if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
    throw new TypeError("ttlMs must be positive");
  }
}

export class SqliteLeaseRepository implements LeaseRepository {
  private readonly database: DatabaseSync;
  private readonly findStatement: StatementSync;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS case_leases (
        case_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        lease_version INTEGER NOT NULL CHECK (lease_version > 0),
        released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1))
      ) STRICT;
    `);
    this.findStatement = this.database.prepare(
      "SELECT run_id, worker_id, acquired_at, heartbeat_at, expires_at, lease_version, released FROM case_leases WHERE case_key = ?",
    );
  }

  close(): void {
    this.database.close();
  }

  async acquire(input: AcquireLeaseInput): Promise<DurableLease> {
    validate(input);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const caseKey = leaseStorageKey(input.bookingCaseId);
      const current = this.findStatement.get(caseKey) as LeaseRow | undefined;
      if (current && !current.released && current.expires_at > input.now) {
        if (
          current.run_id === input.runId &&
          current.worker_id === input.workerId
        ) {
          this.database.exec("COMMIT");
          return this.row(input.bookingCaseId, current);
        }
        throw new LeaseConflictError("booking case is leased by another run");
      }
      const version = (current?.lease_version ?? 0) + 1;
      this.database
        .prepare(`
          INSERT INTO case_leases(case_key, run_id, worker_id, acquired_at, heartbeat_at, expires_at, lease_version, released)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0)
          ON CONFLICT(case_key) DO UPDATE SET
            run_id=excluded.run_id,
            worker_id=excluded.worker_id,
            acquired_at=excluded.acquired_at,
            heartbeat_at=excluded.heartbeat_at,
            expires_at=excluded.expires_at,
            lease_version=excluded.lease_version,
            released=0
        `)
        .run(
          caseKey,
          input.runId,
          input.workerId,
          input.now,
          input.now,
          input.now + input.ttlMs,
          version,
        );
      this.database.exec("COMMIT");
      return {
        bookingCaseId: input.bookingCaseId,
        runId: input.runId,
        workerId: input.workerId,
        acquiredAt: input.now,
        heartbeatAt: input.now,
        expiresAt: input.now + input.ttlMs,
        leaseVersion: version,
      };
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  async heartbeat(input: HeartbeatLeaseInput): Promise<DurableLease> {
    if (!Number.isFinite(input.now) || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
      throw new TypeError("heartbeat time and ttl must be valid");
    }
    const result = this.database
      .prepare(`
        UPDATE case_leases
        SET heartbeat_at = ?, expires_at = ?
        WHERE case_key = ? AND run_id = ? AND worker_id = ? AND lease_version = ? AND released = 0 AND expires_at > ?
      `)
      .run(
        input.now,
        input.now + input.ttlMs,
        leaseStorageKey(input.bookingCaseId),
        input.runId,
        input.workerId,
        input.leaseVersion,
        input.now,
      );
    if (result.changes !== 1) throw new LeaseLostError("stale or expired lease fence");
    return (await this.assertFence(input, input.now)) as DurableLease;
  }

  async assertFence(token: FencingToken, now: number): Promise<DurableLease> {
    const row = this.findStatement.get(leaseStorageKey(token.bookingCaseId)) as LeaseRow | undefined;
    if (
      !row ||
      row.released !== 0 ||
      row.run_id !== token.runId ||
      row.worker_id !== token.workerId ||
      row.lease_version !== token.leaseVersion ||
      row.expires_at <= now
    ) {
      throw new LeaseLostError("stale or expired lease fence");
    }
    return this.row(token.bookingCaseId, row);
  }

  async release(input: ReleaseLeaseInput): Promise<void>;
  async release(token: FencingToken, now: number): Promise<void>;
  async release(
    inputOrToken: ReleaseLeaseInput | FencingToken,
    separateNow?: number,
  ): Promise<void> {
    const token = inputOrToken;
    const candidateNow = "now" in inputOrToken ? inputOrToken.now : separateNow;
    if (typeof candidateNow !== "number" || !Number.isFinite(candidateNow)) {
      throw new TypeError("now must be finite");
    }
    const now = candidateNow;
    const result = this.database
      .prepare(`
        UPDATE case_leases SET released = 1, expires_at = ?
        WHERE case_key = ? AND run_id = ? AND worker_id = ? AND lease_version = ? AND released = 0 AND expires_at > ?
      `)
      .run(
        now,
        leaseStorageKey(token.bookingCaseId),
        token.runId,
        token.workerId,
        token.leaseVersion,
        now,
      );
    if (result.changes !== 1) throw new LeaseLostError("stale or expired lease fence");
  }

  async get(bookingCaseId: string): Promise<DurableLease | null> {
    const row = this.findStatement.get(leaseStorageKey(bookingCaseId)) as LeaseRow | undefined;
    return row && row.released === 0 ? this.row(bookingCaseId, row) : null;
  }

  private row(bookingCaseId: string, row: LeaseRow): DurableLease {
    return {
      bookingCaseId,
      runId: row.run_id,
      workerId: row.worker_id,
      acquiredAt: row.acquired_at,
      heartbeatAt: row.heartbeat_at,
      expiresAt: row.expires_at,
      leaseVersion: row.lease_version,
    };
  }
}
