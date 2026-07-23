import { createHmac, randomBytes } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FakeInteractionProvider,
  HmacSha256InteractionEventVerifier,
  ProductionInteractionProvider,
  SqliteInteractionEventStore,
  interactionEventSigningPayload,
  type InteractionEvent,
  type ProductionInteractionProviderOptions,
} from "../../src/interaction/index.js";

const checkpoint = {
  runId: "run-1",
  workerId: "worker-1",
  checkpointId: "checkpoint-1",
  leaseVersion: 2,
  deadlineAt: "2026-07-20T10:05:00.000Z",
};

const event: InteractionEvent = {
  eventId: "event-1",
  runId: "run-1",
  workerId: "worker-1",
  checkpointId: "checkpoint-1",
  leaseVersion: 2,
  result: "COMPLETED",
  integrityValid: true,
};

function options(
  overrides: Partial<ProductionInteractionProviderOptions> = {},
): ProductionInteractionProviderOptions {
  return {
    source: { next: async () => event },
    heartbeat: vi.fn(async () => undefined),
    integrityVerifier: { verify: vi.fn(async () => true) },
    eventStore: { consume: vi.fn(async () => true) },
    assertFence: vi.fn(async () => undefined),
    clock: () => new Date("2026-07-20T10:00:00.000Z"),
    heartbeatIntervalMs: 30_000,
    maxWaitMs: 10 * 60_000,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("InteractionProvider", () => {
  it("prevents the fake provider from being used in live mode", async () => {
    const provider = new FakeInteractionProvider("COMPLETED");
    await expect(provider.wait(checkpoint, { live: true })).rejects.toThrow(
      /fake interaction provider/i,
    );
  });

  it("rejects production outside live mode and short-circuits an elapsed deadline", async () => {
    const source = { next: vi.fn(async () => event) };
    const provider = new ProductionInteractionProvider(options({ source }));
    await expect(provider.wait(checkpoint, { live: false })).rejects.toThrow(/live mode/i);
    const elapsed = new ProductionInteractionProvider(
      options({
        source,
        clock: () => new Date("2026-07-20T10:05:00.000Z"),
      }),
    );
    await expect(elapsed.wait(checkpoint, { live: true })).resolves.toBe("TIMEOUT");
    expect(source).toMatchObject({ next: expect.any(Function) });
    expect(source.next).not.toHaveBeenCalled();
  });

  it("validates wait bounds, checkpoint data, clock values and a null source result", async () => {
    expect(() =>
      new ProductionInteractionProvider(options({ heartbeatIntervalMs: 0 })),
    ).toThrow(/heartbeatIntervalMs/i);
    expect(() =>
      new ProductionInteractionProvider(options({ maxWaitMs: Number.NaN })),
    ).toThrow(/maxWaitMs/i);
    const provider = new ProductionInteractionProvider(options());
    await expect(
      provider.wait({ ...checkpoint, leaseVersion: 0 }, { live: true }),
    ).rejects.toThrow(/leaseVersion/i);
    const invalidClock = new ProductionInteractionProvider(
      options({ clock: () => new Date("invalid") }),
    );
    await expect(invalidClock.wait(checkpoint, { live: true })).rejects.toThrow(/clock/i);
    const empty = new ProductionInteractionProvider(
      options({ source: { next: async () => null } }),
    );
    await expect(empty.wait(checkpoint, { live: true })).resolves.toBe("TIMEOUT");
  });

  it("rechecks the deadline after the initial heartbeat before polling", async () => {
    const source = { next: vi.fn(async () => event) };
    const clock = vi
      .fn<() => Date>()
      .mockReturnValueOnce(new Date("2026-07-20T10:00:00.000Z"))
      .mockReturnValue(new Date("2026-07-20T10:06:00.000Z"));
    const provider = new ProductionInteractionProvider(options({ source, clock }));
    await expect(provider.wait(checkpoint, { live: true })).resolves.toBe("TIMEOUT");
    expect(source.next).not.toHaveBeenCalled();
  });

  it("requires trusted integrity, persistent idempotency and fence dependencies in live mode", async () => {
    const legacy = new ProductionInteractionProvider(
      { next: async () => event },
      async () => undefined,
      () => new Date("2026-07-20T10:00:00.000Z"),
    );
    await expect(legacy.wait(checkpoint, { live: true })).rejects.toThrow(
      /integrity verifier|event store|fence/i,
    );
  });

  it("validates event binding, trusted integrity, lease fence and atomically consumes the event", async () => {
    const dependencies = options();
    const provider = new ProductionInteractionProvider(dependencies);
    await expect(provider.wait(checkpoint, { live: true })).resolves.toBe("COMPLETED");
    expect(dependencies.heartbeat).toHaveBeenCalledWith("run-1", "worker-1", 2);
    expect(dependencies.integrityVerifier.verify).toHaveBeenCalledWith(event, checkpoint);
    expect(dependencies.assertFence).toHaveBeenCalledWith(
      checkpoint,
      new Date("2026-07-20T10:00:00.000Z"),
    );
    expect(dependencies.eventStore.consume).toHaveBeenCalledWith(
      event,
      new Date("2026-07-20T10:00:00.000Z"),
    );
  });

  it("never trusts the producer-supplied integrityValid boolean", async () => {
    const provider = new ProductionInteractionProvider(
      options({ integrityVerifier: { verify: async () => false } }),
    );
    await expect(provider.wait(checkpoint, { live: true })).rejects.toThrow(
      /integrity/i,
    );
  });

  it("rejects an authenticated event bound to another run before consuming it", async () => {
    const eventStore = { consume: vi.fn(async () => true) };
    const provider = new ProductionInteractionProvider(
      options({
        source: { next: async () => ({ ...event, runId: "other-run" }) },
        eventStore,
      }),
    );
    await expect(provider.wait(checkpoint, { live: true })).rejects.toThrow(
      /event binding/i,
    );
    expect(eventStore.consume).not.toHaveBeenCalled();
  });

  it("strictly rejects malformed or non-canonical deadlines before polling", async () => {
    const source = { next: vi.fn(async () => event) };
    const provider = new ProductionInteractionProvider(options({ source }));
    await expect(
      provider.wait({ ...checkpoint, deadlineAt: "tomorrow" }, { live: true }),
    ).rejects.toThrow(/deadlineAt/i);
    await expect(
      provider.wait(
        { ...checkpoint, deadlineAt: "2026-07-20T10:05:00Z" },
        { live: true },
      ),
    ).rejects.toThrow(/deadlineAt/i);
    expect(source.next).not.toHaveBeenCalled();
  });

  it("heartbeats periodically for the entire pending wait", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-20T10:00:00.000Z"));
    let deliver!: (value: InteractionEvent) => void;
    const source = {
      next: vi.fn(
        async () =>
          await new Promise<InteractionEvent>((resolve) => {
            deliver = resolve;
          }),
      ),
    };
    const heartbeat = vi.fn(async () => undefined);
    const provider = new ProductionInteractionProvider(
      options({
        source,
        heartbeat,
        clock: () => new Date(),
        heartbeatIntervalMs: 1_000,
      }),
    );

    const pending = provider.wait(checkpoint, { live: true });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(heartbeat).toHaveBeenCalledTimes(3);
    deliver(event);
    await expect(pending).resolves.toBe("COMPLETED");
  });

  it("fails the wait when a periodic lease heartbeat fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-20T10:00:00.000Z"));
    const leaseLost = new Error("lease lost");
    const heartbeat = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(leaseLost);
    const provider = new ProductionInteractionProvider(
      options({
        source: { next: async () => await new Promise<null>(() => undefined) },
        heartbeat,
        clock: () => new Date(),
        heartbeatIntervalMs: 1_000,
      }),
    );
    const pending = provider.wait(checkpoint, { live: true });
    const rejection = expect(pending).rejects.toBe(leaseLost);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
  });

  it("bounds a hanging source, aborts it and returns TIMEOUT", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-20T10:00:00.000Z"));
    let observedSignal: AbortSignal | undefined;
    const provider = new ProductionInteractionProvider(
      options({
        source: {
          next: async (_checkpoint, signal) => {
            observedSignal = signal;
            return await new Promise<null>(() => undefined);
          },
        },
        clock: () => new Date(),
        maxWaitMs: 1_000,
      }),
    );
    const pending = provider.wait(checkpoint, { live: true });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe("TIMEOUT");
    expect(observedSignal?.aborted).toBe(true);
  });

  it("rechecks deadline and lease fence after an event arrives, before consumption", async () => {
    const eventStore = { consume: vi.fn(async () => true) };
    const expiredClock = vi
      .fn<() => Date>()
      .mockReturnValueOnce(new Date("2026-07-20T10:00:00.000Z"))
      .mockReturnValue(new Date("2026-07-20T10:06:00.000Z"));
    const expired = new ProductionInteractionProvider(
      options({ eventStore, clock: expiredClock }),
    );
    await expect(expired.wait(checkpoint, { live: true })).resolves.toBe("TIMEOUT");
    expect(eventStore.consume).not.toHaveBeenCalled();

    const fencedStore = { consume: vi.fn(async () => true) };
    const fenceFailure = new Error("lease lost");
    const fenced = new ProductionInteractionProvider(
      options({
        eventStore: fencedStore,
        assertFence: async () => {
          throw fenceFailure;
        },
      }),
    );
    await expect(fenced.wait(checkpoint, { live: true })).rejects.toBe(fenceFailure);
    expect(fencedStore.consume).not.toHaveBeenCalled();

    let current = new Date("2026-07-20T10:00:00.000Z");
    const slowFenceStore = { consume: vi.fn(async () => true) };
    const slowFence = new ProductionInteractionProvider(
      options({
        eventStore: slowFenceStore,
        clock: () => current,
        assertFence: async () => {
          current = new Date("2026-07-20T10:05:00.000Z");
        },
      }),
    );
    await expect(slowFence.wait(checkpoint, { live: true })).resolves.toBe("TIMEOUT");
    expect(slowFenceStore.consume).not.toHaveBeenCalled();
  });

  it("rejects replay when the persistent store cannot atomically consume eventId", async () => {
    const provider = new ProductionInteractionProvider(
      options({ eventStore: { consume: async () => false } }),
    );
    await expect(provider.wait(checkpoint, { live: true })).rejects.toThrow(/duplicate/i);
  });
});

describe("HmacSha256InteractionEventVerifier", () => {
  it("verifies a cryptographic proof and ignores integrityValid", async () => {
    const key = randomBytes(32);
    const signed: InteractionEvent = {
      ...event,
      integrityValid: false,
      integrityProof: {
        algorithm: "HMAC-SHA256",
        keyId: "provider-key-1",
        signature: createHmac("sha256", key)
          .update(interactionEventSigningPayload(event))
          .digest("hex"),
      },
    };
    const verifier = new HmacSha256InteractionEventVerifier(async (keyId) => {
      expect(keyId).toBe("provider-key-1");
      return key;
    });
    await expect(verifier.verify(signed, checkpoint)).resolves.toBe(true);
    await expect(
      verifier.verify({ ...signed, result: "CANCELLED" }, checkpoint),
    ).resolves.toBe(false);
  });

  it("fails closed for missing proof, weak keys and key resolution errors", async () => {
    await expect(
      new HmacSha256InteractionEventVerifier(async () => randomBytes(32)).verify(
        event,
        checkpoint,
      ),
    ).resolves.toBe(false);
    const proof = {
      algorithm: "HMAC-SHA256" as const,
      keyId: "key-1",
      signature: "0".repeat(64),
    };
    await expect(
      new HmacSha256InteractionEventVerifier(async () => Buffer.alloc(4)).verify(
        { ...event, integrityProof: proof },
        checkpoint,
      ),
    ).resolves.toBe(false);
    await expect(
      new HmacSha256InteractionEventVerifier(async () => {
        throw new Error("key unavailable");
      }).verify({ ...event, integrityProof: proof }, checkpoint),
    ).resolves.toBe(false);
  });
});

describe("SqliteInteractionEventStore", () => {
  it("requires encrypted durable state and rejects invalid persistence input", async () => {
    expect(
      () => new SqliteInteractionEventStore(":memory:", { encryptionKey: Buffer.alloc(4) }),
    ).toThrow(/32 bytes/i);
    const store = new SqliteInteractionEventStore(":memory:", {
      encryptionKey: randomBytes(32),
    });
    await expect(store.consume(event, new Date("invalid"))).rejects.toThrow(
      /consumedAt/i,
    );
    await expect(
      store.consume({ ...event, eventId: "" }, new Date()),
    ).rejects.toThrow(/eventId/i);
    store.close();
  });
});
