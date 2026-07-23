import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import {
  AppointmentIntent,
  BaselineAction,
  BookingCaseStatus,
  ConfirmationSource,
  ErrorKind,
  ReceiptStatus,
  RunOutcome,
  RunStatus,
  SubmissionResultKind,
  beginSubmit,
  completeWithoutSubmit,
  finishReconciliationUnknown,
  markBookingCaseCommitUnknown,
  markSubmitResult,
  recordAppointmentConfirmation,
  reserveFinalSubmission,
  type AppointmentConfirmation,
  type BookingCase,
  type BookingRun,
} from "../domain/index.js";
import { LeaseLostError, leaseStorageKey, type FencingToken } from "../lease/index.js";
import { SubmitPermitError } from "../orchestration/errors.js";
import { ReviewSummaryVerifier } from "../orchestration/review-summary-verifier.js";
import type {
  AuthoritativeEmptyBaselineInput,
  AuthoritativeEmptyBaselineRecord,
  CommitConfirmationInput,
  CommitRecoveredExistingInput,
  CommitRecoveredExistingResult,
  CommitReconciledConfirmationInput,
  ConsumeSubmitPermitInput,
  DurableConfirmation,
  IssueSubmitPermitInput,
  PersistedBookingAttempt,
  PrepareTakeoverInput,
  SubmitCoordinationStore,
  SubmitPermit,
  TakeoverDecision,
} from "../orchestration/types.js";
import {
  BaselineGuard,
  appointmentApplicantHash,
  candidateMatchesPreferences,
} from "../booking/baseline-guard.js";
import {
  decryptJsonValue,
  encryptJsonValue,
  type EncryptedEnvelope,
} from "../security/encrypted-json-store.js";
import { AuthorizationVerifier } from "../security/authorization-verifier.js";
import {
  BookingRunAlreadyExistsError,
  BookingRunNotFoundError,
  RevisionConflictError,
  SubmissionInvariantError,
} from "./errors.js";
import type { BookingRunRepository } from "./types.js";
import { bookingCaseAdditionalData } from "./sqlite-booking-case-repository.js";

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

type FenceRow = {
  run_id: string;
  worker_id: string;
  lease_version: number;
  expires_at: number;
  released: number;
};

type AttemptRow = {
  attempt_id: string;
  run_id: string;
  case_key: string;
  worker_id: string;
  lease_version: number;
  operation: string;
  status: string;
  baseline_hash: string;
  review_hash: string | null;
  checkpoint_json: string | null;
  confirmation_payload: string | null;
};

type PermitRow = {
  permit_id: string;
  attempt_id: string;
  run_id: string;
  case_key: string;
  worker_id: string;
  lease_version: number;
  baseline_hash: string;
  review_hash: string;
  checkpoint_json: string;
  token_hash: string;
  issued_at: string;
  consumed_at: string | null;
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

const HASH = /^sha256:[a-f0-9]{64}$/;

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function bookingRunAdditionalData(runId: string, caseKey: string): string {
  const runKey = createHash("sha256").update(runId, "utf8").digest("hex");
  return `cita-huellas:booking-run:v1:${runKey}:${caseKey}`;
}

export interface AdapterTerminalTransitionInput {
  readonly fence: FencingToken;
  readonly at: string;
  readonly now: number;
  readonly errorKind: ErrorKind;
}

function attemptConfirmationAdditionalData(attemptId: string): string {
  const attemptKey = createHash("sha256")
    .update(attemptId, "utf8")
    .digest("hex");
  return `cita-huellas:attempt-confirmation:v1:${attemptKey}`;
}

function requireHash(value: string, field: string): string {
  if (!HASH.test(value)) {
    throw new SubmitPermitError(
      field === "reviewSummaryHash" ? "REVIEW_SUMMARY_REQUIRED" : "BASELINE_REQUIRED",
      `${field} must be a sha256 evidence reference`,
    );
  }
  return value;
}

function requireTimestamp(value: string, field: string): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new TypeError(`${field} must be an ISO timestamp`);
  }
  return value;
}

function authoritativeEmptyBaseline(input: {
  readonly checkedAt: string;
  readonly appointments: readonly unknown[];
}): { readonly evidenceHash: string; readonly checkedAt: string } {
  if (!input || !Array.isArray(input.appointments) || input.appointments.length !== 0) {
    throw new SubmitPermitError(
      "BASELINE_REQUIRED",
      "CREATE_NEW requires an authoritative baseline snapshot with zero appointments",
    );
  }
  const checkedAt = requireTimestamp(input.checkedAt, "baseline.checkedAt");
  const canonical = JSON.stringify({ checkedAt, appointments: [] });
  return {
    evidenceHash: `sha256:${createHash("sha256").update(canonical).digest("hex")}`,
    checkedAt,
  };
}

function requireNonEmpty(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Durable run/attempt store and submit coordination boundary. Every mutation
 * starts with the active case lease fence and uses one BEGIN IMMEDIATE.
 */
export class SqliteBookingRunRepository
  implements BookingRunRepository, SubmitCoordinationStore
{
  private readonly database: DatabaseSync;

  public constructor(path: string, private readonly encryptionKey: Buffer) {
    if (encryptionKey.length !== 32) {
      throw new Error("booking run encryption key must be 32 bytes");
    }
    this.database = new DatabaseSync(path);
    this.database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS booking_runs (
        run_id TEXT PRIMARY KEY,
        case_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        status TEXT NOT NULL,
        submit_count INTEGER NOT NULL CHECK (submit_count IN (0, 1)),
        submit_dispatched_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS booking_runs_case_key ON booking_runs(case_key);

      CREATE TABLE IF NOT EXISTS booking_attempts (
        attempt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        case_key TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        lease_version INTEGER NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        baseline_hash TEXT NOT NULL,
        review_hash TEXT,
        checkpoint_json TEXT,
        confirmation_payload TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS booking_attempts_run_active
        ON booking_attempts(run_id);

      CREATE TABLE IF NOT EXISTS authoritative_baselines (
        attempt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        case_key TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        lease_version INTEGER NOT NULL,
        lookup_status TEXT NOT NULL CHECK (lookup_status = 'NOT_FOUND'),
        evidence_hash TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS submit_permits (
        permit_id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL UNIQUE,
        run_id TEXT NOT NULL,
        case_key TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        lease_version INTEGER NOT NULL,
        baseline_hash TEXT NOT NULL,
        review_hash TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        consumed_at TEXT
      ) STRICT;
    `);
  }

  public close(): void {
    this.database.close();
  }

  public async get(runId: string): Promise<BookingRun | null> {
    const row = this.findRun(runId);
    return row ? this.decodeRun(row) : null;
  }

  public async insert(
    run: BookingRun,
    fence: FencingToken,
    now: number,
  ): Promise<void> {
    this.transaction(() => {
      this.assertFence(run.bookingCaseId, fence, now);
      if (run.id !== fence.runId) {
        throw new LeaseLostError("run id differs from the active lease owner");
      }
      if (this.findRun(run.id)) throw new BookingRunAlreadyExistsError(run.id);
      const stored = structuredClone(run);
      stored.revision = 0;
      this.database
        .prepare(`
          INSERT INTO booking_runs(run_id, case_key, payload, revision, status, submit_count, submit_dispatched_at)
          VALUES (?, ?, ?, 0, ?, ?, ?)
        `)
        .run(
          stored.id,
          leaseStorageKey(stored.bookingCaseId),
          this.encryptRun(stored),
          stored.status,
          stored.submitCount,
          stored.submitDispatchedAt,
        );
    });
  }

  public async save(
    run: BookingRun,
    expectedRevision: number,
    fence: FencingToken,
    now: number,
  ): Promise<BookingRun> {
    return this.transaction(() => {
      this.assertFence(run.bookingCaseId, fence, now);
      if (run.id !== fence.runId) {
        throw new LeaseLostError("run id differs from the active lease owner");
      }
      const row = this.findRun(run.id);
      if (!row) throw new BookingRunNotFoundError(run.id);
      if (row.revision !== expectedRevision) {
        throw new RevisionConflictError(run.id, expectedRevision, row.revision);
      }
      if (
        row.submit_count !== run.submitCount ||
        row.submit_dispatched_at !== run.submitDispatchedAt
      ) {
        throw new SubmissionInvariantError();
      }
      const stored = structuredClone(run);
      stored.revision = row.revision + 1;
      this.writeRun(stored);
      return structuredClone(stored);
    });
  }

  public async reserveSubmit(
    _runId: string,
    _fence: FencingToken,
    _dispatchedAt: string,
    _now: number,
  ): Promise<BookingRun> {
    throw new SubmissionInvariantError(
      "direct run submit reservation is disabled; consume a durable SubmitPermit",
    );
  }

  /**
   * Persists an adapter loop guard as one fenced run/case terminal decision.
   * The transition is deliberately unavailable after a final submit because
   * that state must enter commit reconciliation instead.
   */
  public async transitionFlowStalled(
    input: AdapterTerminalTransitionInput,
  ): Promise<void> {
    this.transitionAdapterTerminal(input, RunOutcome.FLOW_STALLED);
  }

  /** Persists interaction/provider/checkpoint failures as ACTION_REQUIRED. */
  public async transitionAdapterActionRequired(
    input: AdapterTerminalTransitionInput,
  ): Promise<void> {
    this.transitionAdapterTerminal(input, RunOutcome.ACTION_REQUIRED);
  }

  /**
   * Re-evaluates the complete authoritative recovery observation against the
   * latest encrypted case and commits either success or validation failure in
   * the same fenced SQLite transaction. No final-submit state is touched.
   */
  public async commitRecoveredExisting(
    input: CommitRecoveredExistingInput,
  ): Promise<CommitRecoveredExistingResult> {
    const checkedAt = requireTimestamp(input.checkedAt, "checkedAt");
    if (!Number.isFinite(input.now)) throw new TypeError("now must be finite");
    if (!Array.isArray(input.candidates)) {
      throw new TypeError("candidates must be an array");
    }

    return this.transaction(() => {
      const { fence } = input;
      this.assertFence(fence.bookingCaseId, fence, input.now);
      const runRow = this.requireRunRow(fence.runId);
      const run = this.decodeRun(runRow);
      const caseRow = this.requireCaseRow(fence.bookingCaseId);
      const bookingCase = this.decodeCase(caseRow, fence.bookingCaseId);
      this.assertRecoveryEligible(bookingCase, run, fence);

      const decision = new BaselineGuard().evaluate(
        bookingCase,
        input.candidates,
      );
      if (decision.kind === "RECOVER") {
        const recovered = decision.candidate;
        const confirmation: AppointmentConfirmation = {
          confirmationId: recovered.locator,
          source: ConfirmationSource.RECOVERED_EXISTING,
          confirmedAt: checkedAt,
          appointmentAt: null,
          procedure: recovered.procedure,
          office: recovered.office,
          appointmentDate: recovered.date,
          appointmentTime: recovered.time,
        };
        const completedRun = completeWithoutSubmit(
          run,
          {
            action: BaselineAction.RECOVER_EXISTING,
            checkedAt,
            confirmation,
          },
          checkedAt,
        );
        completedRun.revision = runRow.revision + 1;
        const confirmedCase = recordAppointmentConfirmation(
          bookingCase,
          confirmation,
        );
        confirmedCase.nextRunAt = null;
        confirmedCase.revision = caseRow.revision + 1;
        this.writeRun(completedRun);
        this.writeCase(confirmedCase);
        return {
          kind: "CONFIRMED",
          confirmation: structuredClone(confirmedCase.confirmation!),
        };
      }
      if (
        decision.kind !== "ACTION_REQUIRED" ||
        decision.reason === "DUPLICATE_EXISTS"
      ) {
        throw new Error("RECOVER_EXISTING produced an impossible CREATE_NEW decision");
      }

      const failedRun: BookingRun = {
        ...structuredClone(run),
        status: RunStatus.TERMINATED,
        outcome: RunOutcome.VALIDATION_ERROR,
        errorKind: ErrorKind.VALIDATION_ERROR,
        confirmation: null,
        receiptStatus: ReceiptStatus.NOT_REQUESTED,
        updatedAt: checkedAt,
        revision: runRow.revision + 1,
      };
      const failedCase: BookingCase = {
        ...structuredClone(bookingCase),
        status: BookingCaseStatus.ACTION_REQUIRED,
        nextRunAt: null,
        confirmation: null,
        receipt: {
          status: ReceiptStatus.NOT_REQUESTED,
          receiptRef: null,
          updatedAt: checkedAt,
        },
        updatedAt: checkedAt,
        revision: caseRow.revision + 1,
      };
      this.writeRun(failedRun);
      this.writeCase(failedCase);
      return { kind: "ACTION_REQUIRED", reason: decision.reason };
    });
  }

  public async recordAuthoritativeEmptyBaseline(
    input: AuthoritativeEmptyBaselineInput,
  ): Promise<AuthoritativeEmptyBaselineRecord> {
    if (input.operation === AppointmentIntent.RECOVER_EXISTING) {
      throw new SubmitPermitError(
        "RECOVERY_SUBMIT_FORBIDDEN",
        "RECOVER_EXISTING never enters the submit-permit path",
      );
    }
    const { evidenceHash, checkedAt } = authoritativeEmptyBaseline(input.baseline);
    const attemptId = requireNonEmpty(input.attemptId, "attemptId");
    return this.transaction(() => {
      this.assertFence(input.fence.bookingCaseId, input.fence, input.now);
      const run = this.decodeRun(this.requireRunRow(input.fence.runId));
      if (
        run.bookingCaseId !== input.fence.bookingCaseId ||
        run.status !== RunStatus.RUNNING ||
        run.submitCount !== 0
      ) {
        throw new SubmitPermitError("RUN_NOT_SUBMITTABLE", "run is not eligible for baseline recording");
      }
      const bookingCase = this.decodeCase(
        this.requireCaseRow(input.fence.bookingCaseId),
        input.fence.bookingCaseId,
      );
      this.assertSubmitAuthorized(bookingCase, checkedAt);
      this.database
        .prepare(`
          INSERT INTO authoritative_baselines(
            attempt_id, run_id, case_key, worker_id, lease_version, lookup_status,
            evidence_hash, checked_at, recorded_at
          ) VALUES (?, ?, ?, ?, ?, 'NOT_FOUND', ?, ?, ?)
        `)
        .run(
          attemptId,
          input.fence.runId,
          leaseStorageKey(input.fence.bookingCaseId),
          input.fence.workerId,
          input.fence.leaseVersion,
          evidenceHash,
          checkedAt,
          input.now,
        );
      this.database
        .prepare(`
          INSERT INTO booking_attempts(
            attempt_id, run_id, case_key, worker_id, lease_version, operation, status,
            baseline_hash, review_hash, checkpoint_json, confirmation_payload
          ) VALUES (?, ?, ?, ?, ?, ?, 'BASELINE_RECORDED', ?, NULL, NULL, NULL)
        `)
        .run(
          attemptId,
          input.fence.runId,
          leaseStorageKey(input.fence.bookingCaseId),
          input.fence.workerId,
          input.fence.leaseVersion,
          input.operation,
          evidenceHash,
        );
      return { baselineHash: evidenceHash, checkedAt };
    });
  }

  public async issueSubmitPermit(
    input: IssueSubmitPermitInput,
  ): Promise<SubmitPermit> {
    const baselineHash = requireHash(input.baselineHash, "baselineHash");
    const reviewHash = requireHash(input.reviewSummaryHash, "reviewSummaryHash");
    const issuedAt = requireTimestamp(input.issuedAt, "issuedAt");
    const permitId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const checkpointJson = JSON.stringify(input.checkpoint);

    return this.transaction(() => {
      this.assertFence(input.fence.bookingCaseId, input.fence, input.now);
      const run = this.decodeRun(this.requireRunRow(input.fence.runId));
      if (
        run.bookingCaseId !== input.fence.bookingCaseId ||
        run.status !== RunStatus.RUNNING ||
        run.submitCount !== 0 ||
        run.submitDispatchedAt !== null
      ) {
        throw new SubmitPermitError("RUN_NOT_SUBMITTABLE", "run is not eligible for final submit");
      }
      const currentCase = this.decodeCase(
        this.requireCaseRow(input.fence.bookingCaseId),
        input.fence.bookingCaseId,
      );
      this.assertSubmitAuthorized(currentCase, issuedAt);
      const verifiedReview = new ReviewSummaryVerifier().verify(
        currentCase,
        input.reviewSummary,
      );
      if (verifiedReview.hash !== reviewHash) {
        throw new SubmitPermitError(
          "PERMIT_INVALID",
          "review summary hash does not match the verified structured summary",
        );
      }
      const attempt = this.requireAttemptRow(input.attemptId);
      if (
        attempt.run_id !== input.fence.runId ||
        attempt.case_key !== leaseStorageKey(input.fence.bookingCaseId) ||
        attempt.worker_id !== input.fence.workerId ||
        attempt.lease_version !== input.fence.leaseVersion ||
        attempt.operation !== AppointmentIntent.CREATE_NEW
      ) {
        throw new SubmitPermitError("PERMIT_INVALID", "attempt binding differs from the active fence");
      }
      if (attempt.status !== "BASELINE_RECORDED") {
        throw new SubmitPermitError("PERMIT_ALREADY_ISSUED", "attempt already passed permit issuance");
      }
      if (attempt.baseline_hash !== baselineHash) {
        throw new SubmitPermitError("BASELINE_REQUIRED", "authoritative baseline hash mismatch");
      }
      const baseline = this.database
        .prepare(`
          SELECT evidence_hash, worker_id FROM authoritative_baselines
          WHERE attempt_id = ? AND lookup_status = 'NOT_FOUND'
        `)
        .get(input.attemptId) as
        | { evidence_hash: string; worker_id: string }
        | undefined;
      if (
        !baseline ||
        baseline.evidence_hash !== baselineHash ||
        baseline.worker_id !== input.fence.workerId
      ) {
        throw new SubmitPermitError("BASELINE_REQUIRED", "authoritative empty baseline is absent");
      }
      this.assertCheckpoint(input.fence, input.checkpoint);

      this.database
        .prepare(`
          INSERT INTO submit_permits(
            permit_id, attempt_id, run_id, case_key, worker_id, lease_version,
            baseline_hash, review_hash, checkpoint_json, token_hash, issued_at, consumed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `)
        .run(
          permitId,
          input.attemptId,
          input.fence.runId,
          leaseStorageKey(input.fence.bookingCaseId),
          input.fence.workerId,
          input.fence.leaseVersion,
          baselineHash,
          reviewHash,
          checkpointJson,
          hashSecret(token),
          issuedAt,
        );
      this.database
        .prepare(`
          UPDATE booking_attempts
          SET status = 'PERMIT_ISSUED', review_hash = ?, checkpoint_json = ?
          WHERE attempt_id = ? AND status = 'BASELINE_RECORDED'
        `)
        .run(reviewHash, checkpointJson, input.attemptId);

      return {
        permitId,
        token,
        caseId: input.fence.bookingCaseId,
        runId: input.fence.runId,
        workerId: input.fence.workerId,
        leaseVersion: input.fence.leaseVersion,
        attemptId: input.attemptId,
        baselineHash,
        reviewSummaryHash: reviewHash,
        checkpoint: structuredClone(input.checkpoint),
        issuedAt,
      };
    });
  }

  public async consumeSubmitPermit(
    permit: SubmitPermit,
    input: ConsumeSubmitPermitInput,
  ): Promise<void> {
    const dispatchedAt = requireTimestamp(input.dispatchedAt, "dispatchedAt");
    this.transaction(() => {
      const row = this.requirePermit(permit);
      const fence = this.fenceFromPermit(permit);
      this.assertFence(permit.caseId, fence, input.now);
      if (row.consumed_at !== null) {
        throw new SubmitPermitError("PERMIT_ALREADY_CONSUMED", "submit permit is one-time use");
      }
      const runRow = this.requireRunRow(permit.runId);
      const run = this.decodeRun(runRow);
      const caseRow = this.requireCaseRow(permit.caseId);
      const bookingCase = this.decodeCase(caseRow, permit.caseId);
      this.assertSubmitAuthorized(bookingCase, dispatchedAt);
      const reservedRun = beginSubmit(run, dispatchedAt);
      reservedRun.revision = runRow.revision + 1;
      const reservedCase = reserveFinalSubmission(bookingCase, permit.runId, dispatchedAt);
      reservedCase.revision = caseRow.revision + 1;
      this.writeRun(reservedRun);
      this.writeCase(reservedCase);
      const consumed = this.database
        .prepare("UPDATE submit_permits SET consumed_at = ? WHERE permit_id = ? AND consumed_at IS NULL")
        .run(dispatchedAt, permit.permitId);
      if (consumed.changes !== 1) {
        throw new SubmitPermitError("PERMIT_ALREADY_CONSUMED", "submit permit is one-time use");
      }
      this.database
        .prepare("UPDATE booking_attempts SET status = 'SUBMITTING' WHERE attempt_id = ? AND status = 'PERMIT_ISSUED'")
        .run(permit.attemptId);
    });
  }

  public async markSubmitUncertain(
    permit: SubmitPermit,
    at: string,
    now: number,
  ): Promise<void> {
    const timestamp = requireTimestamp(at, "at");
    this.transaction(() => {
      const permitRow = this.requirePermit(permit);
      this.assertFence(permit.caseId, this.fenceFromPermit(permit), now);
      if (permitRow.consumed_at === null) {
        throw new SubmitPermitError("PERMIT_INVALID", "unconsumed permit cannot have an uncertain commit");
      }
      const runRow = this.requireRunRow(permit.runId);
      const run = this.decodeRun(runRow);
      if (run.status === RunStatus.RECONCILING_COMMIT) return;
      const uncertainRun = markSubmitResult(run, {
        kind: SubmissionResultKind.UNKNOWN,
        at: timestamp,
      });
      uncertainRun.revision = runRow.revision + 1;
      const caseRow = this.requireCaseRow(permit.caseId);
      const uncertainCase = markBookingCaseCommitUnknown(
        this.decodeCase(caseRow, permit.caseId),
        timestamp,
      );
      uncertainCase.revision = caseRow.revision + 1;
      this.writeRun(uncertainRun);
      this.writeCase(uncertainCase);
      this.database
        .prepare("UPDATE booking_attempts SET status = 'RECONCILING_COMMIT' WHERE attempt_id = ?")
        .run(permit.attemptId);
    });
  }

  public async commitConfirmation(
    permit: SubmitPermit,
    input: CommitConfirmationInput,
    now: number,
  ): Promise<void> {
    const normalized = this.normalizeDurableConfirmation(input.confirmation);
    this.transaction(() => {
      const permitRow = this.requirePermit(permit);
      this.assertFence(permit.caseId, this.fenceFromPermit(permit), now);
      if (permitRow.consumed_at === null) {
        throw new SubmitPermitError("PERMIT_INVALID", "confirmation requires a consumed permit");
      }
      const runRow = this.requireRunRow(permit.runId);
      const run = this.decodeRun(runRow);
      const caseRow = this.requireCaseRow(permit.caseId);
      const currentCase = this.decodeCase(caseRow, permit.caseId);
      this.assertConfirmationProof(permit, currentCase, normalized, input);
      const dispatchedAt = run.submitDispatchedAt;
      const confirmedAtMs = Date.parse(normalized.confirmedAt);
      if (
        dispatchedAt === null ||
        confirmedAtMs < Date.parse(dispatchedAt) ||
        confirmedAtMs > now
      ) {
        throw new SubmitPermitError(
          "CONFIRMATION_INVALID",
          "confirmation time must be after dispatch and no later than the observation clock",
        );
      }
      const appointment: AppointmentConfirmation = {
        confirmationId: normalized.locator,
        source: normalized.source,
        confirmedAt: normalized.confirmedAt,
        appointmentAt: null,
        procedure: normalized.procedure,
        office: normalized.office,
        appointmentDate: normalized.date,
        appointmentTime: normalized.time,
      };
      const kind = run.status === RunStatus.SUBMITTING
        ? SubmissionResultKind.CONFIRMED
        : SubmissionResultKind.RECONCILED_CONFIRMED;
      const confirmedRun = markSubmitResult(run, {
        kind,
        at: normalized.confirmedAt,
        confirmation: appointment,
      });
      confirmedRun.revision = runRow.revision + 1;
      const confirmedCase = recordAppointmentConfirmation(
        currentCase,
        appointment,
      );
      confirmedCase.revision = caseRow.revision + 1;
      this.writeRun(confirmedRun);
      this.writeCase(confirmedCase);
      this.database
        .prepare(`
          UPDATE booking_attempts
          SET status = 'CONFIRMED', confirmation_payload = ?
          WHERE attempt_id = ?
        `)
        .run(this.encryptAttemptConfirmation(permit.attemptId, normalized), permit.attemptId);
    });
  }

  public async prepareTakeover(
    input: PrepareTakeoverInput,
  ): Promise<TakeoverDecision> {
    const at = requireTimestamp(input.at, "at");
    return this.transaction(() => {
      this.assertFence(input.fence.bookingCaseId, input.fence, input.now);
      const runRow = this.requireRunRow(input.previousRunId);
      const run = this.decodeRun(runRow);
      if (run.bookingCaseId !== input.fence.bookingCaseId) {
        throw new LeaseLostError("previous run belongs to another booking case");
      }
      if (
        run.status !== RunStatus.SUBMITTING &&
        run.status !== RunStatus.RECONCILING_COMMIT &&
        run.status !== RunStatus.UNKNOWN_COMMIT_RESULT
      ) {
        return { action: "RESUME", attemptId: null };
      }
      const attempt = this.database
        .prepare("SELECT * FROM booking_attempts WHERE run_id = ?")
        .get(input.previousRunId) as AttemptRow | undefined;
      if (!attempt) {
        throw new SubmitPermitError("PERMIT_INVALID", "submitted run has no durable attempt");
      }
      if (run.status === RunStatus.SUBMITTING) {
        const uncertain = markSubmitResult(run, {
          kind: SubmissionResultKind.UNKNOWN,
          at,
        });
        uncertain.revision = runRow.revision + 1;
        this.writeRun(uncertain);
        this.database
          .prepare("UPDATE booking_attempts SET status = 'RECONCILING_COMMIT' WHERE attempt_id = ?")
          .run(attempt.attempt_id);
      }
      const caseRow = this.requireCaseRow(input.fence.bookingCaseId);
      const bookingCase = this.decodeCase(caseRow, input.fence.bookingCaseId);
      if (bookingCase.status !== BookingCaseStatus.RECONCILIATION_REQUIRED) {
        const uncertainCase = markBookingCaseCommitUnknown(bookingCase, at);
        uncertainCase.revision = caseRow.revision + 1;
        this.writeCase(uncertainCase);
      }
      return { action: "RECONCILE", attemptId: attempt.attempt_id };
    });
  }

  public async commitReconciledConfirmation(
    input: CommitReconciledConfirmationInput,
  ): Promise<void> {
    const normalized = this.normalizeDurableConfirmation(input.result.confirmation);
    this.transaction(() => {
      this.assertFence(input.fence.bookingCaseId, input.fence, input.now);
      const attempt = this.requireAttemptRow(input.attemptId);
      if (
        attempt.run_id !== input.previousRunId ||
        attempt.case_key !== leaseStorageKey(input.fence.bookingCaseId) ||
        (attempt.status !== "RECONCILING_COMMIT" &&
          attempt.status !== "UNKNOWN_COMMIT_RESULT")
      ) {
        throw new SubmitPermitError(
          "PERMIT_INVALID",
          "reconciliation attempt does not belong to the takeover fence",
        );
      }
      const permitRow = this.database
        .prepare("SELECT * FROM submit_permits WHERE attempt_id = ?")
        .get(input.attemptId) as PermitRow | undefined;
      if (
        !permitRow ||
        permitRow.consumed_at === null ||
        permitRow.run_id !== attempt.run_id ||
        permitRow.case_key !== attempt.case_key ||
        permitRow.worker_id !== attempt.worker_id ||
        permitRow.lease_version !== attempt.lease_version
      ) {
        throw new SubmitPermitError(
          "PERMIT_INVALID",
          "reconciliation requires a previously consumed submit permit",
        );
      }
      const runRow = this.requireRunRow(input.previousRunId);
      const run = this.decodeRun(runRow);
      if (
        run.status !== RunStatus.RECONCILING_COMMIT &&
        run.status !== RunStatus.UNKNOWN_COMMIT_RESULT
      ) {
        throw new SubmitPermitError(
          "RUN_NOT_SUBMITTABLE",
          "previous run is not awaiting commit reconciliation",
        );
      }
      const caseRow = this.requireCaseRow(input.fence.bookingCaseId);
      const bookingCase = this.decodeCase(caseRow, input.fence.bookingCaseId);
      this.assertConfirmationProof(
        { baselineHash: attempt.baseline_hash },
        bookingCase,
        normalized,
        input.result,
      );
      const confirmedAtMs = Date.parse(normalized.confirmedAt);
      if (
        run.submitDispatchedAt === null ||
        confirmedAtMs < Date.parse(run.submitDispatchedAt) ||
        confirmedAtMs > input.now
      ) {
        throw new SubmitPermitError(
          "CONFIRMATION_INVALID",
          "reconciled confirmation time is outside the dispatched attempt",
        );
      }
      const appointment: AppointmentConfirmation = {
        confirmationId: normalized.locator,
        source: normalized.source,
        confirmedAt: normalized.confirmedAt,
        appointmentAt: null,
        procedure: normalized.procedure,
        office: normalized.office,
        appointmentDate: normalized.date,
        appointmentTime: normalized.time,
      };
      const confirmedRun = markSubmitResult(run, {
        kind: SubmissionResultKind.RECONCILED_CONFIRMED,
        at: normalized.confirmedAt,
        confirmation: appointment,
      });
      confirmedRun.revision = runRow.revision + 1;
      const confirmedCase = recordAppointmentConfirmation(bookingCase, appointment);
      confirmedCase.revision = caseRow.revision + 1;
      this.writeRun(confirmedRun);
      this.writeCase(confirmedCase);
      this.database
        .prepare(`
          UPDATE booking_attempts
          SET status = 'CONFIRMED', confirmation_payload = ?
          WHERE attempt_id = ?
        `)
        .run(
          this.encryptAttemptConfirmation(input.attemptId, normalized),
          input.attemptId,
        );
    });
  }

  public async finishReconciliationUnknown(
    permit: SubmitPermit,
    at: string,
    now: number,
  ): Promise<void> {
    this.transaction(() => {
      this.requirePermit(permit);
      this.assertFence(permit.caseId, this.fenceFromPermit(permit), now);
      const runRow = this.requireRunRow(permit.runId);
      const unknown = finishReconciliationUnknown(this.decodeRun(runRow), at);
      unknown.revision = runRow.revision + 1;
      this.writeRun(unknown);
      const caseRow = this.requireCaseRow(permit.caseId);
      const bookingCase = this.decodeCase(caseRow, permit.caseId);
      if (bookingCase.status !== BookingCaseStatus.RECONCILIATION_REQUIRED) {
        const uncertainCase = markBookingCaseCommitUnknown(bookingCase, at);
        uncertainCase.revision = caseRow.revision + 1;
        this.writeCase(uncertainCase);
      }
      this.database
        .prepare("UPDATE booking_attempts SET status = 'UNKNOWN_COMMIT_RESULT' WHERE attempt_id = ?")
        .run(permit.attemptId);
    });
  }

  public async getAttempt(attemptId: string): Promise<PersistedBookingAttempt | null> {
    const row = this.database
      .prepare("SELECT * FROM booking_attempts WHERE attempt_id = ?")
      .get(attemptId) as AttemptRow | undefined;
    if (!row) return null;
    const run = this.decodeRun(this.requireRunRow(row.run_id));
    return {
      attemptId: row.attempt_id,
      caseId: run.bookingCaseId,
      runId: row.run_id,
      workerId: row.worker_id,
      leaseVersion: row.lease_version,
      operation: row.operation as AppointmentIntent,
      status: row.status as PersistedBookingAttempt["status"],
      baselineHash: row.baseline_hash,
      reviewSummaryHash: row.review_hash,
      checkpoint: row.checkpoint_json === null ? null : JSON.parse(row.checkpoint_json),
      confirmation:
        row.confirmation_payload === null
          ? null
          : this.decryptAttemptConfirmation(row.attempt_id, row.confirmation_payload),
    };
  }

  private findRun(runId: string): RunRow | undefined {
    return this.database
      .prepare(`
        SELECT run_id, case_key, payload, revision, status, submit_count, submit_dispatched_at
        FROM booking_runs WHERE run_id = ?
      `)
      .get(runId) as RunRow | undefined;
  }

  private requireRunRow(runId: string): RunRow {
    const row = this.findRun(runId);
    if (!row) throw new BookingRunNotFoundError(runId);
    return row;
  }

  private requireCaseRow(caseId: string): CaseRow {
    const row = this.database
      .prepare(`
        SELECT payload, revision, submit_count, submit_dispatched_at, submit_run_id
        FROM booking_cases WHERE case_key = ?
      `)
      .get(leaseStorageKey(caseId)) as CaseRow | undefined;
    if (!row) throw new Error(`booking case ${caseId} was not found`);
    return row;
  }

  private requireAttemptRow(attemptId: string): AttemptRow {
    const row = this.database
      .prepare("SELECT * FROM booking_attempts WHERE attempt_id = ?")
      .get(attemptId) as AttemptRow | undefined;
    if (!row) {
      throw new SubmitPermitError("BASELINE_REQUIRED", "attempt baseline is absent");
    }
    return row;
  }

  private requirePermit(permit: SubmitPermit): PermitRow {
    const row = this.database
      .prepare("SELECT * FROM submit_permits WHERE permit_id = ?")
      .get(permit.permitId) as PermitRow | undefined;
    const checkpointJson = JSON.stringify(permit.checkpoint);
    if (
      !row ||
      row.attempt_id !== permit.attemptId ||
      row.run_id !== permit.runId ||
      row.case_key !== leaseStorageKey(permit.caseId) ||
      row.worker_id !== permit.workerId ||
      row.lease_version !== permit.leaseVersion ||
      row.baseline_hash !== permit.baselineHash ||
      row.review_hash !== permit.reviewSummaryHash ||
      row.checkpoint_json !== checkpointJson ||
      row.issued_at !== permit.issuedAt ||
      row.token_hash !== hashSecret(permit.token)
    ) {
      throw new SubmitPermitError("PERMIT_INVALID", "submit permit binding or token is invalid");
    }
    return row;
  }

  private assertCheckpoint(
    fence: FencingToken,
    expected: IssueSubmitPermitInput["checkpoint"],
  ): void {
    const row = this.database
      .prepare(`
        SELECT case_key, worker_id, lease_version, state, handler_id, marker, fingerprint, transition
        FROM run_checkpoints WHERE run_id = ?
      `)
      .get(fence.runId) as CheckpointRow | undefined;
    if (
      !row ||
      row.case_key !== leaseStorageKey(fence.bookingCaseId) ||
      row.worker_id !== fence.workerId ||
      row.lease_version !== fence.leaseVersion ||
      row.state !== expected.state ||
      row.handler_id !== expected.handlerId ||
      row.marker !== expected.marker ||
      row.fingerprint !== expected.fingerprint ||
      row.transition !== expected.transition
    ) {
      throw new SubmitPermitError(
        "CHECKPOINT_MISMATCH",
        "submit permit requires the exact durable review checkpoint",
      );
    }
  }

  private assertFence(caseId: string, fence: FencingToken, now: number): void {
    if (fence.bookingCaseId !== caseId) {
      throw new LeaseLostError("fence belongs to another booking case");
    }
    const row = this.database
      .prepare(`
        SELECT run_id, worker_id, lease_version, expires_at, released
        FROM case_leases WHERE case_key = ?
      `)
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

  private assertRecoveryEligible(
    bookingCase: BookingCase,
    run: BookingRun,
    fence: FencingToken,
  ): void {
    if (
      bookingCase.caseId !== fence.bookingCaseId ||
      run.id !== fence.runId ||
      run.bookingCaseId !== fence.bookingCaseId
    ) {
      throw new LeaseLostError("recovery state differs from the active fence");
    }
    if (
      bookingCase.appointmentIntent !== AppointmentIntent.RECOVER_EXISTING ||
      bookingCase.submission.count !== 0 ||
      bookingCase.submission.dispatchedAt !== null ||
      bookingCase.submission.dispatchedByRunId !== null ||
      bookingCase.confirmation !== null ||
      run.status !== RunStatus.RUNNING ||
      run.submitCount !== 0 ||
      run.submitStartedAt !== null ||
      run.submitDispatchedAt !== null ||
      run.confirmation !== null
    ) {
      throw new SubmitPermitError(
        "RUN_NOT_SUBMITTABLE",
        "run or booking case is not eligible for RECOVER_EXISTING",
      );
    }
  }

  private transitionAdapterTerminal(
    input: AdapterTerminalTransitionInput,
    outcome: RunOutcome.FLOW_STALLED | RunOutcome.ACTION_REQUIRED,
  ): void {
    const at = requireTimestamp(input.at, "at");
    if (!Number.isFinite(input.now)) throw new TypeError("now must be finite");
    if (!Object.values(ErrorKind).includes(input.errorKind)) {
      throw new TypeError("errorKind is invalid");
    }
    this.transaction(() => {
      const { fence } = input;
      this.assertFence(fence.bookingCaseId, fence, input.now);
      const runRow = this.requireRunRow(fence.runId);
      const run = this.decodeRun(runRow);
      const caseRow = this.requireCaseRow(fence.bookingCaseId);
      const bookingCase = this.decodeCase(caseRow, fence.bookingCaseId);
      if (
        run.id !== fence.runId ||
        run.bookingCaseId !== fence.bookingCaseId ||
        bookingCase.caseId !== fence.bookingCaseId
      ) {
        throw new LeaseLostError("adapter transition differs from the active fence");
      }
      if (
        run.status === RunStatus.TERMINATED &&
        run.outcome === outcome &&
        run.errorKind === input.errorKind &&
        bookingCase.status === BookingCaseStatus.ACTION_REQUIRED
      ) {
        return;
      }
      if (
        ![RunStatus.RUNNING, RunStatus.WAITING_INTERACTION].includes(run.status) ||
        run.submitCount !== 0 ||
        run.submitStartedAt !== null ||
        run.submitDispatchedAt !== null ||
        bookingCase.submission.count !== 0 ||
        bookingCase.submission.dispatchedAt !== null ||
        bookingCase.submission.dispatchedByRunId !== null ||
        run.confirmation !== null ||
        bookingCase.confirmation !== null
      ) {
        throw new SubmissionInvariantError(
          "adapter terminal transition requires a pre-submit running interaction state",
        );
      }
      const terminatedRun: BookingRun = {
        ...structuredClone(run),
        status: RunStatus.TERMINATED,
        outcome,
        errorKind: input.errorKind,
        updatedAt: at,
        revision: runRow.revision + 1,
      };
      const actionRequiredCase: BookingCase = {
        ...structuredClone(bookingCase),
        status: BookingCaseStatus.ACTION_REQUIRED,
        nextRunAt: null,
        updatedAt: at,
        revision: caseRow.revision + 1,
      };
      this.writeRun(terminatedRun);
      this.writeCase(actionRequiredCase);
    });
  }

  private fenceFromPermit(permit: SubmitPermit): FencingToken {
    return {
      bookingCaseId: permit.caseId,
      runId: permit.runId,
      workerId: permit.workerId,
      leaseVersion: permit.leaseVersion,
    };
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
    ) {
      throw new Error("stored booking run integrity check failed");
    }
    return run;
  }

  private decodeCase(row: CaseRow, expectedCaseId: string): BookingCase {
    const bookingCase = decryptJsonValue<BookingCase>(
      this.encryptionKey,
      JSON.parse(row.payload) as EncryptedEnvelope,
      bookingCaseAdditionalData(expectedCaseId),
    );
    if (
      bookingCase.caseId !== expectedCaseId ||
      bookingCase.revision !== row.revision ||
      bookingCase.submission.count !== row.submit_count ||
      bookingCase.submission.dispatchedAt !== row.submit_dispatched_at ||
      bookingCase.submission.dispatchedByRunId !== row.submit_run_id
    ) {
      throw new Error("stored booking case integrity check failed");
    }
    return bookingCase;
  }

  private encryptRun(run: BookingRun): string {
    const caseKey = leaseStorageKey(run.bookingCaseId);
    return JSON.stringify(
      encryptJsonValue(
        this.encryptionKey,
        run,
        bookingRunAdditionalData(run.id, caseKey),
      ),
    );
  }

  private encryptAttemptConfirmation(
    attemptId: string,
    confirmation: DurableConfirmation,
  ): string {
    return JSON.stringify(
      encryptJsonValue(
        this.encryptionKey,
        confirmation,
        attemptConfirmationAdditionalData(attemptId),
      ),
    );
  }

  private decryptAttemptConfirmation(
    attemptId: string,
    payload: string,
  ): DurableConfirmation {
    return decryptJsonValue<DurableConfirmation>(
      this.encryptionKey,
      JSON.parse(payload) as EncryptedEnvelope,
      attemptConfirmationAdditionalData(attemptId),
    );
  }

  private writeRun(run: BookingRun): void {
    const result = this.database
      .prepare(`
        UPDATE booking_runs SET
          payload = ?, revision = ?, status = ?, submit_count = ?, submit_dispatched_at = ?
        WHERE run_id = ?
      `)
      .run(
        this.encryptRun(run),
        run.revision,
        run.status,
        run.submitCount,
        run.submitDispatchedAt,
        run.id,
      );
    if (result.changes !== 1) throw new BookingRunNotFoundError(run.id);
  }

  private writeCase(bookingCase: BookingCase): void {
    const result = this.database
      .prepare(`
        UPDATE booking_cases SET
          payload = ?, revision = ?, submit_count = ?, submit_dispatched_at = ?, submit_run_id = ?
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
    if (result.changes !== 1) {
      throw new Error(`booking case ${bookingCase.caseId} was not found`);
    }
  }

  private normalizeDurableConfirmation(
    value: DurableConfirmation,
  ): DurableConfirmation {
    const date = requireNonEmpty(value.date, "confirmation.date");
    const time = requireNonEmpty(value.time, "confirmation.time");
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!dateMatch) {
      throw new SubmitPermitError("CONFIRMATION_INVALID", "confirmation date is invalid");
    }
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    const parsedDate = new Date(Date.UTC(year, month - 1, day));
    if (
      parsedDate.getUTCFullYear() !== year ||
      parsedDate.getUTCMonth() !== month - 1 ||
      parsedDate.getUTCDate() !== day
    ) {
      throw new SubmitPermitError("CONFIRMATION_INVALID", "confirmation date is invalid");
    }
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      throw new SubmitPermitError("CONFIRMATION_INVALID", "confirmation time is invalid");
    }
    if (value.source !== ConfirmationSource.CREATED_BY_THIS_ATTEMPT) {
      throw new SubmitPermitError(
        "CONFIRMATION_INVALID",
        "CREATE_NEW confirmation source must be CREATED_BY_THIS_ATTEMPT",
      );
    }
    return {
      locator: requireNonEmpty(value.locator, "confirmation.locator"),
      procedure: requireNonEmpty(value.procedure, "confirmation.procedure"),
      office: requireNonEmpty(value.office, "confirmation.office"),
      date,
      time,
      source: value.source,
      confirmedAt: requireTimestamp(value.confirmedAt, "confirmation.confirmedAt"),
    };
  }

  private assertConfirmationProof(
    permit: Pick<SubmitPermit, "baselineHash">,
    bookingCase: BookingCase,
    confirmation: DurableConfirmation,
    input: CommitConfirmationInput,
  ): void {
    const { proof } = input;
    const candidate = proof.decision.candidate;
    if (
      proof.baselineHash !== permit.baselineHash ||
      proof.decision.kind !== "CONFIRMED" ||
      proof.decision.finalSubmitCount !== 0 ||
      proof.decision.locator !== confirmation.locator ||
      candidate.locator !== confirmation.locator ||
      candidate.procedure !== confirmation.procedure ||
      candidate.office !== confirmation.office ||
      candidate.date !== confirmation.date ||
      candidate.time !== confirmation.time ||
      appointmentApplicantHash(candidate) !== appointmentApplicantHash(bookingCase) ||
      !candidateMatchesPreferences(bookingCase, candidate)
    ) {
      throw new SubmitPermitError(
        "CONFIRMATION_INVALID",
        "confirmation is not the unique new appointment proven against this baseline",
      );
    }
  }

  private assertSubmitAuthorized(bookingCase: BookingCase, at: string): void {
    if (bookingCase.appointmentIntent !== AppointmentIntent.CREATE_NEW) {
      throw new SubmitPermitError(
        "RECOVERY_SUBMIT_FORBIDDEN",
        "RECOVER_EXISTING never receives a final-submit permit",
      );
    }
    const verification = new AuthorizationVerifier().verify(
      bookingCase,
      new Date(requireTimestamp(at, "authorizationAt")),
    );
    if (!verification.valid) {
      throw new SubmitPermitError(
        "PERMIT_INVALID",
        `current booking-case authorization is invalid: ${verification.reason}`,
      );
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
