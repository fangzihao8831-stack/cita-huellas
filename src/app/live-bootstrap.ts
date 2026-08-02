import { RunOutcome } from "../domain/index.js";
import { KeyReferenceResolver } from "../security/encrypted-json-store.js";
import {
  LiveInputGate,
  type LiveEnvironment,
  type LivePreparation,
} from "../security/live-input-gate.js";
import {
  createDefaultProductionRuntime,
  type ProductionRuntime,
  type ProductionRuntimeExecution,
} from "./production-runtime.js";

export type LiveBootstrapGate = Pick<LiveInputGate, "prepare">;

export interface LiveBootstrapOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly gate?: LiveBootstrapGate;
  readonly runtime?: ProductionRuntime;
  readonly runtimeFactory?: (options: {
    readonly environment: NodeJS.ProcessEnv;
    readonly workspaceRoot: string;
  }) => Promise<ProductionRuntime>;
  readonly now?: Date;
  readonly writeLine?: (line: string) => void;
  /** Defaults to true; set false when an outer coordinator owns run rotation. */
  readonly waitForActionRequiredOperatorStop?: boolean;
}

type GateOutcome =
  | RunOutcome.LIVE_INPUT_MISSING
  | RunOutcome.LIVE_INPUT_INVALID
  | RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING;

const NORMAL_GATE_OUTCOMES: ReadonlySet<RunOutcome> = new Set([
  RunOutcome.LIVE_INPUT_MISSING,
  RunOutcome.LIVE_INPUT_INVALID,
  RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING,
]);

function createDefaultGate(environment: NodeJS.ProcessEnv): LiveInputGate {
  const resolver = new KeyReferenceResolver(environment);
  return new LiveInputGate({
    resolveKey: (reference) => resolver.resolve(reference),
  });
}

function writeJson(
  writeLine: (line: string) => void,
  value: Readonly<Record<string, unknown>>,
): void {
  writeLine(JSON.stringify(value));
}

function gateFailure(outcome: GateOutcome): Readonly<Record<string, unknown>> {
  return {
    schemaVersion: 1,
    RunOutcome: outcome,
    phase: "LIVE_INPUT_GATE",
    ready: false,
    browserStarted: false,
    submitted: false,
  };
}

function isGateOutcome(outcome: RunOutcome): outcome is GateOutcome {
  return NORMAL_GATE_OUTCOMES.has(outcome);
}

function runtimeOutput(
  execution: ProductionRuntimeExecution,
): Readonly<Record<string, unknown>> {
  switch (execution.kind) {
    case "RUN_RESULT":
      return {
        schemaVersion: 1,
        phase: "PRODUCTION_RUN",
        outcome: execution.result.outcome,
        reason: execution.result.reason,
        runId: execution.result.runId,
        nextRunId: execution.result.nextRunId,
        browserStarted: execution.result.browserStarted,
        submitted: execution.result.submitted,
        finalSubmitCount: execution.result.finalSubmitCount,
        cleanup: {
          contextClosed: execution.result.cleanup.contextClosed,
          leaseReleased: execution.result.cleanup.leaseReleased,
        },
      };
    case "DEPENDENCY_MISSING":
      return {
        schemaVersion: 1,
        status: "LIVE_RUNTIME_DEPENDENCY_MISSING",
        phase: "LIVE_RUNTIME_CONFIGURATION",
        missingDependencies: [...execution.missingDependencies],
        ready: false,
        browserStarted: false,
        submitted: false,
      };
    case "GATE_OUTCOME":
      return {
        schemaVersion: 1,
        RunOutcome: execution.outcome,
        phase: "PRODUCTION_RUNTIME",
        ready: false,
        browserStarted: false,
        submitted: false,
      };
  }
}

function internalError(phase: "LIVE_INPUT_GATE" | "PRODUCTION_RUNTIME") {
  return {
    schemaVersion: 1,
    RunOutcome: "INTERNAL_ERROR",
    phase,
    ready: false,
    browserStarted: false,
    submitted: false,
  } as const;
}

/**
 * Validates live inputs before creating a runtime, then executes exactly one
 * production run and emits only its redacted machine result.
 */
export async function runLiveBootstrap(
  options: LiveBootstrapOptions = {},
): Promise<number> {
  const environment = options.environment ?? process.env;
  const writeLine = options.writeLine ?? ((line: string) => console.log(line));
  let phase: "LIVE_INPUT_GATE" | "PRODUCTION_RUNTIME" = "LIVE_INPUT_GATE";
  let runtime: ProductionRuntime | null = null;
  let runtimeClosed = false;
  let runtimeCloseAttempted = false;

  try {
    const gate = options.gate ?? createDefaultGate(environment);
    const preparation: LivePreparation = await gate.prepare(
      environment as LiveEnvironment,
      options.now ?? new Date(),
    );

    if (preparation.outcome !== null) {
      if (!isGateOutcome(preparation.outcome)) {
        throw new Error("unexpected live input gate outcome");
      }
      writeJson(writeLine, gateFailure(preparation.outcome));
      return 0;
    }

    phase = "PRODUCTION_RUNTIME";
    runtime =
      options.runtime ??
      (await (options.runtimeFactory ?? createDefaultProductionRuntime)({
        environment,
        workspaceRoot: process.cwd(),
      }));
    const execution = await runtime.run(
      preparation,
      environment,
    );
    if (
      execution.kind === "RUN_RESULT" &&
      execution.result.outcome === RunOutcome.ACTION_REQUIRED &&
      (
        execution.result.reason === "SITE_ACTION_REQUIRED" ||
        execution.result.reason === "ADAPTER_ACTION_REQUIRED" ||
        execution.result.reason === "CONFIRMATION_PARSE_FAILED" ||
        execution.result.reason === "RECEIPT_SAVE_FAILED" ||
        execution.result.reason === "RUN_UNTIL_STOP" ||
        execution.result.reason?.startsWith("VERIFICATION_")
      ) &&
      execution.result.browserStarted &&
      !execution.result.cleanup.contextClosed &&
      options.waitForActionRequiredOperatorStop !== false &&
      runtime.waitUntilOperatorStops
    ) {
      await runtime.waitUntilOperatorStops();
    }
    runtimeCloseAttempted = true;
    await runtime.close();
    runtimeClosed = true;
    writeJson(writeLine, runtimeOutput(execution));
    return 0;
  } catch {
    if (runtime !== null && !runtimeClosed && !runtimeCloseAttempted) {
      try {
        runtimeCloseAttempted = true;
        await runtime.close();
        runtimeClosed = true;
      } catch {
        // A cleanup failure is represented by the single redacted error below.
      }
    }
    try {
      writeJson(writeLine, internalError(phase));
    } catch {
      // The caller receives the non-zero status even when stdout is unavailable.
    }
    return 1;
  }
}
