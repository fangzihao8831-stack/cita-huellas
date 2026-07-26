import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BatchAlreadyRunningError,
  BatchStateStore,
  FatalBatchAttemptError,
  LiveBatchCoordinator,
  acquireBatchRunLock,
  hasCompletedAppointmentReceipt,
  type BatchAttemptResult,
} from "../src/batch/index.js";
import {
  createDefaultProductionRuntime,
  deriveProductionSubkeys,
  type ProductionRuntime,
} from "../src/app/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ErrorKind,
  PageState,
  type BookingCase,
} from "../src/domain/index.js";
import { resolveProcedureChoice } from "../src/config/procedure-options.js";
import {
  LiveNetworkRoutePool,
  createLiveNetworkRoutes,
  liveNetworkModeIncludesDirect,
  liveNetworkModeUsesProxy,
  parseLiveNetworkSettings,
  type LiveNetworkRouteLease,
} from "../src/network/index.js";
import {
  DiscordBookingDispatcher,
  DiscordLiveStatusChannel,
  DiscordWebhookClient,
  SqliteDiscordOutbox,
  loadDiscordNotificationConfig,
} from "../src/notifications/index.js";
import type { PageChangeObserver } from "../src/observability/index.js";
import { VerifiedPdfExporter } from "../src/receipt/index.js";
import { SqliteScheduleStore } from "../src/scheduler/index.js";
import {
  ApplicantStatusStore,
  EncryptedJsonStore,
  applicantCaseFingerprint,
  readLocalApplicants,
  type LocalApplicant,
} from "../src/security/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../src/storage/index.js";
import { main } from "../src/index.js";
import { prepareLiveCases } from "./prepare-live-case.js";

interface LiveCaseConfig {
  readonly applicantId: string;
  readonly applicantFingerprint: string;
  readonly caseId: string;
  readonly interactionEventUri: string;
  readonly recoveryOnly?: boolean;
}

interface LiveRunConfigV2 {
  readonly schemaVersion: 2;
  readonly caseId: string | null;
  readonly cases: readonly LiveCaseConfig[];
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly interactionEventUri: string;
  readonly interactionHmacKeyPath: string;
}

interface LiveRunConfigV1 {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly interactionEventUri: string;
  readonly interactionHmacKeyPath: string;
}

interface ApplicantSource {
  readonly applicants: readonly LocalApplicant[];
}

interface ProductionLine {
  readonly phase?: unknown;
  readonly outcome?: unknown;
  readonly RunOutcome?: unknown;
  readonly reason?: unknown;
  readonly runId?: unknown;
}

interface BatchApplicantRecord {
  readonly id: string;
  readonly applicantFingerprint: string;
  readonly checkpointBinding: string;
  readonly caseId: string;
  readonly interactionEventUri: string;
  readonly nextEligibleAt?: number;
  readonly queueSequence?: number;
  readonly confirmationPending?: boolean;
}

const workspace = process.cwd();
loadWorkspaceEnvironment(join(workspace, ".env"));
const localAppData = requireEnvironment("LOCALAPPDATA");
const sourcePath = resolve(workspace, "applicant.local.json");
const configPath = join(
  localAppData,
  "cita-huellas-assistant",
  "live",
  "run-config.json",
);
const applicantStatusStore = new ApplicantStatusStore({
  source: sourcePath,
  journalPath: join(
    localAppData,
    "cita-huellas-assistant",
    "live",
    "applicant-status-transaction.json",
  ),
});

let batchLock: Awaited<ReturnType<typeof acquireBatchRunLock>> | null = null;
try {
  batchLock = await acquireBatchRunLock(join(
    localAppData,
    "cita-huellas-assistant",
    "live",
    "batch-run-lock.sqlite",
  ));
  await runBatch();
} catch (error) {
  console.error(JSON.stringify({
    schemaVersion: 1,
    phase: "BATCH_FAILED",
    reason: batchFailureReason(error),
  }));
  process.exitCode = 1;
} finally {
  await batchLock?.release();
}

async function runBatch(): Promise<void> {
  await applicantStatusStore.reconcile();
  await prepareLiveCases({ silent: true });
  let applicantSource = await readApplicantSource();
  const rawConfig = JSON.parse(
    await readFile(configPath, "utf8"),
  ) as LiveRunConfigV1 | LiveRunConfigV2;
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
  let cases = await normalizeCases(
    rawConfig,
    applicantSource.applicants,
    bookingKey,
  );
  assertApplicantBindings(cases, applicantSource.applicants);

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
  const notificationConfig = loadDiscordNotificationConfig(process.env);
  const discordLiveClient = notificationConfig.enabled
    ? new DiscordWebhookClient({
        timeoutMs: notificationConfig.webhookTimeoutMs,
        maxRetries: notificationConfig.webhookMaxRetries,
        retryBaseMs: notificationConfig.webhookRetryBaseMs,
      })
    : null;
  const discordBookedClient = notificationConfig.enabled
    ? new DiscordWebhookClient({
        timeoutMs: notificationConfig.webhookTimeoutMs,
        maxRetries: 0,
        retryBaseMs: notificationConfig.webhookRetryBaseMs,
      })
    : null;
  const discordOutbox = notificationConfig.enabled
    ? new SqliteDiscordOutbox(stateDatabase, batchKeys.receipt, {
        workspaceRoot: workspace,
        claimTtlMs: Math.max(
          60_000,
          notificationConfig.webhookTimeoutMs + 30_000,
        ),
      })
    : null;
  const bookingDispatcher =
    discordBookedClient !== null &&
      discordOutbox !== null &&
      notificationConfig.bookedWebhookUrl !== undefined
      ? new DiscordBookingDispatcher({
          outbox: discordOutbox,
          client: discordBookedClient,
          webhookUrl: notificationConfig.bookedWebhookUrl,
          retryBaseMs: notificationConfig.webhookRetryBaseMs,
        })
      : null;
  let bookedDrain: Promise<void> | null = null;
  const drainBookedNotifications = async (): Promise<void> => {
    if (bookingDispatcher === null) return;
    if (bookedDrain !== null) return bookedDrain;
    bookedDrain = bookingDispatcher
      .drainDue()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        bookedDrain = null;
      });
    return bookedDrain;
  };
  let bookedDrainTimer: ReturnType<typeof setInterval> | null = null;
  let scheduleStore: SqliteScheduleStore | null = null;
  try {
    const pdfExporter = new VerifiedPdfExporter(
      resolve(workspace, "output", "pdf"),
    );
    await drainBookedNotifications();
    await repairConfirmedReceipts({
      cases,
      applicants: applicantSource.applicants,
      rawConfig,
      bookingKey,
      pdfExporter,
      drainBookedNotifications,
    });

    applicantSource = await readApplicantSource();
    cases = await normalizeCases(
      rawConfig,
      applicantSource.applicants,
      bookingKey,
    );
    assertApplicantBindings(cases, applicantSource.applicants);
    const enabledCases = enabledCaseConfigs(cases, applicantSource.applicants);
    if (enabledCases.length === 0) {
      await drainBookedNotifications();
      writeBatchComplete({
        stopped: false,
        confirmedCount: 0,
        remainingCount: 0,
        routesExhausted: false,
        routes: [],
      });
      return;
    }

    bookedDrainTimer = bookingDispatcher === null
      ? null
      : setInterval(() => {
          void drainBookedNotifications();
        }, 30_000);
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
    const stop = () => abort.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const applicants: BatchApplicantRecord[] = [];
      for (const item of enabledCases) {
        const checkpointBinding = batchApplicantCheckpointBinding(item);
        applicants.push({
          id: item.applicantId,
          applicantFingerprint: item.applicantFingerprint,
          checkpointBinding,
          caseId: item.caseId,
          interactionEventUri: item.interactionEventUri,
        });
      }

      const activeScheduleStore = scheduleStore;
      const coordinator = new LiveBatchCoordinator<BatchApplicantRecord>({
        threads: settings.threads,
        cycleDelayMs: settings.cycleDelaySeconds * 1_000,
        routePool,
        runAttempt: (applicant, routeLease, signal) =>
          runOne(applicant, routeLease, signal, {
            rawConfig,
            bookingKey,
            pdfExporter,
            discordLiveClient,
            notificationConfig,
            drainBookedNotifications,
            scheduleStore: activeScheduleStore,
          }),
        disableApplicant: ({ id, applicantFingerprint }) =>
          applicantStatusStore.disable(id, applicantFingerprint),
        checkpoint: (checkpoint) => batchStateStore.save({
          applicants: [],
          routes: checkpoint.routes,
        }),
        event: (event) => console.log(JSON.stringify({
          schemaVersion: 1,
          phase: "BATCH_RUN",
          event: event.type,
          worker: event.workerId,
          ...(event.applicantId === undefined
            ? {}
            : { applicant: shortFingerprint(event.applicantId) }),
          ...(event.routeId === undefined ? {} : { route: event.routeId }),
          ...(event.outcome === undefined ? {} : { outcome: event.outcome }),
        })),
      });

      const result = await coordinator.run(applicants, abort.signal);
      await drainBookedNotifications();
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
    if (bookedDrainTimer !== null) clearInterval(bookedDrainTimer);
    await drainBookedNotifications();
    scheduleStore?.close();
    discordOutbox?.close();
    batchKeys.state.fill(0);
    batchKeys.receipt.fill(0);
  }
}

async function repairConfirmedReceipts(input: {
  readonly cases: readonly LiveCaseConfig[];
  readonly applicants: readonly LocalApplicant[];
  readonly rawConfig: LiveRunConfigV1 | LiveRunConfigV2;
  readonly bookingKey: string;
  readonly pdfExporter: VerifiedPdfExporter;
  readonly drainBookedNotifications: () => Promise<void>;
}): Promise<void> {
  for (const item of input.cases) {
    const currentApplicant = item.recoveryOnly === true
      ? undefined
      : input.applicants.find((applicant) =>
          applicant.id === item.applicantId &&
          applicantCaseFingerprint(applicant) === item.applicantFingerprint
        );
    let before = await readCaseState(
      item.caseId,
      input.rawConfig.bookingCaseKeyPath,
    );
    if (
      before !== null &&
      before.status !== BookingCaseStatus.CONFIRMED &&
      before.submission.count === 1
    ) {
      await main({
        environment: environmentForCase(
          input.rawConfig,
          item,
          input.bookingKey,
        ),
        waitForActionRequiredOperatorStop: false,
        writeLine: () => undefined,
      });
      before = await readCaseState(
        item.caseId,
        input.rawConfig.bookingCaseKeyPath,
      );
      if (
        before === null ||
        before.status !== BookingCaseStatus.CONFIRMED ||
        before.confirmation === null
      ) {
        throw new FatalBatchAttemptError("POST_SUBMIT_RECONCILIATION_REQUIRED");
      }
    }
    if (
      before === null ||
      before.status !== BookingCaseStatus.CONFIRMED ||
      before.confirmation === null
    ) continue;
    if (await hasCompletedAppointmentReceipt(before, input.pdfExporter)) {
      if (currentApplicant?.enabled) {
        await applicantStatusStore.disable(
          item.applicantId,
          item.applicantFingerprint,
        );
      }
      continue;
    }
    await main({
      environment: environmentForCase(
        input.rawConfig,
        item,
        input.bookingKey,
      ),
      waitForActionRequiredOperatorStop: false,
      writeLine: () => undefined,
    });
    const after = await readCaseState(
      item.caseId,
      input.rawConfig.bookingCaseKeyPath,
    );
    if (!(await hasCompletedAppointmentReceipt(after, input.pdfExporter))) {
      throw new FatalBatchAttemptError("RECEIPT_REPAIR_REQUIRED");
    }
    if (currentApplicant?.enabled) {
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
    readonly rawConfig: LiveRunConfigV1 | LiveRunConfigV2;
    readonly bookingKey: string;
    readonly pdfExporter: VerifiedPdfExporter;
    readonly discordLiveClient: DiscordWebhookClient | null;
    readonly notificationConfig: ReturnType<typeof loadDiscordNotificationConfig>;
    readonly drainBookedNotifications: () => Promise<void>;
    readonly scheduleStore: SqliteScheduleStore;
  },
): Promise<BatchAttemptResult> {
  const before = await readCaseState(
    applicant.caseId,
    dependencies.rawConfig.bookingCaseKeyPath,
  );
  if (await hasCompletedAppointmentReceipt(before, dependencies.pdfExporter)) {
    await dependencies.scheduleStore.discardUnclaimedForCase(applicant.caseId);
    await dependencies.drainBookedNotifications();
    return { outcome: "CONFIRMED" };
  }
  const liveChannel =
    dependencies.discordLiveClient !== null &&
      dependencies.notificationConfig.liveWebhookUrl !== undefined
      ? new DiscordLiveStatusChannel({
          client: dependencies.discordLiveClient,
          webhookUrl: dependencies.notificationConfig.liveWebhookUrl,
          stuckMs: dependencies.notificationConfig.browserStuckMs,
          repeatMs: dependencies.notificationConfig.browserRepeatMs,
        })
      : null;
  const statusTimer = liveChannel === null
    ? null
    : setInterval(() => {
        liveChannel.publish({ kind: "TICK" });
      }, 1_000);
  const pageChangeObserver = createBatchPageChangeObserver(liveChannel);
  const lines: string[] = [];
  const item: LiveCaseConfig = {
    applicantId: applicant.id,
    applicantFingerprint: "",
    caseId: applicant.caseId,
    interactionEventUri: applicant.interactionEventUri,
  };
  const environment = routeLease.route.environment(
    environmentForCase(
      dependencies.rawConfig,
      item,
      dependencies.bookingKey,
    ),
  );
  let activeRuntime: ProductionRuntime | null = null;
  let restartImmediately = false;
  const closeOnAbort = () => {
    void activeRuntime?.close();
  };
  signal.addEventListener("abort", closeOnAbort, { once: true });
  try {
    const exitCode = await main({
      environment,
      waitForActionRequiredOperatorStop: false,
      writeLine: (line) => lines.push(line),
      runtimeFactory: async (options) => {
        const runtime = await createDefaultProductionRuntime({
          ...options,
          pageChangeObserver,
        });
        activeRuntime = runtime;
        if (signal.aborted) await runtime.close();
        return {
          run: runtime.run.bind(runtime),
          ...(runtime.waitUntilOperatorStops === undefined
            ? {}
            : {
                waitUntilOperatorStops:
                  runtime.waitUntilOperatorStops.bind(runtime),
              }),
          // The batch coordinator closes the real runtime after the inspection
          // hold, so the inner bootstrap must not close the browser first.
          close: async () => undefined,
        };
      },
    });
    await dependencies.scheduleStore.discardUnclaimedForCase(applicant.caseId);
    const line = parseProductionLine(lines);
    if (
      exitCode !== 0 ||
      line.phase === "LIVE_INPUT_GATE" ||
      line.phase === "PRODUCTION_RUNTIME" ||
      line.phase === undefined
    ) {
      throw new FatalBatchAttemptError("BATCH_LIVE_CONFIGURATION_INVALID");
    }
    const after = await readCaseState(
      applicant.caseId,
      dependencies.rawConfig.bookingCaseKeyPath,
    );
    if (await hasCompletedAppointmentReceipt(after, dependencies.pdfExporter)) {
      await dependencies.drainBookedNotifications();
      return { outcome: "CONFIRMED" };
    }
    if (line.reason === "NO_SLOTS") {
      liveChannel?.publish({ kind: "PAGE_STATE", state: PageState.NO_SLOTS });
      return {
        outcome: "NO_SLOTS",
        ...(after?.nextRunAt === null || after?.nextRunAt === undefined
          ? {}
          : { nextEligibleAt: Date.parse(after.nextRunAt) }),
      };
    }
    const errorKind = typeof line.runId === "string"
      ? await readRunErrorKind(
          line.runId,
          dependencies.rawConfig.bookingCaseKeyPath,
        )
      : null;
    publishBrowserFailure(liveChannel, errorKind, routeLease.route.kind);
    if (errorKind === ErrorKind.PROXY_TRANSPORT_ERROR) {
      return { outcome: "PROXY_NO_RESPONSE" };
    }
    if (errorKind === ErrorKind.BLOCKED) {
      restartImmediately = true;
      return { outcome: "PAGE_REJECTED" };
    }
    if (errorKind === ErrorKind.RATE_LIMITED) {
      return { outcome: "RATE_LIMITED" };
    }
    if (
      errorKind === ErrorKind.NETWORK_ERROR ||
      errorKind === ErrorKind.UNKNOWN_NETWORK ||
      errorKind === ErrorKind.ORIGIN_ERROR ||
      errorKind === ErrorKind.SITE_UNAVAILABLE
    ) return { outcome: "TARGET_TIMEOUT" };
    return { outcome: "OTHER_FAILURE" };
  } catch (error) {
    if (error instanceof FatalBatchAttemptError) throw error;
    liveChannel?.publish({ kind: "LOAD_FAILED" });
    return { outcome: "OTHER_FAILURE" };
  } finally {
    signal.removeEventListener("abort", closeOnAbort);
    const runtimeToClose = activeRuntime as ProductionRuntime | null;
    const inspectionHoldMs = Number(
      process.env.CITA_LIVE_INSPECTION_HOLD_MS ?? "0",
    );
    if (
      runtimeToClose !== null &&
      Number.isFinite(inspectionHoldMs) &&
      inspectionHoldMs >= 1_000 &&
      inspectionHoldMs <= 600_000 &&
      !restartImmediately &&
      !signal.aborted
    ) {
      console.log(JSON.stringify({
        schemaVersion: 1,
        phase: "BATCH_RUN",
        event: "INSPECTION_HOLD",
        holdMs: inspectionHoldMs,
      }));
      await new Promise<void>((resolve) => setTimeout(resolve, inspectionHoldMs));
    }
    await runtimeToClose?.close().catch(() => undefined);
    if (statusTimer !== null) clearInterval(statusTimer);
    liveChannel?.publish({ kind: "RUN_ENDED" });
    await liveChannel?.flush();
  }
}

function createBatchPageChangeObserver(
  liveChannel: DiscordLiveStatusChannel | null,
): PageChangeObserver {
  return {
    observe: async (input) => {
      const capabilities = Object.entries(input.capabilities.evidence)
        .filter(([, evidence]) => evidence.length > 0)
        .map(([name]) => name);
      console.log(JSON.stringify({
        schemaVersion: 1,
        phase: "NAVIGATION_STATE",
        observationPhase: input.phase,
        transition: input.transition,
        state: input.state,
        path: input.capabilities.path,
        capabilities,
      }));
      await liveChannel?.observe(input);
    },
  };
}

function environmentForCase(
  config: LiveRunConfigV1 | LiveRunConfigV2,
  item: Pick<LiveCaseConfig, "caseId" | "interactionEventUri">,
  bookingKey: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LIVE_ACCEPTANCE: "YES",
    BOOKING_CASE_URI: config.bookingCaseUri,
    BOOKING_CASE_KEY_REF: pathToFileURL(config.bookingCaseKeyPath).href,
    BOOKING_CASE_KEY: bookingKey,
    BOOKING_CASE_ID: item.caseId,
    INTERACTION_PROVIDER_KIND: "PRODUCTION",
    INTERACTION_PROVIDER_URI: item.interactionEventUri,
    CAPTCHA_MODEL_EVAL_DIR:
      process.env.CAPTCHA_MODEL_EVAL_DIR ??
      join(homedir(), "Downloads", "captcha_model_eval"),
  };
}

function enabledCaseConfigs(
  cases: readonly LiveCaseConfig[],
  applicants: readonly LocalApplicant[],
): readonly LiveCaseConfig[] {
  return applicants.filter(({ enabled }) => enabled).map(({ id }) => {
    const matches = cases.filter(({ applicantId, recoveryOnly }) =>
      applicantId === id && recoveryOnly !== true
    );
    if (matches.length !== 1) {
      throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
    }
    return matches[0]!;
  });
}

async function normalizeCases(
  config: LiveRunConfigV1 | LiveRunConfigV2,
  applicants: readonly LocalApplicant[],
  bookingKey: string | undefined,
): Promise<readonly LiveCaseConfig[]> {
  if (config.schemaVersion === 2) {
    if (!Array.isArray(config.cases)) throw new Error("INVALID_BATCH_CASE_CONFIG");
    return config.cases;
  }
  if (config.schemaVersion !== 1) {
    throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
  }
  if (bookingKey === undefined) throw new Error("INVALID_BOOKING_CASE_KEY");
  const masterKey = Buffer.from(bookingKey, "base64");
  if (masterKey.length !== 32) throw new Error("INVALID_BOOKING_CASE_KEY");
  let envelope: { readonly cases?: readonly BookingCase[] };
  try {
    envelope = await new EncryptedJsonStore(masterKey).read<{
      readonly cases?: readonly BookingCase[];
    }>(config.bookingCaseUri);
  } finally {
    masterKey.fill(0);
  }
  if (!Array.isArray(envelope.cases)) {
    throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
  }
  const prepared = envelope.cases.filter(({ caseId }) => caseId === config.caseId);
  if (prepared.length !== 1) {
    throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
  }
  const matches = applicants.filter((applicant) =>
    legacyPreparedCaseMatchesApplicant(prepared[0]!, applicant)
  );
  if (matches.length !== 1) {
    throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
  }
  return [{
    applicantId: matches[0]!.id,
    applicantFingerprint: applicantCaseFingerprint(matches[0]!),
    caseId: config.caseId,
    interactionEventUri: config.interactionEventUri,
  }];
}

function legacyPreparedCaseMatchesApplicant(
  bookingCase: BookingCase,
  applicant: LocalApplicant,
): boolean {
  return bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW &&
    bookingCase.documentType === applicant.documentType &&
    bookingCase.documentNumber === applicant.documentNumber &&
    bookingCase.fullName === applicant.fullName &&
    bookingCase.email === applicant.email &&
    bookingCase.phone === applicant.phone &&
    bookingCase.nationality === applicant.nationality &&
    bookingCase.provincePreference === applicant.province &&
    bookingCase.procedure === resolvedApplicantProcedure(applicant);
}

function resolvedApplicantProcedure(applicant: LocalApplicant): string {
  try {
    return resolveProcedureChoice(applicant.procedure);
  } catch {
    return "";
  }
}

function assertApplicantBindings(
  cases: readonly LiveCaseConfig[],
  applicants: readonly LocalApplicant[],
): void {
  if (
    new Set(applicants.map(({ id }) => id)).size !== applicants.length ||
    new Set(
      cases
        .filter(({ recoveryOnly }) => recoveryOnly !== true)
        .map(({ applicantId }) => applicantId),
    ).size !== cases.filter(({ recoveryOnly }) => recoveryOnly !== true).length
  ) throw new Error("DUPLICATE_BATCH_APPLICANT");
  const byId = new Map(applicants.map((applicant) => [applicant.id, applicant]));
  for (const item of cases) {
    if (item.recoveryOnly === true) {
      if (
        typeof item.caseId !== "string" ||
        item.caseId.trim() === "" ||
        typeof item.interactionEventUri !== "string" ||
        item.interactionEventUri.trim() === ""
      ) {
        throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
      }
      continue;
    }
    const applicant = byId.get(item.applicantId);
    if (
      applicant === undefined ||
      item.applicantFingerprint !== applicantCaseFingerprint(applicant) ||
      typeof item.caseId !== "string" ||
      item.caseId.trim() === "" ||
      typeof item.interactionEventUri !== "string" ||
      item.interactionEventUri.trim() === ""
    ) {
      throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
    }
  }
  for (const applicant of applicants.filter(({ enabled }) => enabled)) {
    if (!cases.some(({ applicantId, recoveryOnly }) =>
      applicantId === applicant.id && recoveryOnly !== true
    )) {
      throw new Error("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
    }
  }
}

async function readApplicantSource(): Promise<ApplicantSource> {
  return await readLocalApplicants(sourcePath);
}

function publishBrowserFailure(
  channel: DiscordLiveStatusChannel | null,
  errorKind: ErrorKind | null,
  route: "DIRECT" | "PROXY",
): void {
  if (channel === null) return;
  switch (errorKind) {
    case ErrorKind.BLOCKED:
      channel.publish({ kind: "HTTP_STATUS", status: 403 });
      return;
    case ErrorKind.RATE_LIMITED:
      channel.publish({ kind: "HTTP_STATUS", status: 429 });
      return;
    case ErrorKind.PROXY_TRANSPORT_ERROR:
      channel.publish({ kind: "NETWORK_TIMEOUT", route: "PROXY" });
      return;
    case ErrorKind.NETWORK_ERROR:
    case ErrorKind.UNKNOWN_NETWORK:
    case ErrorKind.ORIGIN_ERROR:
      channel.publish({ kind: "NETWORK_TIMEOUT", route });
      return;
    case ErrorKind.SITE_UNAVAILABLE:
      channel.publish({ kind: "SITE_UNAVAILABLE" });
      return;
    case ErrorKind.PAGE_CHANGED:
    case ErrorKind.AMBIGUOUS_PAGE:
    case ErrorKind.INTERACTION_REQUIRED:
      channel.publish({ kind: "TICK" });
      return;
    default:
      channel.publish({ kind: "LOAD_FAILED" });
  }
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

async function readCaseState(caseId: string, keyPath: string) {
  return withStateRepositories(keyPath, async ({ cases }) => cases.get(caseId));
}

async function readRunErrorKind(
  runId: string,
  keyPath: string,
): Promise<ErrorKind | null> {
  return withStateRepositories(
    keyPath,
    async ({ runs }) => (await runs.get(runId))?.errorKind ?? null,
  );
}

async function withStateRepositories<T>(
  keyPath: string,
  operation: (stores: {
    cases: SqliteBookingCaseRepository;
    runs: SqliteBookingRunRepository;
  }) => Promise<T>,
): Promise<T> {
  const master = Buffer.from((await readFile(keyPath, "utf8")).trim(), "base64");
  const keys = deriveProductionSubkeys(master);
  master.fill(0);
  const database = join(
    localAppData,
    "cita-huellas-assistant",
    "state.sqlite",
  );
  const cases = new SqliteBookingCaseRepository(database, keys.state);
  const runs = new SqliteBookingRunRepository(database, keys.state);
  try {
    return await operation({ cases, runs });
  } finally {
    cases.close();
    runs.close();
    keys.state.fill(0);
    keys.receipt.fill(0);
  }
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
      // Ignore non-JSON diagnostics.
    }
  }
  return {};
}

function writeBatchComplete(value: {
  readonly stopped: boolean;
  readonly confirmedCount: number;
  readonly remainingCount: number;
  readonly routesExhausted: boolean;
  readonly routes: readonly unknown[];
}): void {
  console.log(JSON.stringify({
    schemaVersion: 1,
    phase: "BATCH_COMPLETE",
    ...value,
  }));
}

function shortFingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function batchApplicantCheckpointBinding(item: LiveCaseConfig): string {
  return `sha256:${createHash("sha256")
    .update(item.caseId, "utf8")
    .update("\0")
    .update(item.applicantFingerprint, "utf8")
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
