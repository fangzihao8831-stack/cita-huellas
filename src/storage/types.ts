import type { BookingCase, BookingRun } from "../domain/index.js";
import type { FencingToken } from "../lease/index.js";

export interface BookingCaseRepository {
  get(id: string): Promise<BookingCase | null>;
  insert(bookingCase: BookingCase, fence: FencingToken, now: number): Promise<void>;
  save(
    bookingCase: BookingCase,
    expectedRevision: number,
    fence: FencingToken,
    now: number,
  ): Promise<BookingCase>;
  reserveFinalSubmit(
    bookingCaseId: string,
    fence: FencingToken,
    dispatchedAt: string,
    now: number,
  ): Promise<BookingCase>;
}

export interface BookingRunRepository {
  get(runId: string): Promise<BookingRun | null>;
  insert(run: BookingRun, fence: FencingToken, now: number): Promise<void>;
  save(
    run: BookingRun,
    expectedRevision: number,
    fence: FencingToken,
    now: number,
  ): Promise<BookingRun>;
  reserveSubmit(
    runId: string,
    fence: FencingToken,
    dispatchedAt: string,
    now: number,
  ): Promise<BookingRun>;
}
