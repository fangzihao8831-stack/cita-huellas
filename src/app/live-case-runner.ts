import { pathToFileURL } from "node:url";

import type { BatchAttemptOutcome } from "../batch/index.js";
import type { RunUntilCheckpoint } from "../adapters/index.js";
import {
  ErrorKind,
  PageState,
  type BookingCase,
} from "../domain/index.js";
import type { BrowserStatusEvent } from "../notifications/index.js";
import type {
  PageChangeObservation,
  PageChangeObserver,
} from "../observability/index.js";
import type { LiveBootstrapOptions } from "./live-bootstrap.js";
import type { ProductionRuntime } from "./production-runtime.js";

export interface PreparedLiveCase {
  readonly caseId: string;
  readonly interactionEventUri: string;
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly bookingKey: string;
}

export interface LiveCaseRouteAdapter {
  readonly kind: "DIRECT" | "PROXY";
  environment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

export interface PreparedLiveCaseExecutor {
  run(options: LiveBootstrapOptions): Promise<number>;
}

export interface PreparedLiveCaseRuntimeAdapter {
  create(options: {
    readonly environment: NodeJS.ProcessEnv;
    readonly workspaceRoot: string;
    readonly pageChangeObserver: PageChangeObserver;
  }): Promise<ProductionRuntime>;
}

export interface PreparedLiveCaseRepositories {
  readCase(caseId: string): Promise<BookingCase | null>;
  readRunErrorKind(runId: string): Promise<ErrorKind | null>;
  hasCompletedReceipt(bookingCase: BookingCase | null): Promise<boolean>;
  discardUnclaimedForCase?(caseId: string): Promise<void>;
}

export interface LiveCaseNotificationAdapter extends PageChangeObserver {
  readonly statusEnabled?: boolean;
  publish(event: BrowserStatusEvent): void;
  flush(): Promise<void>;
  drainBooked(): Promise<void>;
}

export type PreparedLiveCaseOutcome =
  | BatchAttemptOutcome
  | "RUN_UNTIL_STOPPED"
  | "CONFIGURATION_INVALID";

export interface PreparedLiveCaseRunResult {
  readonly exitCode: number;
  readonly outcome: PreparedLiveCaseOutcome;
  readonly nextEligibleAt?: number;
}

export interface PreparedLiveCaseRunInput {
  readonly preparedCase: PreparedLiveCase;
  readonly baseEnvironment?: NodeJS.ProcessEnv;
  readonly route?: LiveCaseRouteAdapter;
  readonly signal?: AbortSignal;
  readonly waitForActionRequiredOperatorStop?: boolean;
  readonly runtimeOwnership?: "EXECUTOR" | "RUNNER";
  readonly inspectionHoldMs?: number;
  readonly runUntil?: RunUntilCheckpoint;
  readonly drainBeforeRun?: boolean;
  readonly trackCaseState?: boolean;
  readonly checkCompletedReceipt?: boolean;
  readonly writeLine?: (line: string) => void;
  readonly writeNavigationLine?: (line: string) => void;
  readonly writeLifecycleLine?: (line: string) => void;
}

export interface PreparedLiveCaseRunner {
  run(input: PreparedLiveCaseRunInput): Promise<PreparedLiveCaseRunResult>;
}

export function createPreparedLiveCaseRunner(dependencies: {
  readonly executor: PreparedLiveCaseExecutor;
  readonly runtime: PreparedLiveCaseRuntimeAdapter;
  readonly repositories: PreparedLiveCaseRepositories;
  readonly notifications?: LiveCaseNotificationAdapter | null;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}): PreparedLiveCaseRunner {
  return {
    run: (input) => runPreparedLiveCase(input, dependencies),
  };
}

async function runPreparedLiveCase(
  input: PreparedLiveCaseRunInput,
  dependencies: {
    readonly executor: PreparedLiveCaseExecutor;
    readonly runtime: PreparedLiveCaseRuntimeAdapter;
    readonly repositories: PreparedLiveCaseRepositories;
    readonly notifications?: LiveCaseNotificationAdapter | null;
    readonly sleep?: (milliseconds: number) => Promise<void>;
  },
): Promise<PreparedLiveCaseRunResult> {
  const notifications = dependencies.notifications ?? null;
  if (input.drainBeforeRun !== false) {
    await notifications?.drainBooked();
  }
  const trackCaseState = input.trackCaseState !== false;
  const before = trackCaseState
    ? await dependencies.repositories.readCase(input.preparedCase.caseId)
    : null;
  if (
    input.runUntil === undefined &&
    input.checkCompletedReceipt !== false &&
    await dependencies.repositories.hasCompletedReceipt(before)
  ) {
    await dependencies.repositories.discardUnclaimedForCase?.(
      input.preparedCase.caseId,
    );
    await notifications?.drainBooked();
    return { exitCode: 0, outcome: "CONFIRMED" };
  }

  const preparedEnvironment = environmentForPreparedCase(
    input.preparedCase,
    input.baseEnvironment,
    input.runUntil,
  );
  const environment = input.route?.environment(preparedEnvironment) ??
    preparedEnvironment;
  const routeKind = input.route?.kind ??
    (environment.CITA_REQUIRE_PROXY === "1" ? "PROXY" : "DIRECT");
  const lines: string[] = [];
  const observer = createPageChangeObserver(
    notifications,
    input.writeNavigationLine,
  );
  const statusTimer = notifications === null ||
      notifications.statusEnabled === false
    ? null
    : setInterval(() => notifications.publish({ kind: "TICK" }), 1_000);
  let activeRuntime: ProductionRuntime | null = null;
  let runtimeClosePromise: Promise<void> | null = null;
  const runtimeOwnership = input.runtimeOwnership ?? "RUNNER";
  let restartImmediately = false;
  const closeRuntime = (): Promise<void> => {
    if (runtimeClosePromise !== null) return runtimeClosePromise;
    const runtime = activeRuntime;
    if (runtime === null) return Promise.resolve();
    runtimeClosePromise = runtime.close();
    return runtimeClosePromise;
  };
  const closeOnAbort = () => {
    void closeRuntime().catch(() => undefined);
  };
  input.signal?.addEventListener("abort", closeOnAbort, { once: true });

  try {
    const exitCode = await dependencies.executor.run({
      environment,
      waitForActionRequiredOperatorStop:
        input.waitForActionRequiredOperatorStop ?? true,
      writeLine: (line) => {
        lines.push(line);
        input.writeLine?.(line);
      },
      runtimeFactory: async (options) => {
        const runtime = await dependencies.runtime.create({
          ...options,
          pageChangeObserver: observer,
        });
        activeRuntime = runtime;
        if (input.signal?.aborted) await closeRuntime();
        return runtimeOwnership === "RUNNER"
          ? outerOwnedRuntime(runtime)
          : runtime;
      },
    });
    await dependencies.repositories.discardUnclaimedForCase?.(
      input.preparedCase.caseId,
    );
    const line = parseProductionLine(lines);
    if (
      exitCode !== 0 ||
      line.phase === "LIVE_INPUT_GATE" ||
      line.phase === "PRODUCTION_RUNTIME" ||
      line.phase === undefined
    ) {
      return { exitCode, outcome: "CONFIGURATION_INVALID" };
    }

    if (
      line.outcome === "ACTION_REQUIRED" &&
      (
        line.reason === "CONFIRMATION_PARSE_FAILED" ||
        line.reason === "RECEIPT_SAVE_FAILED"
      )
    ) {
      return { exitCode, outcome: "ACTION_REQUIRED" };
    }
    const after = trackCaseState
      ? await dependencies.repositories.readCase(input.preparedCase.caseId)
      : null;
    if (
      input.runUntil === undefined &&
      input.checkCompletedReceipt !== false &&
      await dependencies.repositories.hasCompletedReceipt(after)
    ) {
      await notifications?.drainBooked();
      return { exitCode, outcome: "CONFIRMED" };
    }
    if (line.reason === "RUN_UNTIL_STOP") {
      return { exitCode, outcome: "RUN_UNTIL_STOPPED" };
    }
    if (line.reason === "NO_SLOTS") {
      notifications?.publish({
        kind: "PAGE_STATE",
        state: PageState.NO_SLOTS,
      });
      return {
        exitCode,
        outcome: "NO_SLOTS",
        ...(after?.nextRunAt === null || after?.nextRunAt === undefined
          ? {}
          : { nextEligibleAt: Date.parse(after.nextRunAt) }),
      };
    }

    const errorKind =
      typeof line.runId === "string" &&
        (trackCaseState || notifications?.statusEnabled !== false)
      ? await dependencies.repositories.readRunErrorKind(line.runId)
      : null;
    publishBrowserFailure(
      notifications,
      errorKind,
      routeKind,
      trackCaseState,
    );
    const outcome = attemptOutcomeFor(errorKind);
    restartImmediately = outcome === "PAGE_REJECTED";
    return { exitCode, outcome };
  } catch (error) {
    notifications?.publish({ kind: "LOAD_FAILED" });
    throw error;
  } finally {
    input.signal?.removeEventListener("abort", closeOnAbort);
    const runtimeToClose = activeRuntime as ProductionRuntime | null;
    const holdMs = input.inspectionHoldMs ?? 0;
    if (
      runtimeOwnership === "RUNNER" &&
      runtimeToClose !== null &&
      holdMs > 0 &&
      !restartImmediately &&
      !input.signal?.aborted
    ) {
      input.writeLifecycleLine?.(JSON.stringify({
        schemaVersion: 1,
        phase: "BATCH_RUN",
        event: "INSPECTION_HOLD",
        holdMs,
      }));
      await (dependencies.sleep ?? delay)(holdMs);
    }
    let cleanupFailure: unknown;
    if (runtimeOwnership === "RUNNER") {
      try {
        await closeRuntime();
      } catch (error) {
        cleanupFailure = error;
      }
    }
    if (statusTimer !== null) clearInterval(statusTimer);
    notifications?.publish({ kind: "RUN_ENDED" });
    try {
      await notifications?.flush();
      await notifications?.drainBooked();
    } catch (error) {
      cleanupFailure ??= error;
    }
    if (cleanupFailure !== undefined) throw cleanupFailure;
  }
}

function environmentForPreparedCase(
  preparedCase: PreparedLiveCase,
  baseEnvironment: NodeJS.ProcessEnv = process.env,
  runUntil?: RunUntilCheckpoint,
): NodeJS.ProcessEnv {
  return {
    ...baseEnvironment,
    LIVE_ACCEPTANCE: "YES",
    BOOKING_CASE_URI: preparedCase.bookingCaseUri,
    BOOKING_CASE_KEY_REF: pathToFileURL(preparedCase.bookingCaseKeyPath).href,
    BOOKING_CASE_KEY: preparedCase.bookingKey,
    BOOKING_CASE_ID: preparedCase.caseId,
    INTERACTION_PROVIDER_KIND: "PRODUCTION",
    INTERACTION_PROVIDER_URI: preparedCase.interactionEventUri,
    ...(runUntil === undefined ? {} : { CITA_RUN_UNTIL: runUntil }),
  };
}

function outerOwnedRuntime(runtime: ProductionRuntime): ProductionRuntime {
  return {
    run: runtime.run.bind(runtime),
    ...(runtime.waitUntilOperatorStops === undefined
      ? {}
      : {
          waitUntilOperatorStops: runtime.waitUntilOperatorStops.bind(runtime),
        }),
    close: async () => undefined,
  };
}

function createPageChangeObserver(
  notifications: LiveCaseNotificationAdapter | null,
  writeNavigationLine: ((line: string) => void) | undefined,
): PageChangeObserver {
  return {
    observe: async (input: PageChangeObservation) => {
      if (writeNavigationLine !== undefined) {
        const capabilities = Object.entries(input.capabilities.evidence)
          .filter(([, evidence]) => evidence.length > 0)
          .map(([name]) => name);
        writeNavigationLine(JSON.stringify({
          schemaVersion: 1,
          phase: "NAVIGATION_STATE",
          observationPhase: input.phase,
          transition: input.transition,
          state: input.state,
          path: input.capabilities.path,
          capabilities,
        }));
      }
      await notifications?.observe(input);
    },
  };
}

interface ProductionLine {
  readonly phase?: unknown;
  readonly outcome?: unknown;
  readonly reason?: unknown;
  readonly runId?: unknown;
}

function parseProductionLine(lines: readonly string[]): ProductionLine {
  for (const line of [...lines].reverse()) {
    try {
      const value = JSON.parse(line) as ProductionLine;
      if (
        value.phase === "PRODUCTION_RUN" ||
        value.phase === "LIVE_INPUT_GATE" ||
        value.phase === "PRODUCTION_RUNTIME"
      ) return value;
    } catch {
      // Non-JSON diagnostics are not production results.
    }
  }
  return {};
}

function attemptOutcomeFor(errorKind: ErrorKind | null): BatchAttemptOutcome {
  switch (errorKind) {
    case ErrorKind.PROXY_TRANSPORT_ERROR:
      return "PROXY_NO_RESPONSE";
    case ErrorKind.BLOCKED:
      return "PAGE_REJECTED";
    case ErrorKind.RATE_LIMITED:
      return "RATE_LIMITED";
    case ErrorKind.NETWORK_ERROR:
    case ErrorKind.UNKNOWN_NETWORK:
    case ErrorKind.ORIGIN_ERROR:
    case ErrorKind.SITE_UNAVAILABLE:
      return "TARGET_TIMEOUT";
    case ErrorKind.EXISTING_APPOINTMENT:
      return "EXISTING_APPOINTMENT";
    default:
      return "OTHER_FAILURE";
  }
}

function publishBrowserFailure(
  notifications: LiveCaseNotificationAdapter | null,
  errorKind: ErrorKind | null,
  route: "DIRECT" | "PROXY",
  publishUnknownFailure: boolean,
): void {
  if (notifications === null) return;
  if (errorKind === null) {
    if (publishUnknownFailure) {
      notifications.publish({ kind: "LOAD_FAILED" });
    }
    return;
  }
  switch (errorKind) {
    case ErrorKind.BLOCKED:
      notifications.publish({ kind: "HTTP_STATUS", status: 403 });
      return;
    case ErrorKind.RATE_LIMITED:
      notifications.publish({ kind: "HTTP_STATUS", status: 429 });
      return;
    case ErrorKind.PROXY_TRANSPORT_ERROR:
      notifications.publish({ kind: "NETWORK_TIMEOUT", route: "PROXY" });
      return;
    case ErrorKind.NETWORK_ERROR:
    case ErrorKind.UNKNOWN_NETWORK:
    case ErrorKind.ORIGIN_ERROR:
      notifications.publish({ kind: "NETWORK_TIMEOUT", route });
      return;
    case ErrorKind.SITE_UNAVAILABLE:
      notifications.publish({ kind: "SITE_UNAVAILABLE" });
      return;
    case ErrorKind.PAGE_CHANGED:
    case ErrorKind.AMBIGUOUS_PAGE:
    case ErrorKind.INTERACTION_REQUIRED:
    case ErrorKind.EXISTING_APPOINTMENT:
      notifications.publish({ kind: "TICK" });
      return;
    default:
      notifications.publish({ kind: "LOAD_FAILED" });
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
