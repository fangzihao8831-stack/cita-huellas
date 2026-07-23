import { LeaseConflictError, LeaseLostError } from "./errors.js";
import type {
  AcquireLeaseInput,
  FencingToken,
  HeartbeatLeaseInput,
  Lease,
  LeaseRepository,
  ReleaseLeaseInput,
} from "./types.js";

export class InMemoryLeaseRepository implements LeaseRepository {
  readonly #leases = new Map<string, Lease>();
  readonly #lastVersions = new Map<string, number>();

  public async acquire(input: AcquireLeaseInput): Promise<Lease> {
    validateIdentity(input.bookingCaseId, "bookingCaseId");
    validateIdentity(input.runId, "runId");
    validateIdentity(input.workerId, "workerId");
    validateNow(input.now);
    validateTtl(input.ttlMs);

    const current = this.#leases.get(input.bookingCaseId);
    if (current && current.expiresAt > input.now) {
      if (
        current.runId === input.runId &&
        current.workerId === input.workerId
      ) {
        return cloneLease(current);
      }
      throw new LeaseConflictError(
        `booking case ${input.bookingCaseId} is leased by another run`,
      );
    }

    const lastVersion = Math.max(
      current?.leaseVersion ?? 0,
      this.#lastVersions.get(input.bookingCaseId) ?? 0,
    );
    const lease: Lease = {
      bookingCaseId: input.bookingCaseId,
      runId: input.runId,
      workerId: input.workerId,
      leaseVersion: lastVersion + 1,
      acquiredAt: input.now,
      heartbeatAt: input.now,
      expiresAt: input.now + input.ttlMs,
    };
    this.#leases.set(input.bookingCaseId, lease);
    this.#lastVersions.set(input.bookingCaseId, lease.leaseVersion);
    return cloneLease(lease);
  }

  public async heartbeat(input: HeartbeatLeaseInput): Promise<Lease> {
    validateNow(input.now);
    validateTtl(input.ttlMs);
    const current = this.#assertCurrent(input, input.now);
    const renewed: Lease = {
      ...current,
      heartbeatAt: input.now,
      expiresAt: input.now + input.ttlMs,
    };
    this.#leases.set(input.bookingCaseId, renewed);
    return cloneLease(renewed);
  }

  public async assertFence(token: FencingToken, now: number): Promise<Lease> {
    validateNow(now);
    return cloneLease(this.#assertCurrent(token, now));
  }

  public async release(input: ReleaseLeaseInput): Promise<void>;
  public async release(token: FencingToken, now: number): Promise<void>;
  public async release(
    inputOrToken: ReleaseLeaseInput | FencingToken,
    separateNow?: number,
  ): Promise<void> {
    const token = inputOrToken;
    const now = "now" in inputOrToken ? inputOrToken.now : separateNow;
    validateNow(now);
    this.#assertCurrent(token, now);
    this.#leases.delete(token.bookingCaseId);
  }

  public async get(bookingCaseId: string): Promise<Lease | null> {
    validateIdentity(bookingCaseId, "bookingCaseId");
    const lease = this.#leases.get(bookingCaseId);
    return lease ? cloneLease(lease) : null;
  }

  #assertCurrent(token: FencingToken, now: number): Lease {
    validateIdentity(token.bookingCaseId, "bookingCaseId");
    validateIdentity(token.runId, "runId");
    validateIdentity(token.workerId, "workerId");
    if (!Number.isSafeInteger(token.leaseVersion) || token.leaseVersion <= 0) {
      throw new TypeError("leaseVersion must be a positive safe integer");
    }
    const current = this.#leases.get(token.bookingCaseId);
    if (
      !current ||
      current.runId !== token.runId ||
      current.workerId !== token.workerId ||
      current.leaseVersion !== token.leaseVersion ||
      current.expiresAt <= now
    ) {
      throw new LeaseLostError(
        `stale or expired fence for booking case ${token.bookingCaseId}`,
      );
    }
    return current;
  }
}

function validateIdentity(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
}

function validateNow(now: unknown): asserts now is number {
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new TypeError("now must be a finite number");
  }
}

function validateTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("ttlMs must be a positive finite number");
  }
}

function cloneLease(lease: Lease): Lease {
  return { ...lease };
}
