import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BatchAlreadyRunningError,
  BatchStateStore,
  FatalBatchAttemptError,
  LiveBatchCoordinator,
  acquireBatchRunLock,
  findBoundBatchApplicantCheckpoint,
  type BatchAttemptResult,
} from "../src/batch/index.js";
import {
  createDefaultProductionRuntime,
  createLiveNotificationResources,
  createLiveBatchReporter,
  createLiveStateRepositoryAdapter,
  createPreparedLiveCaseRunner,
  configuredBatchInspectionHoldMs,
  deriveProductionSubkeys,
  enabledLiveCaseConfigs,
  normalizeLiveCases,
  assertLiveApplicantBindings,
  parseRunUntilCheckpoint,
  parseStartCaseLimit,
  createStartCaseScope,
  limitStartCases,
  retainStartCaseScope,
  createRunUntilBatchPolicy,
  advanceLiveTarget,
  type LiveCaseConfig,
  type LiveRunConfig,
  type RunUntilCheckpoint,
} from "../src/app/index.js";
import { BookingCaseStatus } from "../src/domain/index.js";
import {
  LiveNetworkRoutePool,
  createLiveNetworkRoutes,
  liveNetworkModeIncludesDirect,
  liveNetworkModeUsesProxy,
  parseLiveNetworkSettings,
  type LiveNetworkRouteLease,
} from "../src/network/index.js";
import { VerifiedPdfExporter } from "../src/receipt/index.js";
import { SqliteScheduleStore } from "../src/scheduler/index.js";
import {
  ApplicantStatusStore,
  applicantCaseFingerprint,
  readLocalApplicants,
  type LocalApplicant,
} from "../src/security/index.js";
import { main } from "../src/index.js";
import { prepareLiveCases } from "./prepare-live-case.js";

interface ApplicantSource {
  readonly applicants: readonly LocalApplicant[];
}

interface BatchApplicantRecord {
  readonly id: string;
  readonly applicantFingerprint: string;
  readonly checkpointBinding: string;
  readonly targets: readonly {
    readonly caseId: string;
    readonly interactionEventUri: string;
    readonly targetIndex: number;
  }[];
  targetIndex: number;
  readonly targetCount: number;
  readonly targetEligibleAt: number[];
  readonly nextEligibleAt?: number;
  readonly queueSequence?: number;
  readonly confirmationPending?: boolean;
}

const workspace = process.cwd();
let batchInspectionHoldMs = 0;
let runUntil: RunUntilCheckpoint | null = null;
let caseLimit: number | null = null;
let localAppData = "";
const sourcePath = resolve(workspace, "applicant.local.json");
let configPath = "";
let applicantStatusStore: ApplicantStatusStore;
const reporterOutput = {
  isTTY: process.stdout.isTTY === true,
  writeOutput: (line: string) => console.log(line),
  writeError: (line: string) => console.error(line),
};
let reporter = createLiveBatchReporter({
  environment: {},
  ...reporterOutput,
});

let batchLock: Awaited<ReturnType<typeof acquireBatchRunLock>> | null = null;
try {
  loadWorkspaceEnvironment(join(workspace, ".env"));
  runUntil = parseRunUntilCheckpoint(process.env.CITA_RUN_UNTIL);
  caseLimit = parseStartCaseLimit(process.env.CITA_CASE_LIMIT);
  reporter = createLiveBatchReporter({
    environment: process.env,
    ...reporterOutput,
  });
  batchInspectionHoldMs = configuredBatchInspectionHoldMs(
    process.env.CITA_LIVE_INSPECTION_HOLD_MS,
  );
  localAppData = requireEnvironment("LOCALAPPDATA");
  configPath = join(
    localAppData,
    "cita-huellas-assistant",
    "live",
    "run-config.json",
  );
  applicantStatusStore = new ApplicantStatusStore({
    source: sourcePath,
    journalPath: join(
      localAppData,
      "cita-huellas-assistant",
      "live",
      "applicant-status-transaction.json",
    ),
  });
  batchLock = await acquireBatchRunLock(join(
    localAppData,
    "cita-huellas-assistant",
    "live",
    "batch-run-lock.sqlite",
  ));
  await runBatch();
} catch (error) {
  reporter.failed(batchFailureReason(error));
  process.exitCode = 1;
} finally {
  await batchLock?.release();
}

async function runBatch(): Promise<void> {
  const initialRunPolicy = createRunUntilBatchPolicy(runUntil, 1);
  if (initialRunPolicy.reconcileApplicantStatus) {
    await applicantStatusStore.reconcile();
  }
  let applicantSource = await readApplicantSource();
  const selectedApplicantIds = limitStartCases(
    applicantSource.applicants.filter(({ enabled }) => enabled),
    caseLimit,
  ).map(({ id }) => id);
  await prepareLiveCases({
    silent: true,
    activeApplicantIds: selectedApplicantIds,
  });
  applicantSource = await readApplicantSource();
  const rawConfig = JSON.parse(
    await readFile(configPath, "utf8"),
  ) as LiveRunConfig;
  if (
    rawConfig.schemaVersion === 2 &&
    Array.isArray(rawConfig.cases) &&
    rawConfig.cases.length === 0 &&
    !applicantSource.applicants.some(({ enabled }) => enabled)
  ) {
    writeBatchComplete({
      stopped: false,
      confirmedCount: 0,
      remainingCount: 0,
      routesExhausted: false,
      routes: [],
    });
    return;
  }
  let bookingKey: string | undefined;
  if (rawConfig.schemaVersion === 1) {
    bookingKey = (await readFile(rawConfig.bookingCaseKeyPath, "utf8")).trim();
  }
  let cases = await normalizeLiveCases(
    rawConfig,
    applicantSource.applicants,
    bookingKey,
  );

  if (cases.length === 0 && !applicantSource.applicants.some(({ enabled }) => enabled)) {
    writeBatchComplete({
      stopped: false,
      confirmedCount: 0,
      remainingCount: 0,
      routesExhausted: false,
      routes: [],
    });
    return;
  }

  bookingKey ??= (await readFile(rawConfig.bookingCaseKeyPath, "utf8")).trim();
  const batchMasterKey = Buffer.from(bookingKey, "base64");
  if (batchMasterKey.length !== 32) throw new Error("INVALID_BOOKING_CASE_KEY");
  const batchKeys = deriveProductionSubkeys(batchMasterKey);
  batchMasterKey.fill(0);
  const stateDatabase = join(
    localAppData,
    "cita-huellas-assistant",
    "state.sqlite",
  );
  const notifications = createLiveNotificationResources({
    environment: process.env,
    stateDatabase,
    receiptKey: batchKeys.receipt,
    workspaceRoot: workspace,
  });
  let scheduleStore: SqliteScheduleStore | null = null;
  try {
    const pdfExporter = new VerifiedPdfExporter(
      resolve(workspace, "output", "pdf"),
    );
    await notifications.drainBooked();
    await repairConfirmedReceipts({
      cases,
      applicants: applicantSource.applicants,
      rawConfig,
      bookingKey,
      pdfExporter,
      disableConfirmedApplicant: initialRunPolicy.disableConfirmedApplicant,
      drainBookedNotifications: notifications.drainBooked,
    });

    applicantSource = await readApplicantSource();
    cases = await normalizeLiveCases(
      rawConfig,
      applicantSource.applicants,
      bookingKey,
    );
    assertLiveApplicantBindings(
      cases,
      applicantSource.applicants,
      selectedApplicantIds,
    );
    const startCaseScope = createStartCaseScope(
      cases,
      enabledLiveCaseConfigs(
        cases,
        applicantSource.applicants,
        selectedApplicantIds,
      ),
      null,
    );
    const enabledCases = retainStartCaseScope(
      enabledLiveCaseConfigs(
        cases,
        applicantSource.applicants,
        selectedApplicantIds,
      ),
      startCaseScope.selectedApplicantIds,
    );
    if (enabledCases.length === 0) {
      await notifications.drainBooked();
      writeBatchComplete({
        stopped: false,
        confirmedCount: 0,
        remainingCount: 0,
        routesExhausted: false,
        routes: [],
      });
      return;
    }

    notifications.startPeriodicDrain();
    const settings = parseLiveNetworkSettings(
      JSON.parse(
        await readFile(resolve(workspace, "network.local.json"), "utf8"),
      ),
    );
    const proxies = liveNetworkModeUsesProxy(settings.networkMode)
      ? await readProxyEntries(settings.proxyFile)
      : [];
    const batchStateStore = new BatchStateStore(
      batchKeys.state,
      pathToFileURL(join(
        localAppData,
        "cita-huellas-assistant",
        "live",
        "batch-state.enc.json",
      )).href,
    );
    const restoredBatchState = await batchStateStore.load();
    const routes = createLiveNetworkRoutes(proxies, {
      includeDirect: liveNetworkModeIncludesDirect(settings.networkMode),
    });
    const routePool = new LiveNetworkRoutePool(routes, {
      cooldownMs: settings.routeCooldownSeconds * 1_000,
      ...(restoredBatchState === null
        ? {}
        : { initialState: restoredBatchState.routes }),
    });
    scheduleStore = new SqliteScheduleStore(stateDatabase, {
      encryptionKey: batchKeys.state,
    });
    const abort = new AbortController();
    const runPolicy = createRunUntilBatchPolicy(runUntil, settings.threads);
    const stop = () => abort.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const applicants: BatchApplicantRecord[] = [];
      const casesByApplicant = new Map<string, LiveCaseConfig[]>();
      for (const item of enabledCases) {
        const grouped = casesByApplicant.get(item.applicantId) ?? [];
        grouped.push(item);
        casesByApplicant.set(item.applicantId, grouped);
      }
      for (const [applicantId, applicantCases] of casesByApplicant) {
        const orderedCases = [...applicantCases].sort((left, right) =>
          (left.targetIndex ?? 0) - (right.targetIndex ?? 0)
        );
        const first = orderedCases[0]!;
        const checkpointBinding = batchApplicantCheckpointBinding(orderedCases);
        const restored = findBoundBatchApplicantCheckpoint(
          restoredBatchState,
          applicantId,
          checkpointBinding,
        );
        const targetIndex = restored?.targetIndex !== undefined &&
            restored.targetIndex < orderedCases.length
          ? restored.targetIndex
          : 0;
        const targetEligibleAt = restored?.targetEligibleAt !== undefined &&
            restored.targetEligibleAt.length === orderedCases.length
          ? [...restored.targetEligibleAt]
          : orderedCases.map(() => 0);
        applicants.push({
          id: applicantId,
          applicantFingerprint: first.applicantFingerprint,
          checkpointBinding,
          targets: orderedCases.map((item, index) => ({
            caseId: item.caseId,
            interactionEventUri: item.interactionEventUri,
            targetIndex: item.targetIndex ?? index,
          })),
          targetIndex,
          targetCount: orderedCases.length,
          targetEligibleAt,
          ...(restored === undefined
            ? {}
            : {
                nextEligibleAt: restored.nextEligibleAt,
                queueSequence: restored.sequence,
                confirmationPending: restored.confirmationPending,
              }),
        });
      }

      const activeScheduleStore = scheduleStore;
      const coordinator = new LiveBatchCoordinator<BatchApplicantRecord>({
        threads: runPolicy.threads,
        cycleDelayMs: settings.cycleDelaySeconds * 1_000,
        routePool,
        runAttempt: async (applicant, routeLease, signal) => {
          const result = await runOne(applicant, routeLease, signal, {
            rawConfig,
            bookingKey,
            pdfExporter,
            notifications,
            scheduleStore: activeScheduleStore,
          });
          if (result.outcome === "STOPPED_AT_CHECKPOINT") {
            abort.abort("run-until stop completed");
          }
          const now = Date.now();
          return advanceLiveTarget(
            applicant,
            result,
            now,
            now + settings.cycleDelaySeconds * 1_000,
          );
        },
        disableApplicant: runPolicy.disableConfirmedApplicant
          ? ({ id, applicantFingerprint }) =>
            applicantStatusStore.disable(id, applicantFingerprint)
          : async () => undefined,
        checkpoint: (checkpoint) => batchStateStore.save(checkpoint),
        event: (event) => reporter.batchEvent(event),
      });

      const result = await coordinator.run(applicants, abort.signal);
      await notifications.drainBooked();
      writeBatchComplete({
        stopped: result.stopped,
        confirmedCount: result.confirmedApplicantIds.length,
        remainingCount: result.remainingApplicantIds.length,
        routesExhausted: result.routesExhausted,
        routes: routePool.snapshot(),
      });
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  } finally {
    await notifications.close();
    scheduleStore?.close();
    batchKeys.state.fill(0);
    batchKeys.receipt.fill(0);
  }
}

async function repairConfirmedReceipts(input: {
  readonly cases: readonly LiveCaseConfig[];
  readonly applicants: readonly LocalApplicant[];
  readonly rawConfig: LiveRunConfig;
  readonly bookingKey: string;
  readonly pdfExporter: VerifiedPdfExporter;
  readonly disableConfirmedApplicant: boolean;
  readonly drainBookedNotifications: () => Promise<void>;
}): Promise<void> {
  const repositories = createLiveStateRepositoryAdapter({
    localAppData,
    bookingCaseKeyPath: input.rawConfig.bookingCaseKeyPath,
    pdfExporter: input.pdfExporter,
  });
  for (const item of input.cases) {
    const before = await repositories.readCase(item.caseId);
    if (
      before === null ||
      before.status !== BookingCaseStatus.CONFIRMED ||
      before.confirmation === null
    ) continue;

    let completed = await repositories.hasCompletedReceipt(before);
    if (!completed) {
      await main({
        environment: {
          ...process.env,
          LIVE_ACCEPTANCE: "YES",
          BOOKING_CASE_URI: input.rawConfig.bookingCaseUri,
          BOOKING_CASE_KEY_REF:
            pathToFileURL(input.rawConfig.bookingCaseKeyPath).href,
          BOOKING_CASE_KEY: input.bookingKey,
          BOOKING_CASE_ID: item.caseId,
          INTERACTION_PROVIDER_KIND: "PRODUCTION",
          INTERACTION_PROVIDER_URI: item.interactionEventUri,
          // Recovery is allowed to restore an already-confirmed receipt only.
          // If the durable case changes before the gate reloads it, stop before
          // any browser path can reach final submission.
          CITA_RUN_UNTIL: "OPTIONS",
        },
        waitForActionRequiredOperatorStop: false,
        writeLine: () => undefined,
      });
      completed = await repositories.hasCompletedReceipt(
        await repositories.readCase(item.caseId),
      );
    }
    if (!completed) continue;

    const currentApplicant = item.recoveryOnly === true
      ? undefined
      : input.applicants.find((applicant) =>
          applicant.id === item.applicantId &&
          applicantCaseFingerprint(applicant) === item.applicantFingerprint
        );
    if (input.disableConfirmedApplicant && currentApplicant?.enabled) {
      await applicantStatusStore.disable(
        item.applicantId,
        item.applicantFingerprint,
      );
    }
    await input.drainBookedNotifications();
  }
}

async function runOne(
  applicant: BatchApplicantRecord,
  routeLease: LiveNetworkRouteLease,
  signal: AbortSignal,
  dependencies: {
    readonly rawConfig: LiveRunConfig;
    readonly bookingKey: string;
    readonly pdfExporter: VerifiedPdfExporter;
    readonly notifications: ReturnType<typeof createLiveNotificationResources>;
    readonly scheduleStore: SqliteScheduleStore;
  },
): Promise<BatchAttemptResult> {
  const target = applicant.targets[applicant.targetIndex];
  if (target === undefined) throw new FatalBatchAttemptError("INVALID_TARGET_INDEX");
  const runner = createPreparedLiveCaseRunner({
    executor: { run: main },
    runtime: { create: createDefaultProductionRuntime },
    repositories: createLiveStateRepositoryAdapter({
      localAppData,
      bookingCaseKeyPath: dependencies.rawConfig.bookingCaseKeyPath,
      pdfExporter: dependencies.pdfExporter,
      scheduleStore: dependencies.scheduleStore,
    }),
    notifications: dependencies.notifications.createLive(),
  });
  try {
    const result = await runner.run({
      preparedCase: {
        caseId: target.caseId,
        interactionEventUri: target.interactionEventUri,
        bookingCaseUri: dependencies.rawConfig.bookingCaseUri,
        bookingCaseKeyPath: dependencies.rawConfig.bookingCaseKeyPath,
        bookingKey: dependencies.bookingKey,
      },
      baseEnvironment: process.env,
      route: routeLease.route,
      signal,
      drainBeforeRun: false,
      waitForActionRequiredOperatorStop: false,
      ...(runUntil === null ? {} : { runUntil }),
      inspectionHoldMs: batchInspectionHoldMs,
      writeNavigationLine: (line) => reporter.structuredLine(line),
      writeLifecycleLine: (line) => reporter.structuredLine(line),
    });
    if (result.outcome === "CONFIGURATION_INVALID") {
      throw new FatalBatchAttemptError("BATCH_LIVE_CONFIGURATION_INVALID");
    }
    if (result.outcome === "RUN_UNTIL_STOPPED") {
      return {
        outcome: "STOPPED_AT_CHECKPOINT",
      };
    }
    return {
      outcome: result.outcome,
      ...(result.nextEligibleAt === undefined
        ? {}
        : { nextEligibleAt: result.nextEligibleAt }),
    };
  } catch (error) {
    if (error instanceof FatalBatchAttemptError) throw error;
    return { outcome: "OTHER_FAILURE" };
  }
}

async function readApplicantSource(): Promise<ApplicantSource> {
  return await readLocalApplicants(sourcePath);
}

async function readProxyEntries(file: string | null): Promise<string[]> {
  if (file === null) return [];
  const path = resolve(workspace, file);
  const fromWorkspace = relative(workspace, path);
  if (isAbsolute(fromWorkspace) || fromWorkspace.startsWith("..")) {
    throw new Error("PROXY_FILE_OUTSIDE_WORKSPACE");
  }
  const contents = await readFile(path, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    },
  );
  return contents.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function writeBatchComplete(value: {
  readonly stopped: boolean;
  readonly confirmedCount: number;
  readonly remainingCount: number;
  readonly routesExhausted: boolean;
  readonly routes: readonly unknown[];
}): void {
  reporter.complete(value);
}

function batchApplicantCheckpointBinding(items: readonly LiveCaseConfig[]): string {
  return `sha256:${createHash("sha256")
    .update(items.map((item) => `${item.targetIndex ?? 0}:${item.caseId}`).join("\0"), "utf8")
    .update("\0")
    .update(items[0]?.applicantFingerprint ?? "", "utf8")
    .digest("hex")}`;
}

function batchFailureReason(error: unknown): string {
  if (error instanceof BatchAlreadyRunningError) return error.message;
  if (error instanceof FatalBatchAttemptError) return error.message;
  if (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)) {
    return error.message;
  }
  return "BATCH_INTERNAL_ERROR";
}

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name}_REQUIRED`);
  return value;
}

function loadWorkspaceEnvironment(path: string): void {
  try {
    process.loadEnvFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
