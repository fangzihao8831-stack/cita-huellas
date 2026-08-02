import {
  recordAppointmentCancellation,
  recordAppointmentCancellationPending,
  type BookingCase,
} from "../domain/index.js";
import type { FencingToken } from "../lease/index.js";
import { selectCancellationTargetCase } from "./latest-confirmed-cancellation-case.js";

interface CancellationCaseStore {
  get(caseId: string): Promise<BookingCase | null>;
  save(
    bookingCase: BookingCase,
    expectedRevision: number,
    fence: FencingToken,
    now: number,
  ): Promise<BookingCase>;
}

interface CancellationLeaseStore {
  acquire(input: {
    readonly bookingCaseId: string;
    readonly runId: string;
    readonly workerId: string;
    readonly now: number;
    readonly ttlMs: number;
  }): Promise<FencingToken>;
  release(fence: FencingToken, now: number): Promise<void>;
}

export interface CancellationStateTarget {
  readonly bookingCase: BookingCase;
  readonly fence: FencingToken;
}

export class CancellationStateCoordinator {
  readonly #cases: CancellationCaseStore;
  readonly #leases: CancellationLeaseStore;
  readonly #clock: () => number;
  readonly #leaseTtlMs: number;

  public constructor(options: {
    readonly cases: CancellationCaseStore;
    readonly leases: CancellationLeaseStore;
    readonly clock?: () => number;
    readonly leaseTtlMs?: number;
  }) {
    this.#cases = options.cases;
    this.#leases = options.leases;
    this.#clock = options.clock ?? Date.now;
    this.#leaseTtlMs = options.leaseTtlMs ?? 30 * 60_000;
    if (
      !Number.isFinite(this.#leaseTtlMs) ||
      this.#leaseTtlMs <= 0
    ) {
      throw new TypeError("cancellation lease TTL must be positive");
    }
  }

  public async acquire(
    configuredCaseIds: readonly string[],
    runId: string,
  ): Promise<CancellationStateTarget> {
    const caseIds = [...new Set(
      configuredCaseIds.map((caseId) => caseId.trim()).filter(Boolean),
    )];
    if (caseIds.length === 0 || runId.trim() === "") {
      throw new TypeError("cancellation case ids and run id are required");
    }
    const candidates = await Promise.all(
      caseIds.map((caseId) => this.#cases.get(caseId)),
    );
    const selected = selectCancellationTargetCase(
      candidates.filter(
        (candidate): candidate is BookingCase => candidate !== null,
      ),
    );
    const now = this.#clock();
    if (!Number.isFinite(now)) {
      throw new TypeError("cancellation clock must be finite");
    }
    const fence = await this.#leases.acquire({
      bookingCaseId: selected.caseId,
      runId,
      workerId: `${runId}-worker`,
      now,
      ttlMs: this.#leaseTtlMs,
    });
    try {
      const current = await this.#cases.get(selected.caseId);
      const bookingCase = selectCancellationTargetCase(
        current === null ? [] : [current],
      );
      return { bookingCase, fence };
    } catch (error) {
      await this.#leases.release(fence, this.#clock()).catch(() => undefined);
      throw error;
    }
  }

  public async confirm(
    target: CancellationStateTarget,
    observedAt: string,
  ): Promise<BookingCase> {
    const cancelled = recordAppointmentCancellation(
      target.bookingCase,
      observedAt,
    );
    return this.#cases.save(
      cancelled,
      target.bookingCase.revision,
      target.fence,
      Date.parse(observedAt),
    );
  }

  public async prepare(
    target: CancellationStateTarget,
    observedAt: string,
  ): Promise<CancellationStateTarget> {
    const pending = recordAppointmentCancellationPending(
      target.bookingCase,
      observedAt,
    );
    const saved = await this.#cases.save(
      pending,
      target.bookingCase.revision,
      target.fence,
      Date.parse(observedAt),
    );
    return {
      bookingCase: saved,
      fence: target.fence,
    };
  }

  public release(target: CancellationStateTarget): Promise<void> {
    return this.#leases.release(target.fence, this.#clock());
  }
}
