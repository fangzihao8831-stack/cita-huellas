import { beginSubmit, type BookingRun } from "../domain/index.js";
import { LeaseLostError } from "../lease/index.js";
import type { FencingToken, LeaseRepository } from "../lease/index.js";
import {
  BookingRunAlreadyExistsError,
  BookingRunNotFoundError,
  RevisionConflictError,
  SubmissionInvariantError,
} from "./errors.js";
import type { BookingRunRepository } from "./types.js";

export class InMemoryBookingRunRepository implements BookingRunRepository {
  readonly #records = new Map<string, BookingRun>();

  public constructor(private readonly leases: LeaseRepository) {}

  public async get(runId: string): Promise<BookingRun | null> {
    const found = this.#records.get(runId);
    return found ? structuredClone(found) : null;
  }

  public async insert(
    run: BookingRun,
    fence: FencingToken,
    now: number,
  ): Promise<void> {
    await this.#assertMatchingFence(run, fence, now);
    if (this.#records.has(run.id)) {
      throw new BookingRunAlreadyExistsError(run.id);
    }
    const stored = structuredClone(run);
    stored.revision = 0;
    this.#records.set(stored.id, stored);
  }

  public async save(
    run: BookingRun,
    expectedRevision: number,
    fence: FencingToken,
    now: number,
  ): Promise<BookingRun> {
    validateRevision(expectedRevision);
    await this.#assertMatchingFence(run, fence, now);
    const current = this.#records.get(run.id);
    if (!current) {
      throw new BookingRunNotFoundError(run.id);
    }
    if (current.revision !== expectedRevision) {
      throw new RevisionConflictError(run.id, expectedRevision, current.revision);
    }
    if (
      current.submitCount !== run.submitCount ||
      current.submitStartedAt !== run.submitStartedAt ||
      current.submitDispatchedAt !== run.submitDispatchedAt
    ) {
      throw new SubmissionInvariantError();
    }
    const stored = structuredClone(run);
    stored.revision = current.revision + 1;
    this.#records.set(stored.id, stored);
    return structuredClone(stored);
  }

  public async reserveSubmit(
    runId: string,
    fence: FencingToken,
    dispatchedAt: string,
    now: number,
  ): Promise<BookingRun> {
    const beforeFence = this.#records.get(runId);
    if (!beforeFence) {
      throw new BookingRunNotFoundError(runId);
    }
    await this.#assertMatchingFence(beforeFence, fence, now);
    // Re-read after the asynchronous fence check so the following check-and-set is atomic.
    const current = this.#records.get(runId);
    if (!current) {
      throw new BookingRunNotFoundError(runId);
    }
    const reserved = beginSubmit(current, dispatchedAt);
    reserved.revision = current.revision + 1;
    this.#records.set(runId, structuredClone(reserved));
    return structuredClone(reserved);
  }

  async #assertMatchingFence(
    run: BookingRun,
    fence: FencingToken,
    now: number,
  ): Promise<void> {
    if (fence.bookingCaseId !== run.bookingCaseId || fence.runId !== run.id) {
      throw new LeaseLostError("run write does not match the supplied lease fence");
    }
    await this.leases.assertFence(fence, now);
  }
}

function validateRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new TypeError("expectedRevision must be a non-negative safe integer");
  }
}
