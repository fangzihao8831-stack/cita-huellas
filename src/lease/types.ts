export interface Lease {
  bookingCaseId: string;
  runId: string;
  workerId: string;
  leaseVersion: number;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
}

export interface FencingToken {
  bookingCaseId: string;
  runId: string;
  workerId: string;
  leaseVersion: number;
}

export interface AcquireLeaseInput {
  bookingCaseId: string;
  runId: string;
  workerId: string;
  now: number;
  ttlMs: number;
}

export interface HeartbeatLeaseInput extends FencingToken {
  now: number;
  ttlMs: number;
}

export interface ReleaseLeaseInput extends FencingToken {
  now: number;
}

export interface LeaseRepository {
  acquire(input: AcquireLeaseInput): Promise<Lease>;
  heartbeat(input: HeartbeatLeaseInput): Promise<Lease>;
  assertFence(token: FencingToken, now: number): Promise<Lease>;
  release(input: ReleaseLeaseInput): Promise<void>;
  release(token: FencingToken, now: number): Promise<void>;
  get(bookingCaseId: string): Promise<Lease | null>;
}
