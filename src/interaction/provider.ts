import { createHmac, timingSafeEqual } from "node:crypto";

export type InteractionResult = "COMPLETED" | "CANCELLED" | "TIMEOUT";

export interface InteractionCheckpoint {
  readonly runId: string;
  readonly workerId: string;
  readonly checkpointId: string;
  readonly leaseVersion: number;
  readonly deadlineAt: string;
}

interface InteractionIntegrityProof {
  readonly algorithm: "HMAC-SHA256";
  readonly keyId: string;
  readonly signature: string;
}

export interface InteractionEvent {
  readonly eventId: string;
  readonly runId: string;
  readonly workerId: string;
  readonly checkpointId: string;
  readonly leaseVersion: number;
  readonly result: InteractionResult;
  /** Legacy producer assertion. It is retained for wire compatibility and never trusted. */
  readonly integrityValid?: boolean;
  readonly integrityProof?: InteractionIntegrityProof;
}

export interface InteractionProvider {
  readonly kind: "FAKE" | "PRODUCTION";
  wait(
    checkpoint: InteractionCheckpoint,
    options: { readonly live: boolean },
  ): Promise<InteractionResult>;
}

export class FakeInteractionProvider implements InteractionProvider {
  readonly kind = "FAKE" as const;

  constructor(private readonly result: InteractionResult) {}

  async wait(
    _checkpoint: InteractionCheckpoint,
    options: { readonly live: boolean },
  ): Promise<InteractionResult> {
    if (options.live) {
      throw new Error("fake interaction provider is forbidden in live mode");
    }
    return this.result;
  }
}

export interface InteractionEventSource {
  next(
    checkpoint: InteractionCheckpoint,
    signal?: AbortSignal,
  ): Promise<InteractionEvent | null>;
}

export interface InteractionEventIntegrityVerifier {
  verify(
    event: InteractionEvent,
    checkpoint: InteractionCheckpoint,
  ): Promise<boolean>;
}

export interface InteractionEventStore {
  /** Returns true exactly once globally for an eventId. */
  consume(event: InteractionEvent, consumedAt: Date): Promise<boolean>;
}

export interface ProductionInteractionProviderOptions {
  readonly source: InteractionEventSource;
  readonly heartbeat: (
    runId: string,
    workerId: string,
    leaseVersion: number,
  ) => Promise<void>;
  readonly integrityVerifier: InteractionEventIntegrityVerifier;
  readonly eventStore: InteractionEventStore;
  readonly assertFence: (
    checkpoint: InteractionCheckpoint,
    observedAt: Date,
  ) => Promise<void>;
  readonly clock?: () => Date;
  readonly heartbeatIntervalMs?: number;
  readonly maxWaitMs?: number;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_MAX_WAIT_MS = 15 * 60_000;
const TIMED_OUT = Symbol("interaction-timeout");

export class ProductionInteractionProvider implements InteractionProvider {
  readonly kind = "PRODUCTION" as const;
  private readonly source: InteractionEventSource;
  private readonly heartbeat: (
    runId: string,
    workerId: string,
    leaseVersion: number,
  ) => Promise<void>;
  private readonly integrityVerifier: InteractionEventIntegrityVerifier | undefined;
  private readonly eventStore: InteractionEventStore | undefined;
  private readonly assertFence:
    | ((checkpoint: InteractionCheckpoint, observedAt: Date) => Promise<void>)
    | undefined;
  private readonly clock: () => Date;
  private readonly heartbeatIntervalMs: number;
  private readonly maxWaitMs: number;

  constructor(options: ProductionInteractionProviderOptions);
  /** @deprecated Live use of this compatibility constructor is deliberately rejected. */
  constructor(
    source: InteractionEventSource,
    heartbeat: (
      runId: string,
      workerId: string,
      leaseVersion: number,
    ) => Promise<void>,
    clock?: () => Date,
  );
  constructor(
    input: ProductionInteractionProviderOptions | InteractionEventSource,
    legacyHeartbeat?: (
      runId: string,
      workerId: string,
      leaseVersion: number,
    ) => Promise<void>,
    legacyClock?: () => Date,
  ) {
    if ("source" in input && "heartbeat" in input) {
      this.source = input.source;
      this.heartbeat = input.heartbeat;
      this.integrityVerifier = input.integrityVerifier;
      this.eventStore = input.eventStore;
      this.assertFence = input.assertFence;
      this.clock = input.clock ?? (() => new Date());
      this.heartbeatIntervalMs = positiveDuration(
        input.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
        "heartbeatIntervalMs",
      );
      this.maxWaitMs = positiveDuration(
        input.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
        "maxWaitMs",
      );
      return;
    }

    this.source = input;
    this.heartbeat = legacyHeartbeat ?? (async () => undefined);
    this.clock = legacyClock ?? (() => new Date());
    this.integrityVerifier = undefined;
    this.eventStore = undefined;
    this.assertFence = undefined;
    this.heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.maxWaitMs = DEFAULT_MAX_WAIT_MS;
  }

  async wait(
    checkpoint: InteractionCheckpoint,
    options: { readonly live: boolean },
  ): Promise<InteractionResult> {
    if (!options.live) {
      throw new Error("production interaction provider requires live mode");
    }
    if (!this.integrityVerifier || !this.eventStore || !this.assertFence) {
      throw new Error(
        "production live mode requires an integrity verifier, persistent event store and fence assertion",
      );
    }
    validateCheckpoint(checkpoint);
    const deadlineMs = parseCanonicalTimestamp(checkpoint.deadlineAt, "deadlineAt");
    const startedAt = validClockReading(this.clock());
    const startedAtMs = startedAt.getTime();
    if (startedAtMs >= deadlineMs) return "TIMEOUT";

    await this.heartbeat(
      checkpoint.runId,
      checkpoint.workerId,
      checkpoint.leaseVersion,
    );
    const afterHeartbeat = validClockReading(this.clock());
    const afterHeartbeatMs = afterHeartbeat.getTime();
    const elapsedDuringHeartbeat = afterHeartbeatMs - startedAtMs;
    if (
      afterHeartbeatMs >= deadlineMs ||
      elapsedDuringHeartbeat >= this.maxWaitMs
    ) {
      return "TIMEOUT";
    }
    const controller = new AbortController();
    const boundedWaitMs = Math.min(
      deadlineMs - afterHeartbeatMs,
      this.maxWaitMs - Math.max(0, elapsedDuringHeartbeat),
    );
    let interval: ReturnType<typeof setInterval> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let heartbeatInFlight = false;
    let rejectHeartbeat!: (reason: unknown) => void;
    const heartbeatFailure = new Promise<never>((_resolve, reject) => {
      rejectHeartbeat = reject;
    });
    const timeoutResult = new Promise<typeof TIMED_OUT>((resolve) => {
      timeout = setTimeout(() => resolve(TIMED_OUT), boundedWaitMs);
    });
    interval = setInterval(() => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      void this.heartbeat(
        checkpoint.runId,
        checkpoint.workerId,
        checkpoint.leaseVersion,
      )
        .catch(rejectHeartbeat)
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, this.heartbeatIntervalMs);

    let received: InteractionEvent | null | typeof TIMED_OUT;
    try {
      received = await Promise.race([
        this.source.next(checkpoint, controller.signal),
        timeoutResult,
        heartbeatFailure,
      ]);
    } finally {
      if (interval !== undefined) clearInterval(interval);
      if (timeout !== undefined) clearTimeout(timeout);
      controller.abort();
    }

    if (received === TIMED_OUT || received === null) return "TIMEOUT";
    validateEvent(received);
    const observedAt = validClockReading(this.clock());
    const observedAtMs = observedAt.getTime();
    if (
      observedAtMs >= deadlineMs ||
      observedAtMs - startedAtMs >= this.maxWaitMs
    ) {
      return "TIMEOUT";
    }
    if (!(await this.integrityVerifier.verify(received, checkpoint))) {
      throw new Error("interaction event integrity verification failed");
    }
    if (
      received.runId !== checkpoint.runId ||
      received.workerId !== checkpoint.workerId ||
      received.checkpointId !== checkpoint.checkpointId ||
      received.leaseVersion !== checkpoint.leaseVersion
    ) {
      throw new Error("interaction event binding does not match checkpoint");
    }
    await this.assertFence(checkpoint, observedAt);
    const consumeAt = validClockReading(this.clock());
    const consumeAtMs = consumeAt.getTime();
    if (
      consumeAtMs >= deadlineMs ||
      consumeAtMs - startedAtMs >= this.maxWaitMs
    ) {
      return "TIMEOUT";
    }
    if (!(await this.eventStore.consume(received, consumeAt))) {
      throw new Error("duplicate interaction event");
    }
    return received.result;
  }
}

export function interactionEventSigningPayload(event: InteractionEvent): string {
  return JSON.stringify({
    eventId: event.eventId,
    runId: event.runId,
    workerId: event.workerId,
    checkpointId: event.checkpointId,
    leaseVersion: event.leaseVersion,
    result: event.result,
  });
}

export class HmacSha256InteractionEventVerifier
  implements InteractionEventIntegrityVerifier
{
  constructor(
    private readonly resolveKey: (keyId: string) => Promise<Buffer>,
  ) {}

  async verify(
    event: InteractionEvent,
    _checkpoint: InteractionCheckpoint,
  ): Promise<boolean> {
    const proof = event.integrityProof;
    if (
      proof?.algorithm !== "HMAC-SHA256" ||
      typeof proof.keyId !== "string" ||
      proof.keyId.trim().length === 0 ||
      !/^[0-9a-f]{64}$/.test(proof.signature)
    ) {
      return false;
    }
    try {
      const key = await this.resolveKey(proof.keyId);
      if (!Buffer.isBuffer(key) || key.length < 32) return false;
      const expected = createHmac("sha256", key)
        .update(interactionEventSigningPayload(event))
        .digest();
      const actual = Buffer.from(proof.signature, "hex");
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
}

function positiveDuration(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function validClockReading(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("interaction provider clock returned an invalid Date");
  }
  return value;
}

function parseCanonicalTimestamp(value: unknown, field: string): number {
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a canonical ISO timestamp`);
  }
  const epochMs = Date.parse(value);
  if (!Number.isFinite(epochMs) || new Date(epochMs).toISOString() !== value) {
    throw new TypeError(`${field} must be a canonical ISO timestamp`);
  }
  return epochMs;
}

function validateCheckpoint(checkpoint: InteractionCheckpoint): void {
  if (!checkpoint || typeof checkpoint !== "object") {
    throw new TypeError("interaction checkpoint must be an object");
  }
  requireIdentifier(checkpoint.runId, "runId");
  requireIdentifier(checkpoint.workerId, "workerId");
  requireIdentifier(checkpoint.checkpointId, "checkpointId");
  if (!Number.isSafeInteger(checkpoint.leaseVersion) || checkpoint.leaseVersion <= 0) {
    throw new TypeError("leaseVersion must be a positive safe integer");
  }
}

function validateEvent(event: InteractionEvent): void {
  if (!event || typeof event !== "object") {
    throw new TypeError("interaction event must be an object");
  }
  requireIdentifier(event.eventId, "eventId");
  requireIdentifier(event.runId, "event.runId");
  requireIdentifier(event.workerId, "event.workerId");
  requireIdentifier(event.checkpointId, "event.checkpointId");
  if (!Number.isSafeInteger(event.leaseVersion) || event.leaseVersion <= 0) {
    throw new TypeError("event.leaseVersion must be a positive safe integer");
  }
  if (!(["COMPLETED", "CANCELLED", "TIMEOUT"] as const).includes(event.result)) {
    throw new TypeError("interaction event result is invalid");
  }
}

function requireIdentifier(value: unknown, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
}
