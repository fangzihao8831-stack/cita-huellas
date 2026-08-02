import { describe, expect, it, vi } from "vitest";

import { createProductionAdapterDurability } from "../../src/app/index.js";
import { ErrorKind, PageState, RunOutcome } from "../../src/domain/index.js";

describe("createProductionAdapterDurability", () => {
  it("binds every checkpoint, heartbeat, interaction and stall transition to one exact worker fence", async () => {
    const fence = {
      bookingCaseId: "case-1",
      runId: "run-1",
      workerId: "worker-1",
      leaseVersion: 7,
    };
    const lease = { heartbeat: vi.fn(async () => undefined) };
    const checkpoints = {
      save: vi.fn(async () => undefined),
      load: vi.fn(async () => null),
    };
    const interactionCheckpoint = {
      checkpointId: "checkpoint-1",
      runId: fence.runId,
      workerId: fence.workerId,
      leaseVersion: fence.leaseVersion,
      deadlineAt: "2026-07-20T10:05:00.000Z",
      pageState: PageState.INTERACTION_GATE as const,
      state: "WAITING" as const,
      fingerprint: `sha256:${"a".repeat(64)}`,
    };
    const interactions = {
      create: vi.fn(async () => interactionCheckpoint),
      loadById: vi.fn(async () => ({ ...interactionCheckpoint, state: "COMPLETED" as const })),
      settle: vi.fn(async () => undefined),
    };
    const transitions = {
      transitionFlowStalled: vi.fn(async () => undefined),
      transitionAdapterActionRequired: vi.fn(async () => undefined),
    };
    const runtime = createProductionAdapterDurability({
      fence,
      lease,
      leaseTtlMs: 60_000,
      checkpoints,
      interactions,
      transitions,
      captureErrorEvidence: async () => null,
      transitionError: async () => ({
        outcome: RunOutcome.VALIDATION_ERROR,
        finalState: PageState.SITE_ERROR,
        transitions: 0,
        lastMarker: null,
      }),
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
    });
    const workflowCheckpoint = {
      state: PageState.INFORMATION,
      handlerId: "handler",
      marker: "marker",
      fingerprint: `sha256:${"b".repeat(64)}`,
      transition: 1,
    };

    await runtime.heartbeat();
    await runtime.checkpoint(workflowCheckpoint);
    await runtime.loadCheckpoint!();
    await expect(
      runtime.beginInteraction!({
        checkpointId: interactionCheckpoint.checkpointId,
        pageState: PageState.INTERACTION_GATE,
        fingerprint: interactionCheckpoint.fingerprint,
        deadlineAt: interactionCheckpoint.deadlineAt,
      }),
    ).resolves.toEqual(interactionCheckpoint);
    await expect(
      runtime.interactionCheckpointState!(interactionCheckpoint),
    ).resolves.toBe("COMPLETED");
    await runtime.settleInteraction!(interactionCheckpoint, "TIMEOUT");
    await runtime.transitionFlowStalled!({
      finalState: PageState.INFORMATION,
      transitions: 2,
      lastMarker: "marker",
      reason: "STATE_DWELL_LIMIT",
    });
    await runtime.transitionAdapterActionRequired!({
      finalState: PageState.INTERACTION_GATE,
      transitions: 2,
      lastMarker: "marker",
      reason: "INTERACTION_PROVIDER_FAILED",
    });
    await runtime.transitionAdapterActionRequired!({
      finalState: PageState.INFORMATION,
      transitions: 2,
      lastMarker: "marker",
      reason: "EXISTING_APPOINTMENT_DETECTED",
    });

    expect(lease.heartbeat).toHaveBeenCalledWith({
      ...fence,
      now: Date.parse("2026-07-20T10:00:00.000Z"),
      ttlMs: 60_000,
    });
    expect(checkpoints.save).toHaveBeenCalledWith(
      fence,
      workflowCheckpoint,
      Date.parse("2026-07-20T10:00:00.000Z"),
    );
    expect(checkpoints.load).toHaveBeenCalledWith(
      fence,
      Date.parse("2026-07-20T10:00:00.000Z"),
    );
    expect(interactions.create).toHaveBeenCalledWith(
      expect.objectContaining({ fence, checkpointId: "checkpoint-1" }),
    );
    expect(transitions.transitionFlowStalled).toHaveBeenCalledWith(
      expect.objectContaining({ fence, errorKind: ErrorKind.PAGE_CHANGED }),
    );
    expect(transitions.transitionAdapterActionRequired).toHaveBeenCalledWith(
      expect.objectContaining({
        fence,
        errorKind: ErrorKind.INTERACTION_REQUIRED,
      }),
    );
    expect(transitions.transitionAdapterActionRequired).toHaveBeenCalledWith(
      expect.objectContaining({
        fence,
        errorKind: ErrorKind.EXISTING_APPOINTMENT,
      }),
    );
  });
});
