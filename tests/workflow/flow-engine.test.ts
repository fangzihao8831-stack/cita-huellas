import { describe, expect, it, vi } from "vitest";

import { BookingCaseStatus, PageState, RunOutcome } from "../../src/domain/index.js";
import { emptyCapabilities } from "../../src/recognition/capabilities.js";
import { FlowEngine, type FlowRuntime } from "../../src/workflow/flow-engine.js";

function runtime(overrides: Partial<FlowRuntime> = {}): FlowRuntime {
  return {
    heartbeat: vi.fn(async () => undefined),
    captureErrorEvidence: vi.fn(async () => null),
    classifyAndTransitionError: vi.fn(async () => ({
      outcome: RunOutcome.RETRY_SCHEDULED,
      bookingCaseStatus: BookingCaseStatus.WAITING_RETRY,
    })),
    extractCapabilities: vi.fn(async () => emptyCapabilities()),
    recognize: vi.fn(() => PageState.PROVINCE),
    resolveHandler: vi.fn(() => ({ id: "province" })),
    verifyPrecondition: vi.fn(async () => true),
    execute: vi.fn(async () => ({ marker: "selected", changed: true })),
    waitForStablePage: vi.fn(async () => undefined),
    verifyPostcondition: vi.fn(async () => true),
    checkpoint: vi.fn(async () => undefined),
    confirmationOutcome: vi.fn(() => ({
      outcome: RunOutcome.CONFIRMED as const,
      bookingCaseStatus: BookingCaseStatus.CONFIRMED as const,
    })),
    fingerprint: vi.fn(() => "safe-fingerprint"),
    now: vi.fn(() => 0),
    ...overrides,
  };
}

describe("FlowEngine", () => {
  it("classifies pending errors before extracting page capabilities", async () => {
    const calls: string[] = [];
    const run = runtime({
      captureErrorEvidence: async () => {
        calls.push("capture-error");
        return { httpStatus: 503 };
      },
      classifyAndTransitionError: async () => {
        calls.push("classify-error");
        return {
          outcome: RunOutcome.RETRY_SCHEDULED,
          bookingCaseStatus: BookingCaseStatus.WAITING_RETRY,
        };
      },
      extractCapabilities: async () => {
        calls.push("extract-capabilities");
        return emptyCapabilities();
      },
    });
    const result = await new FlowEngine(run).run({
      deadlineMs: 10_000,
      maxTransitions: 10,
      maxStateDwellMs: 5_000,
      maxNoProgress: 3,
    });
    expect(result.outcome).toBe(RunOutcome.RETRY_SCHEDULED);
    expect(calls).toEqual(["capture-error", "classify-error"]);
  });

  it("requires a verified postcondition for every action", async () => {
    const run = runtime({ verifyPostcondition: async () => false });
    const result = await new FlowEngine(run).run({
      deadlineMs: 10_000,
      maxTransitions: 10,
      maxStateDwellMs: 5_000,
      maxNoProgress: 3,
    });
    expect(result).toMatchObject({
      outcome: RunOutcome.VALIDATION_ERROR,
      bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
      reason: "POSTCONDITION_FAILED",
    });
  });

  it("checkpoints only after the postcondition succeeds", async () => {
    const checkpoint = vi.fn(async () => undefined);
    let recognition = 0;
    const run = runtime({
      checkpoint,
      recognize: () =>
        recognition++ === 0 ? PageState.PROVINCE : PageState.RECEIPT,
    });
    const result = await new FlowEngine(run).run({
      deadlineMs: 10_000,
      maxTransitions: 10,
      maxStateDwellMs: 5_000,
      maxNoProgress: 3,
    });
    expect(result.outcome).toBe(RunOutcome.CONFIRMED);
    expect(checkpoint).toHaveBeenCalledOnce();
  });

  it("terminates on deadline instead of looping", async () => {
    let time = 0;
    const run = runtime({
      now: () => (time += 6_000),
      recognize: () => PageState.PROVINCE,
    });
    const result = await new FlowEngine(run).run({
      deadlineMs: 5_000,
      maxTransitions: 100,
      maxStateDwellMs: 100_000,
      maxNoProgress: 10,
    });
    expect(result).toMatchObject({
      outcome: RunOutcome.FLOW_STALLED,
      bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
      reason: "DEADLINE_EXCEEDED",
    });
  });

  it("terminates after repeated lack of progress", async () => {
    const run = runtime({
      recognize: () => PageState.PROVINCE,
      execute: async () => ({ marker: "unchanged", changed: false }),
    });
    const result = await new FlowEngine(run).run({
      deadlineMs: 10_000,
      maxTransitions: 100,
      maxStateDwellMs: 100_000,
      maxNoProgress: 2,
    });
    expect(result).toMatchObject({
      outcome: RunOutcome.FLOW_STALLED,
      reason: "NO_PROGRESS_LIMIT",
    });
  });

  it.each([PageState.NO_SLOTS, PageState.NO_AVAILABILITY])(
    "maps %s to the retry-scheduled contract without resolving a handler",
    async (terminalState) => {
    const run = runtime({ recognize: () => terminalState });
    const result = await new FlowEngine(run).run({
      deadlineMs: 10_000,
      maxTransitions: 10,
      maxStateDwellMs: 5_000,
      maxNoProgress: 3,
    });
    expect(result).toMatchObject({
      outcome: RunOutcome.RETRY_SCHEDULED,
      bookingCaseStatus: BookingCaseStatus.WAITING_RETRY,
      reason: "NO_SLOTS",
    });
    expect(run.resolveHandler).not.toHaveBeenCalled();
    expect(run.confirmationOutcome).not.toHaveBeenCalled();
    },
  );

  it("rejects a legacy recovered-existing outcome at a confirmed terminal", async () => {
    const run = runtime({
      recognize: () => PageState.RECEIPT,
      confirmationOutcome: () => ({
        outcome: RunOutcome.RECOVERED_EXISTING,
        bookingCaseStatus: BookingCaseStatus.CONFIRMED,
      }) as unknown as ReturnType<FlowRuntime["confirmationOutcome"]>,
    });
    await expect(
      new FlowEngine(run).run({
        deadlineMs: 10_000,
        maxTransitions: 10,
        maxStateDwellMs: 5_000,
        maxNoProgress: 3,
      }),
    ).resolves.toMatchObject({
      outcome: RunOutcome.VALIDATION_ERROR,
      bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
      reason: "TERMINAL_OUTCOME_INVALID",
    });
  });

  it("maps INTERACTION_GATE to typed action-required and never CONFIRMED", async () => {
    const run = runtime({ recognize: () => PageState.INTERACTION_GATE });
    const result = await new FlowEngine(run).run({
      deadlineMs: 10_000,
      maxTransitions: 10,
      maxStateDwellMs: 5_000,
      maxNoProgress: 3,
    });
    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
      reason: "INTERACTION_REQUIRED",
    });
    expect(run.confirmationOutcome).not.toHaveBeenCalled();
  });

  it("heartbeats before observation and again before the fenced checkpoint", async () => {
    const calls: string[] = [];
    const run = runtime({
      heartbeat: async () => { calls.push("heartbeat"); },
      captureErrorEvidence: async () => { calls.push("errors"); return null; },
      extractCapabilities: async () => { calls.push("capabilities"); return emptyCapabilities(); },
      checkpoint: async () => { calls.push("checkpoint"); },
      recognize: () => PageState.PROVINCE,
    });
    await new FlowEngine(run).run({
      deadlineMs: 10_000,
      maxTransitions: 1,
      maxStateDwellMs: 5_000,
      maxNoProgress: 3,
    });
    expect(calls).toEqual([
      "heartbeat",
      "errors",
      "capabilities",
      "heartbeat",
      "checkpoint",
    ]);
  });

  it("bounds a handler action that never settles by the total wall deadline", async () => {
    const run = runtime({
      recognize: () => PageState.PROVINCE,
      execute: () => new Promise(() => undefined),
      now: () => 0,
    });
    const started = Date.now();
    const result = await new FlowEngine(run).run({
      deadlineMs: 25,
      maxTransitions: 10,
      maxStateDwellMs: 5_000,
      maxNoProgress: 3,
    });
    expect(result).toMatchObject({
      outcome: RunOutcome.FLOW_STALLED,
      reason: "DEADLINE_EXCEEDED",
    });
    expect(Date.now() - started).toBeLessThan(500);
  });
});
