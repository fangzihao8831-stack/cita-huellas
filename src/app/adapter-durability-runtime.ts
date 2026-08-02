import type {
  AdapterDurabilityRuntime,
  AdapterRunResult,
  AdapterTerminalTransitionInput,
  BeginAdapterInteractionInput,
} from "../adapters/index.js";
import { ErrorKind, RunOutcome } from "../domain/index.js";
import type { ErrorEvidence } from "../errors/index.js";
import type {
  InteractionCheckpoint,
  InteractionCheckpointState,
  InteractionResult,
  PersistedInteractionCheckpoint,
} from "../interaction/index.js";
import type { FencingToken, HeartbeatLeaseInput } from "../lease/index.js";
import type { AdapterTerminalTransitionInput as StoredTransitionInput } from "../storage/sqlite-booking-run-repository.js";
import type { PersistedCheckpoint } from "../workflow/index.js";

export interface ProductionAdapterDurabilityOptions {
  readonly fence: FencingToken;
  readonly leaseTtlMs: number;
  readonly lease: {
    heartbeat(input: HeartbeatLeaseInput): Promise<unknown>;
  };
  readonly checkpoints: {
    save(
      fence: FencingToken,
      checkpoint: PersistedCheckpoint,
      now: number,
    ): Promise<void>;
    load(fence: FencingToken, now: number): Promise<PersistedCheckpoint | null>;
  };
  readonly interactions: {
    create(input: {
      readonly fence: FencingToken;
      readonly checkpointId: string;
      readonly pageState: BeginAdapterInteractionInput["pageState"];
      readonly fingerprint: string;
      readonly deadlineAt: string;
      readonly at: string;
      readonly now: number;
    }): Promise<PersistedInteractionCheckpoint>;
    loadById(
      checkpointId: string,
      fence: FencingToken,
      now: number,
    ): Promise<PersistedInteractionCheckpoint | null>;
    settle(
      checkpoint: InteractionCheckpoint,
      result: Extract<InteractionResult, "CANCELLED" | "TIMEOUT">,
      at: Date,
    ): Promise<void>;
  };
  readonly transitions: {
    transitionFlowStalled(input: StoredTransitionInput): Promise<void>;
    transitionAdapterActionRequired(input: StoredTransitionInput): Promise<void>;
  };
  readonly captureErrorEvidence: () => Promise<ErrorEvidence | null>;
  readonly transitionError: (evidence: ErrorEvidence) => Promise<AdapterRunResult>;
  readonly clock?: () => Date;
}

function reading(clock: () => Date): { readonly date: Date; readonly now: number } {
  const date = clock();
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new TypeError("adapter durability clock returned an invalid Date");
  }
  return { date, now: date.getTime() };
}

/**
 * Production composition for the adapter durability boundary. Every method
 * closes over one immutable run/worker/version fence.
 */
export function createProductionAdapterDurability(
  options: ProductionAdapterDurabilityOptions,
): AdapterDurabilityRuntime {
  if (!Number.isFinite(options.leaseTtlMs) || options.leaseTtlMs <= 0) {
    throw new TypeError("leaseTtlMs must be positive");
  }
  const fence = Object.freeze({ ...options.fence });
  const clock = options.clock ?? (() => new Date());

  const persistTerminal = async (
    input: AdapterTerminalTransitionInput,
    kind: "STALL" | "ACTION_REQUIRED",
  ): Promise<AdapterRunResult> => {
    const current = reading(clock);
    const errorKind = kind === "STALL"
      ? input.reason === "DEADLINE_EXCEEDED"
        ? ErrorKind.NETWORK_ERROR
        : ErrorKind.PAGE_CHANGED
      : input.reason === "EXISTING_APPOINTMENT_DETECTED"
        ? ErrorKind.EXISTING_APPOINTMENT
        : input.reason.startsWith("INTERACTION") ||
            input.reason === "LIVE_INTERACTION_PROVIDER_MISSING"
          ? ErrorKind.INTERACTION_REQUIRED
          : ErrorKind.PAGE_CHANGED;
    const stored: StoredTransitionInput = {
      fence,
      at: current.date.toISOString(),
      now: current.now,
      errorKind,
    };
    if (kind === "STALL") {
      await options.transitions.transitionFlowStalled(stored);
      return { outcome: RunOutcome.FLOW_STALLED, ...input };
    }
    await options.transitions.transitionAdapterActionRequired(stored);
    return { outcome: RunOutcome.ACTION_REQUIRED, ...input };
  };

  return {
    now: () => reading(clock).now,
    heartbeat: async () => {
      const current = reading(clock);
      await options.lease.heartbeat({
        ...fence,
        now: current.now,
        ttlMs: options.leaseTtlMs,
      });
    },
    checkpoint: async (checkpoint) => {
      const current = reading(clock);
      await options.checkpoints.save(fence, checkpoint, current.now);
    },
    loadCheckpoint: async () => {
      const current = reading(clock);
      return options.checkpoints.load(fence, current.now);
    },
    beginInteraction: async (input) => {
      const current = reading(clock);
      return options.interactions.create({
        fence,
        ...input,
        at: current.date.toISOString(),
        now: current.now,
      });
    },
    interactionCheckpointState: async (
      checkpoint,
    ): Promise<InteractionCheckpointState | null> => {
      const current = reading(clock);
      const persisted = await options.interactions.loadById(
        checkpoint.checkpointId,
        fence,
        current.now,
      );
      if (
        !persisted ||
        persisted.runId !== checkpoint.runId ||
        persisted.workerId !== checkpoint.workerId ||
        persisted.leaseVersion !== checkpoint.leaseVersion ||
        persisted.deadlineAt !== checkpoint.deadlineAt
      ) return null;
      return persisted.state;
    },
    settleInteraction: async (checkpoint, result) => {
      const current = reading(clock);
      await options.interactions.settle(checkpoint, result, current.date);
    },
    transitionFlowStalled: (input) => persistTerminal(input, "STALL"),
    transitionAdapterActionRequired: (input) =>
      persistTerminal(input, "ACTION_REQUIRED"),
    captureErrorEvidence: options.captureErrorEvidence,
    transitionError: options.transitionError,
  };
}
