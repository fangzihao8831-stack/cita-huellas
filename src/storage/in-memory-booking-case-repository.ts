import { reserveFinalSubmission, type BookingCase } from "../domain/index.js";
import { LeaseLostError } from "../lease/index.js";
import type { FencingToken, LeaseRepository } from "../lease/index.js";
import {
  BookingCaseAlreadyExistsError,
  BookingCaseNotFoundError,
  RevisionConflictError,
  SubmissionInvariantError,
} from "./errors.js";
import type { BookingCaseRepository } from "./types.js";

export class InMemoryBookingCaseRepository implements BookingCaseRepository {
  readonly #records = new Map<string, BookingCase>();

  public constructor(private readonly leases: LeaseRepository) {}

  public async get(id: string): Promise<BookingCase | null> {
    const found = this.#records.get(id);
    return found ? structuredClone(found) : null;
  }

  public async insert(
    bookingCase: BookingCase,
    fence: FencingToken,
    now: number,
  ): Promise<void> {
    await this.#assertMatchingFence(bookingCase.caseId, fence, now);
    if (this.#records.has(bookingCase.caseId)) {
      throw new BookingCaseAlreadyExistsError(bookingCase.caseId);
    }
    const stored = structuredClone(bookingCase);
    stored.revision = 0;
    this.#records.set(stored.caseId, stored);
  }

  public async save(
    bookingCase: BookingCase,
    expectedRevision: number,
    fence: FencingToken,
    now: number,
  ): Promise<BookingCase> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new TypeError("expectedRevision must be a non-negative safe integer");
    }
    await this.#assertMatchingFence(bookingCase.caseId, fence, now);
    const current = this.#records.get(bookingCase.caseId);
    if (!current) {
      throw new BookingCaseNotFoundError(bookingCase.caseId);
    }
    if (current.revision !== expectedRevision) {
      throw new RevisionConflictError(
        bookingCase.caseId,
        expectedRevision,
        current.revision,
      );
    }
    if (
      current.submission.count !== bookingCase.submission.count ||
      current.submission.dispatchedAt !== bookingCase.submission.dispatchedAt ||
      current.submission.dispatchedByRunId !==
        bookingCase.submission.dispatchedByRunId
    ) {
      throw new SubmissionInvariantError();
    }

    const stored = structuredClone(bookingCase);
    stored.revision = current.revision + 1;
    this.#records.set(stored.caseId, stored);
    return structuredClone(stored);
  }

  public async reserveFinalSubmit(
    bookingCaseId: string,
    fence: FencingToken,
    dispatchedAt: string,
    now: number,
  ): Promise<BookingCase> {
    await this.#assertMatchingFence(bookingCaseId, fence, now);
    const current = this.#records.get(bookingCaseId);
    if (!current) {
      throw new BookingCaseNotFoundError(bookingCaseId);
    }
    const reserved = reserveFinalSubmission(current, fence.runId, dispatchedAt);
    reserved.revision = current.revision + 1;
    this.#records.set(bookingCaseId, structuredClone(reserved));
    return structuredClone(reserved);
  }

  public async count(): Promise<number> {
    return this.#records.size;
  }

  async #assertMatchingFence(
    bookingCaseId: string,
    fence: FencingToken,
    now: number,
  ): Promise<void> {
    if (fence.bookingCaseId !== bookingCaseId) {
      throw new LeaseLostError(
        `fence belongs to ${fence.bookingCaseId}, not ${bookingCaseId}`,
      );
    }
    await this.leases.assertFence(fence, now);
  }
}
