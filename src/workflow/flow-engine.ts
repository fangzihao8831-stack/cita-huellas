import {
  BookingCaseStatus,
  PageState,
  RunOutcome,
} from "../domain/index.js";
import type { ErrorEvidence } from "../errors/index.js";
import type { PageCapabilities } from "../recognition/index.js";

interface FlowHandlerReference {
  readonly id: string;
}

interface FlowActionResult {
  readonly marker: string;
  readonly changed: boolean;
}

export interface FlowResult {
  readonly outcome: RunOutcome;
  readonly bookingCaseStatus: BookingCaseStatus;
  readonly reason: string;
  readonly transitions: number;
}

interface ErrorTransitionResult {
  readonly outcome: RunOutcome;
  readonly bookingCaseStatus: BookingCaseStatus;
}

interface ConfirmedTerminalOutcome {
  readonly outcome: RunOutcome.CONFIRMED;
  readonly bookingCaseStatus: BookingCaseStatus.CONFIRMED;
}

export interface FlowRuntime {
  heartbeat(): Promise<void>;
  captureErrorEvidence(): Promise<ErrorEvidence | null>;
  classifyAndTransitionError(evidence: ErrorEvidence): Promise<ErrorTransitionResult>;
  extractCapabilities(): Promise<PageCapabilities>;
  recognize(capabilities: PageCapabilities): PageState;
  resolveHandler(
    state: PageState,
    capabilities: PageCapabilities,
  ): FlowHandlerReference;
  verifyPrecondition(handler: FlowHandlerReference): Promise<boolean>;
  execute(handler: FlowHandlerReference): Promise<FlowActionResult>;
  waitForStablePage(): Promise<void>;
  verifyPostcondition(
    handler: FlowHandlerReference,
    action: FlowActionResult,
  ): Promise<boolean>;
  checkpoint(checkpoint: {
    state: PageState;
    handlerId: string;
    marker: string;
    fingerprint: string;
    transition: number;
  }): Promise<void>;
  confirmationOutcome(state: PageState): ConfirmedTerminalOutcome;
  fingerprint(capabilities: PageCapabilities): string;
  now(): number;
}

export interface FlowLimits {
  readonly deadlineMs: number;
  readonly maxTransitions: number;
  readonly maxStateDwellMs: number;
  readonly maxNoProgress: number;
}

function stalled(reason: string, transitions: number): FlowResult {
  return {
    outcome: RunOutcome.FLOW_STALLED,
    bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
    reason,
    transitions,
  };
}

class FlowDeadlineExceededError extends Error {
  public constructor() {
    super("flow deadline exceeded");
    this.name = "FlowDeadlineExceededError";
  }
}

function terminalResult(
  runtime: FlowRuntime,
  state: PageState,
  transitions: number,
): FlowResult | null {
  if (state === PageState.NO_SLOTS || state === PageState.NO_AVAILABILITY) {
    return {
      outcome: RunOutcome.RETRY_SCHEDULED,
      bookingCaseStatus: BookingCaseStatus.WAITING_RETRY,
      reason: "NO_SLOTS",
      transitions,
    };
  }
  if (
    state === PageState.INTERACTION_GATE ||
    state === PageState.INTERACTION_REQUIRED
  ) {
    return {
      outcome: RunOutcome.ACTION_REQUIRED,
      bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
      reason: "INTERACTION_REQUIRED",
      transitions,
    };
  }
  if (
    state === PageState.CONFIRMED ||
    state === PageState.CONFIRMATION ||
    state === PageState.RECEIPT
  ) {
    const confirmation = runtime.confirmationOutcome(state);
    if (
      confirmation.outcome !== RunOutcome.CONFIRMED ||
      confirmation.bookingCaseStatus !== BookingCaseStatus.CONFIRMED
    ) {
      return {
        outcome: RunOutcome.VALIDATION_ERROR,
        bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
        reason: "TERMINAL_OUTCOME_INVALID",
        transitions,
      };
    }
    return {
      ...confirmation,
      reason: "CONFIRMATION_PERSISTED",
      transitions,
    };
  }
  return null;
}

export class FlowEngine {
  constructor(private readonly runtime: FlowRuntime) {}

  async run(limits: FlowLimits): Promise<FlowResult> {
    if (
      !Number.isFinite(limits.deadlineMs) ||
      limits.deadlineMs <= 0 ||
      !Number.isSafeInteger(limits.maxTransitions) ||
      limits.maxTransitions <= 0 ||
      !Number.isFinite(limits.maxStateDwellMs) ||
      limits.maxStateDwellMs <= 0 ||
      !Number.isSafeInteger(limits.maxNoProgress) ||
      limits.maxNoProgress <= 0
    ) {
      throw new TypeError("flow limits must be positive finite values");
    }
    const startedAt = this.runtime.now();
    const wallDeadlineAt = Date.now() + limits.deadlineMs;
    let stateEnteredAt = startedAt;
    let previousState: PageState | null = null;
    let previousProgress = "";
    let noProgress = 0;

    let activeTransition = 0;
    try {
    for (let transition = 0; transition < limits.maxTransitions; transition += 1) {
      activeTransition = transition;
      const now = this.runtime.now();
      if (now - startedAt > limits.deadlineMs) {
        return stalled("DEADLINE_EXCEEDED", transition);
      }

      await this.bounded(() => this.runtime.heartbeat(), wallDeadlineAt);
      const errorEvidence = await this.bounded(
        () => this.runtime.captureErrorEvidence(),
        wallDeadlineAt,
      );
      if (errorEvidence) {
        const error = await this.bounded(
          () => this.runtime.classifyAndTransitionError(errorEvidence),
          wallDeadlineAt,
        );
        return { ...error, reason: "ERROR_TRANSITION", transitions: transition };
      }

      const capabilities = await this.bounded(
        () => this.runtime.extractCapabilities(),
        wallDeadlineAt,
      );
      const state = this.runtime.recognize(capabilities);
      if (state === PageState.UNKNOWN_PAGE || state === PageState.AMBIGUOUS_PAGE) {
        return {
          outcome: RunOutcome.VALIDATION_ERROR,
          bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
          reason: state,
          transitions: transition,
        };
      }
      const terminal = terminalResult(this.runtime, state, transition);
      if (terminal) return terminal;
      if (state !== previousState) stateEnteredAt = now;
      if (now - stateEnteredAt > limits.maxStateDwellMs) {
        return stalled("STATE_DWELL_LIMIT", transition);
      }

      const handler = this.runtime.resolveHandler(state, capabilities);
      if (!(await this.bounded(
        () => this.runtime.verifyPrecondition(handler),
        wallDeadlineAt,
      ))) {
        return {
          outcome: RunOutcome.VALIDATION_ERROR,
          bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
          reason: "PRECONDITION_FAILED",
          transitions: transition,
        };
      }
      const action = await this.bounded(
        () => this.runtime.execute(handler),
        wallDeadlineAt,
      );
      await this.bounded(() => this.runtime.waitForStablePage(), wallDeadlineAt);
      if (!(await this.bounded(
        () => this.runtime.verifyPostcondition(handler, action),
        wallDeadlineAt,
      ))) {
        return {
          outcome: RunOutcome.VALIDATION_ERROR,
          bookingCaseStatus: BookingCaseStatus.ACTION_REQUIRED,
          reason: "POSTCONDITION_FAILED",
          transitions: transition + 1,
        };
      }

      const fingerprint = this.runtime.fingerprint(capabilities);
      const progress = `${state}|${action.marker}|${fingerprint}`;
      noProgress = progress === previousProgress && !action.changed ? noProgress + 1 : 0;
      await this.bounded(() => this.runtime.heartbeat(), wallDeadlineAt);
      await this.bounded(
        () => this.runtime.checkpoint({
          state,
          handlerId: handler.id,
          marker: action.marker,
          fingerprint,
          transition: transition + 1,
        }),
        wallDeadlineAt,
      );
      if (noProgress >= limits.maxNoProgress) {
        return stalled("NO_PROGRESS_LIMIT", transition + 1);
      }
      previousState = state;
      previousProgress = progress;
    }
    return stalled("TRANSITION_LIMIT", limits.maxTransitions);
    } catch (error) {
      if (error instanceof FlowDeadlineExceededError) {
        return stalled("DEADLINE_EXCEEDED", activeTransition);
      }
      throw error;
    }
  }

  private async bounded<T>(
    operation: () => Promise<T>,
    wallDeadlineAt: number,
  ): Promise<T> {
    const remaining = wallDeadlineAt - Date.now();
    if (remaining <= 0) throw new FlowDeadlineExceededError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new FlowDeadlineExceededError()), remaining);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
