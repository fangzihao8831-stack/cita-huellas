import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import {
  BookingCaseStatus,
  RunOutcome,
  RunStatus,
  type BookingCase,
  type BookingRun,
} from "../domain/index.js";
import {
  LeaseLostError,
  leaseStorageKey,
  type FencingToken,
} from "../lease/index.js";
import {
  decryptJsonValue,
  encryptJsonValue,
  type EncryptedEnvelope,
} from "../security/encrypted-json-store.js";
import { bookingCaseAdditionalData } from "../storage/sqlite-booking-case-repository.js";
import { bookingRunAdditionalData } from "../storage/sqlite-booking-run-repository.js";
import {
  BackoffPolicy,
  type ScheduledRun,
  type ScheduleStore,
} from "./retry-scheduler.js";

type ScheduledRow = {
  run_id: string;
  case_key: string;
  payload: string;
  target: string;
  next_run_at: string;
  reason: ScheduledRun["reason"];
  sequence: number;
  claim_id: string | null;
  claimed_by: string | null;
  claim_version: number;
  claim_expires_at: number | null;
};

type BookingRunRow = {
  run_id: string;
  case_key: string;
  payload: string;
  revision: number;
  status: string;
  submit_count: number;
  submit_dispatched_at: string | null;
};

type BookingCaseRow = {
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

export interface ConcurrencyLimits {
  readonly global: number;
  readonly perCase: number;
  readonly perTarget: number;
}

export interface ActiveWindows {
  readonly global: number;
  readonly byCase: ReadonlyMap<string, number>;
  readonly byTarget: ReadonlyMap<string, number>;
}

export interface SqliteScheduleStoreOptions {
  readonly encryptionKey: Buffer;
  readonly readOnly?: boolean;
  readonly clock?: () => Date;
  readonly idFactory?: () => string;
  readonly claimIdFactory?: () => string;
  readonly backoff?: BackoffPolicy;
}

export interface AtomicScheduleNoSlotsInput {
  readonly caseId: string;
  readonly target: string;
  readonly consecutiveNoSlots: number;
  readonly currentRunId: string;
  readonly workerId: string;
  readonly fence: FencingToken;
}

export interface ClaimDueInput {
  readonly workerId: string;
  readonly now: number;
  readonly ttlMs: number;
  readonly limits: ConcurrencyLimits;
}

export interface ClaimedScheduledRun extends ScheduledRun {
  readonly claimId: string;
  readonly claimVersion: number;
  readonly claimedBy: string;
  readonly claimExpiresAt: string;
}

export interface AckScheduleClaimInput {
  readonly runId: string;
  readonly workerId: string;
  readonly claimId: string;
  readonly claimVersion: number;
  readonly now: number;
}

export class ScheduleClaimLostError extends Error {
  public constructor(message = "scheduled run claim is stale, expired, or owned by another worker") {
    super(message);
    this.name = "ScheduleClaimLostError";
  }
}

function requireIdentity(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function requireFinite(value: number, field: string): number {
  if (!Number.isFinite(value)) throw new TypeError(`${field} must be finite`);
  return value;
}

function requirePositive(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${field} must be positive`);
  }
  return value;
}

function requireLimit(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function queueAdditionalData(runId: string, caseKey: string): string {
  return `cita-huellas:scheduled-run:v1:${runId}:${caseKey}`;
}

export class SqliteScheduleStore implements ScheduleStore {
  private readonly database: DatabaseSync;
  private readonly encryptionKey: Buffer;
  private readonly clock: () => Date;
  private readonly idFactory: () => string;
  private readonly claimIdFactory: () => string;
  private readonly backoff: BackoffPolicy;

  public constructor(path: string, options: SqliteScheduleStoreOptions) {
    if (options.encryptionKey.length !== 32) {
      throw new Error("schedule encryption key must be 32 bytes");
    }
    this.encryptionKey = Buffer.from(options.encryptionKey);
    this.clock = options.clock ?? (() => new Date());
    this.idFactory = options.idFactory ?? randomUUID;
    this.claimIdFactory = options.claimIdFactory ?? randomUUID;
    this.backoff = options.backoff ?? new BackoffPolicy();
    if (options.readOnly) {
      this.database = new DatabaseSync(path, {
        readOnly: true,
        timeout: 5_000,
      });
      return;
    }
    this.database = new DatabaseSync(path);
    this.database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_runs (
        run_id TEXT PRIMARY KEY,
        case_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        target TEXT NOT NULL,
        next_run_at TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('NO_SLOTS', 'RATE_LIMITED', 'ORIGIN_ERROR', 'NETWORK')),
        sequence INTEGER NOT NULL,
        claim_id TEXT,
        claimed_by TEXT,
        claim_version INTEGER NOT NULL DEFAULT 0 CHECK (claim_version >= 0),
        claim_expires_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS scheduled_runs_due
        ON scheduled_runs(next_run_at, sequence);
      CREATE INDEX IF NOT EXISTS scheduled_runs_claims
        ON scheduled_runs(claim_expires_at, sequence);
    `);
  }

  public close(): void {
    this.database.close();
  }

  public async put(run: ScheduledRun): Promise<void> {
    const normalized = this.normalizeScheduledRun(run);
    this.transaction(() => {
      const caseKey = leaseStorageKey(normalized.caseId);
      this.database
        .prepare(`
          INSERT INTO scheduled_runs(
            run_id, case_key, payload, target, next_run_at, reason, sequence,
            claim_id, claimed_by, claim_version, claim_expires_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            COALESCE((SELECT MAX(sequence) + 1 FROM scheduled_runs), 1),
            NULL, NULL, 0, NULL
          )
          ON CONFLICT(run_id) DO UPDATE SET
            case_key=excluded.case_key,
            payload=excluded.payload,
            target=excluded.target,
            next_run_at=excluded.next_run_at,
            reason=excluded.reason
        `)
        .run(
          normalized.runId,
          caseKey,
          this.encryptScheduledRun(normalized),
          normalized.target,
          normalized.nextRunAt,
          normalized.reason,
        );
    });
  }

  public async list(): Promise<readonly ScheduledRun[]> {
    return (
      this.database
        .prepare("SELECT * FROM scheduled_runs ORDER BY next_run_at, sequence")
        .all() as ScheduledRow[]
    ).map((row) => this.decodeScheduledRun(row));
  }

  /**
   * Removes unclaimed retry rows after an external durable coordinator has
   * copied nextRunAt into its own checkpoint. Active claims are never touched.
   */
  public async discardUnclaimedForCase(caseId: string): Promise<number> {
    const caseKey = leaseStorageKey(requireIdentity(caseId, "caseId"));
    const now = this.clockReading().epochMs;
    return this.transaction(() => {
      const result = this.database
        .prepare(`
          DELETE FROM scheduled_runs
          WHERE case_key = ?
            AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
        `)
        .run(caseKey, now);
      return Number(result.changes);
    });
  }

  public async scheduleNoSlots(
    input: AtomicScheduleNoSlotsInput,
  ): Promise<ScheduledRun> {
    const caseId = requireIdentity(input.caseId, "caseId");
    const currentRunId = requireIdentity(input.currentRunId, "currentRunId");
    const workerId = requireIdentity(input.workerId, "workerId");
    const target = requireIdentity(input.target, "target");
    if (
      input.fence.bookingCaseId !== caseId ||
      input.fence.runId !== currentRunId ||
      input.fence.workerId !== workerId
    ) {
      throw new LeaseLostError("NO_SLOTS transition differs from its lease fence");
    }
    const reading = this.clockReading();
    const delay = this.backoff.delayMs(input.consecutiveNoSlots);
    if (delay < 300_000) throw new Error("NO_SLOTS retry interval is below five minutes");
    const nextRunId = requireIdentity(this.idFactory(), "nextRunId");
    if (nextRunId === currentRunId) {
      throw new Error("NO_SLOTS retry requires a distinct next run id");
    }
    const scheduled: ScheduledRun = {
      caseId,
      target,
      runId: nextRunId,
      nextRunAt: new Date(reading.epochMs + delay).toISOString(),
      reason: "NO_SLOTS",
    };

    return this.transaction(() => {
      this.assertFence(input.fence, reading.epochMs);
      const caseKey = leaseStorageKey(caseId);
      const runRow = this.database
        .prepare("SELECT * FROM booking_runs WHERE run_id = ? AND case_key = ?")
        .get(currentRunId, caseKey) as BookingRunRow | undefined;
      if (!runRow) throw new Error("current BookingRun was not found");
      const caseRow = this.database
        .prepare("SELECT * FROM booking_cases WHERE case_key = ?")
        .get(caseKey) as BookingCaseRow | undefined;
      if (!caseRow) throw new Error("BookingCase was not found");
      const currentRun = this.decodeBookingRun(runRow);
      const currentCase = this.decodeBookingCase(caseRow, caseId);
      if (currentRun.id !== currentRunId || currentRun.status !== RunStatus.RUNNING) {
        throw new Error("current BookingRun is not eligible for NO_SLOTS scheduling");
      }
      if (currentCase.caseId !== caseId) {
        throw new Error("BookingCase differs from NO_SLOTS input");
      }

      const updatedRun: BookingRun = {
        ...structuredClone(currentRun),
        status: RunStatus.RETRY_SCHEDULED,
        outcome: RunOutcome.RETRY_SCHEDULED,
        errorKind: null,
        updatedAt: reading.iso,
        revision: runRow.revision + 1,
      };
      const updatedCase: BookingCase = {
        ...structuredClone(currentCase),
        status: BookingCaseStatus.WAITING_RETRY,
        nextRunAt: scheduled.nextRunAt,
        updatedAt: reading.iso,
        revision: caseRow.revision + 1,
      };
      this.writeBookingRun(updatedRun, runRow.revision);
      this.writeBookingCase(updatedCase, caseRow.revision);

      this.database
        .prepare(`
          INSERT INTO scheduled_runs(
            run_id, case_key, payload, target, next_run_at, reason, sequence,
            claim_id, claimed_by, claim_version, claim_expires_at
          ) VALUES (
            ?, ?, ?, ?, ?, 'NO_SLOTS',
            COALESCE((SELECT MAX(sequence) + 1 FROM scheduled_runs), 1),
            NULL, NULL, 0, NULL
          )
        `)
        .run(
          scheduled.runId,
          caseKey,
          this.encryptScheduledRun(scheduled),
          scheduled.target,
          scheduled.nextRunAt,
        );
      return structuredClone(scheduled);
    });
  }

  public async claimDueFairly(
    input: ClaimDueInput,
  ): Promise<readonly ClaimedScheduledRun[]> {
    const workerId = requireIdentity(input.workerId, "workerId");
    const now = requireFinite(input.now, "now");
    const ttlMs = requirePositive(input.ttlMs, "ttlMs");
    const limits = {
      global: requireLimit(input.limits.global, "limits.global"),
      perCase: requireLimit(input.limits.perCase, "limits.perCase"),
      perTarget: requireLimit(input.limits.perTarget, "limits.perTarget"),
    };

    return this.transaction(() => {
      const active = this.database
        .prepare(`
          SELECT case_key, target FROM scheduled_runs
          WHERE claim_expires_at IS NOT NULL AND claim_expires_at > ?
          ORDER BY sequence
        `)
        .all(now) as Array<{ case_key: string; target: string }>;
      let global = active.length;
      const byCase = new Map<string, number>();
      const byTarget = new Map<string, number>();
      for (const row of active) {
        byCase.set(row.case_key, (byCase.get(row.case_key) ?? 0) + 1);
        byTarget.set(row.target, (byTarget.get(row.target) ?? 0) + 1);
      }
      if (global >= limits.global) return [];

      const due = this.database
        .prepare(`
          SELECT * FROM scheduled_runs
          WHERE next_run_at <= ?
            AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
          ORDER BY next_run_at, sequence
        `)
        .all(new Date(now).toISOString(), now) as ScheduledRow[];
      const claimed: ClaimedScheduledRun[] = [];
      for (const row of due) {
        if (global >= limits.global) break;
        const caseCount = byCase.get(row.case_key) ?? 0;
        const targetCount = byTarget.get(row.target) ?? 0;
        if (caseCount >= limits.perCase || targetCount >= limits.perTarget) {
          continue;
        }
        const claimId = requireIdentity(this.claimIdFactory(), "claimId");
        const claimVersion = row.claim_version + 1;
        const claimExpiresAt = now + ttlMs;
        const result = this.database
          .prepare(`
            UPDATE scheduled_runs
            SET claim_id = ?, claimed_by = ?, claim_version = ?, claim_expires_at = ?
            WHERE run_id = ? AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
          `)
          .run(
            claimId,
            workerId,
            claimVersion,
            claimExpiresAt,
            row.run_id,
            now,
          );
        if (result.changes !== 1) continue;
        const scheduled = this.decodeScheduledRun(row);
        claimed.push({
          ...scheduled,
          claimId,
          claimVersion,
          claimedBy: workerId,
          claimExpiresAt: new Date(claimExpiresAt).toISOString(),
        });
        global += 1;
        byCase.set(row.case_key, caseCount + 1);
        byTarget.set(row.target, targetCount + 1);
      }
      return claimed;
    });
  }

  public async ackClaim(input: AckScheduleClaimInput): Promise<void> {
    const runId = requireIdentity(input.runId, "runId");
    const workerId = requireIdentity(input.workerId, "workerId");
    const claimId = requireIdentity(input.claimId, "claimId");
    const now = requireFinite(input.now, "now");
    if (!Number.isSafeInteger(input.claimVersion) || input.claimVersion <= 0) {
      throw new TypeError("claimVersion must be a positive safe integer");
    }
    this.transaction(() => {
      const result = this.database
        .prepare(`
          DELETE FROM scheduled_runs
          WHERE run_id = ? AND claim_id = ? AND claimed_by = ?
            AND claim_version = ? AND claim_expires_at > ?
        `)
        .run(runId, claimId, workerId, input.claimVersion, now);
      if (result.changes !== 1) throw new ScheduleClaimLostError();
    });
  }

  private clockReading(): { readonly epochMs: number; readonly iso: string } {
    const value = this.clock();
    const epochMs = value.getTime();
    if (!Number.isFinite(epochMs)) throw new TypeError("clock returned an invalid Date");
    return { epochMs, iso: value.toISOString() };
  }

  private normalizeScheduledRun(run: ScheduledRun): ScheduledRun {
    const nextRunAtMs = Date.parse(run.nextRunAt);
    if (!Number.isFinite(nextRunAtMs)) {
      throw new TypeError("nextRunAt must be an ISO timestamp");
    }
    if (!["NO_SLOTS", "RATE_LIMITED", "ORIGIN_ERROR", "NETWORK"].includes(run.reason)) {
      throw new TypeError("scheduled reason is invalid");
    }
    return {
      caseId: requireIdentity(run.caseId, "caseId"),
      target: requireIdentity(run.target, "target"),
      runId: requireIdentity(run.runId, "runId"),
      nextRunAt: new Date(nextRunAtMs).toISOString(),
      reason: run.reason,
    };
  }

  private encryptScheduledRun(run: ScheduledRun): string {
    const caseKey = leaseStorageKey(run.caseId);
    return JSON.stringify(
      encryptJsonValue(
        this.encryptionKey,
        run,
        queueAdditionalData(run.runId, caseKey),
      ),
    );
  }

  private decodeScheduledRun(row: ScheduledRow): ScheduledRun {
    const run = decryptJsonValue<ScheduledRun>(
      this.encryptionKey,
      JSON.parse(row.payload) as EncryptedEnvelope,
      queueAdditionalData(row.run_id, row.case_key),
    );
    if (
      run.runId !== row.run_id ||
      leaseStorageKey(run.caseId) !== row.case_key ||
      run.target !== row.target ||
      run.nextRunAt !== row.next_run_at ||
      run.reason !== row.reason
    ) {
      throw new Error("stored schedule integrity check failed");
    }
    return structuredClone(run);
  }

  private assertFence(fence: FencingToken, now: number): void {
    const row = this.database
      .prepare(`
        SELECT run_id, worker_id, lease_version, expires_at, released
        FROM case_leases WHERE case_key = ?
      `)
      .get(leaseStorageKey(fence.bookingCaseId)) as FenceRow | undefined;
    if (
      !row ||
      row.released !== 0 ||
      row.run_id !== fence.runId ||
      row.worker_id !== fence.workerId ||
      row.lease_version !== fence.leaseVersion ||
      row.expires_at <= now
    ) {
      throw new LeaseLostError("stale or expired NO_SLOTS lease fence");
    }
  }

  private decodeBookingRun(row: BookingRunRow): BookingRun {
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
    ) {
      throw new Error("stored BookingRun integrity check failed");
    }
    return run;
  }

  private decodeBookingCase(row: BookingCaseRow, caseId: string): BookingCase {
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
    ) {
      throw new Error("stored BookingCase integrity check failed");
    }
    return bookingCase;
  }

  private writeBookingRun(run: BookingRun, expectedRevision: number): void {
    const caseKey = leaseStorageKey(run.bookingCaseId);
    const result = this.database
      .prepare(`
        UPDATE booking_runs SET
          payload = ?, revision = ?, status = ?, submit_count = ?, submit_dispatched_at = ?
        WHERE run_id = ? AND case_key = ? AND revision = ?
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
        caseKey,
        expectedRevision,
      );
    if (result.changes !== 1) throw new Error("BookingRun changed during scheduling");
  }

  private writeBookingCase(
    bookingCase: BookingCase,
    expectedRevision: number,
  ): void {
    const result = this.database
      .prepare(`
        UPDATE booking_cases SET
          payload = ?, revision = ?, submit_count = ?,
          submit_dispatched_at = ?, submit_run_id = ?
        WHERE case_key = ? AND revision = ?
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
        expectedRevision,
      );
    if (result.changes !== 1) throw new Error("BookingCase changed during scheduling");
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

export function selectDueFairly(
  runs: readonly ScheduledRun[],
  now: string,
  windows: { readonly limits: ConcurrencyLimits; readonly active: ActiveWindows },
): ScheduledRun[] {
  const selected: ScheduledRun[] = [];
  const byCase = new Map(windows.active.byCase);
  const byTarget = new Map(windows.active.byTarget);
  let global = windows.active.global;
  for (const candidate of runs) {
    if (candidate.nextRunAt > now || global >= windows.limits.global) continue;
    const caseCount = byCase.get(candidate.caseId) ?? 0;
    const targetCount = byTarget.get(candidate.target) ?? 0;
    if (
      caseCount >= windows.limits.perCase ||
      targetCount >= windows.limits.perTarget
    ) {
      continue;
    }
    selected.push(candidate);
    global += 1;
    byCase.set(candidate.caseId, caseCount + 1);
    byTarget.set(candidate.target, targetCount + 1);
  }
  return selected;
}
