import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseRunUntilCheckpoint, type RunUntilCheckpoint } from "../src/adapters/run-until-policy.js";
import {
  classifyConfirmationContinuation,
  batchResult,
  runApplicantAttempt,
  type ConfirmationContinuationDecision,
  type ApplicantAttemptRouting,
  type RunApplicantAttemptOptions,
} from "../src/app/applicant-attempt.js";
import { openLiveBrowserRuntime } from "../src/app/live-browser.js";
import { ThreadBrowserSlot } from "../src/app/thread-browser-slot.js";
import { decideRestartAppointment } from "../src/app/continuous-appointment-policy.js";
import { createLiveBatchReporter } from "../src/app/live-batch-reporter.js";
import { createRunUntilBatchPolicy } from "../src/app/run-until-batch-policy.js";
import { limitStartCases } from "../src/app/start-case-limit.js";
import { advanceLiveTarget } from "../src/app/live-target-cycle.js";
import {
  createActiveApplicantDocument,
  type ActiveApplicantDocument,
} from "../src/app/active-applicant-document.js";
import {
  BatchAlreadyRunningError,
  acquireBatchRunLock,
} from "../src/batch/batch-run-lock.js";
import {
  BatchAttemptCleanupFailure,
  FatalBatchAttemptError,
  LiveBatchCoordinator,
  type BatchAttemptResult,
} from "../src/batch/live-batch-coordinator.js";
import {
  AdsPowerProfileCapacityError,
  type AdsPowerProfileClient,
} from "../src/browser/persistence/persistent-profile-registry.js";
import { getDefaultAdsPowerApiClient } from "../src/browser/adspower/index.js";
import {
  keepLiveBrowserOpen,
  latestLiveBrowserRetention,
} from "../src/app/live-browser-retention.js";
import {
  createLiveNetworkRoutes,
  liveNetworkModeIncludesDirect,
  liveNetworkModeUsesProxy,
} from "../src/network/live-network-route.js";
import { LiveNetworkRoutePool } from "../src/network/live-network-route-pool.js";
import { LiveNetworkRouteStateStore } from "../src/network/live-network-route-state-store.js";
import type { LiveNetworkSettings } from "../src/network/live-network-settings.js";
import type { LiveNetworkRouteLease } from "../src/network/live-network-route-pool.js";
import { ApplicantStatusStore } from "../src/security/applicant-status-store.js";
import { ConfirmationSource, appointmentDateIsIdeal } from "../src/domain/index.js";
import type { AppointmentWindow } from "../src/domain/index.js";
import {
  AppointmentStatusStore,
  appointmentByLocator,
  createAppointmentStatusRecord,
  latestAppointment,
  normalizeAppointmentStatusRecord,
  withAppointmentConfirmation,
  withAppointmentResultUnknown,
  withAttemptOutcome,
  withDiscordStatus,
  withPdfStatus,
  withAuthoritativeAppointmentConfirmation,
  type AppointmentStatusRecord,
} from "../src/booking/appointment-status-store.js";
import {
  discordNotificationConfigFromUnifiedSettings,
  type DiscordNotificationConfig,
} from "../src/notifications/discord-config.js";
import { DiscordWebhookClient } from "../src/notifications/discord-webhook-client.js";
import { DiscordRemoteStatus } from "../src/notifications/discord-remote-status.js";
import { applicantCaseFingerprint } from "../src/security/applicant-case-fingerprint.js";
import { nie, phone } from "../src/security/spanishIds.js";
import {
  applicantTargets,
  readLocalApplicants,
  type ApplicantTarget,
  type LocalApplicant,
} from "../src/security/local-applicant-source.js";
import {
  loadUnifiedSettings,
  type UnifiedSettingsSnapshot,
} from "../src/config/unified-settings.js";
import {
  autoFicationsConfigFromUnifiedSettings,
  autoFicationsConfigForProvince,
  type AutoFicationsConfig,
} from "../src/sms/autofications-config.js";
import {
  debugModeStateFromUnifiedSettings,
  type DebugModeState,
} from "../src/observability/debug-mode.js";

interface BatchApplicantRecord {
  readonly id: string;
  readonly applicant: LocalApplicant;
  readonly applicantFingerprint: string;
  readonly activeDocument: ActiveApplicantDocument;
  readonly targets: readonly ApplicantTarget[];
  targetIndex: number;
  readonly targetCount: number;
  readonly targetEligibleAt: number[];
  readonly durableConfirmation: DurableConfirmationRuntimeState;
  routing: ApplicantAttemptRouting;
  readonly confirmationPending?: boolean;
}

export interface RestartSafeBatchWork {
  readonly id: string;
  readonly applicant: LocalApplicant;
  readonly applicantFingerprint: string;
  readonly appointmentStatus: AppointmentStatusRecord | null;
  readonly documentNumber: string;
  readonly routing: ApplicantAttemptRouting;
  readonly confirmationPending: boolean;
  readonly targetIndex: number;
}

export interface RestartSafeBatchSelection {
  readonly selectedWork: readonly RestartSafeBatchWork[];
  readonly selectedNew: number;
  readonly excludedByCaseLimit: number;
  readonly recovery: number;
}

export function selectRestartSafeBatchWork(
  work: readonly RestartSafeBatchWork[],
  caseLimit: number | null,
): RestartSafeBatchSelection {
  const recoveryWork = work.filter(({ routing }) => routing.mode !== "CREATE_NEW");
  const allCreateWork = work.filter(({ routing }) => routing.mode === "CREATE_NEW");
  const createWork = limitStartCases(allCreateWork, caseLimit);
  return {
    selectedWork: [...recoveryWork, ...createWork],
    selectedNew: createWork.length,
    excludedByCaseLimit: allCreateWork.length - createWork.length,
    recovery: recoveryWork.length,
  };
}

/** Temporary adapter while existing attempt APIs still accept LiveNetworkSettings. */
export function liveNetworkSettingsFromUnifiedSettings(
  settings: UnifiedSettingsSnapshot,
): LiveNetworkSettings {
  return Object.freeze({
    networkMode: unifiedNetworkMode(settings.network.mode),
    proxyFile: "proxies.local.txt",
    threads: settings.runtime.concurrentBrowsers,
    routeCooldownSeconds: settings.network.routeCooldownSeconds,
    cycleDelaySeconds: settings.runtime.attemptIntervalSeconds,
    protectedIds: Object.freeze([...settings.profiles.protectedIds]),
    headless: settings.profiles.headless ?? false,
    ...(settings.profiles.browserSystems === undefined
      ? {}
      : { browserSystems: Object.freeze([...settings.profiles.browserSystems]) }),
    // AdsPower owns persistent profiles for every live attempt. Keep these
    // transitional fields until the runtime API consumes the v2 profile
    // contract directly.
    persistentProfiles: true,
    maxPersistentProfiles: settings.profiles.maxProfiles,
    onExitIpChange: "switch-profile",
  });
}

export function integrationSettingsFromUnifiedSettings(
  settings: UnifiedSettingsSnapshot,
): Readonly<{
  autoVerification: AutoFicationsConfig | null;
  discord: DiscordNotificationConfig;
  debug: DebugModeState;
}> {
  return Object.freeze({
    autoVerification: autoFicationsConfigFromUnifiedSettings(settings.autoVerification),
    discord: discordNotificationConfigFromUnifiedSettings(settings.discordWebhook),
    debug: debugModeStateFromUnifiedSettings(settings.debug),
  });
}

function unifiedNetworkMode(
  mode: UnifiedSettingsSnapshot["network"]["mode"],
): LiveNetworkSettings["networkMode"] {
  switch (mode) {
    case "direct-only": return "DIRECT_ONLY";
    case "direct-then-proxy": return "DIRECT_THEN_PROXY";
    case "proxy-only": return "PROXY_ONLY";
    case "smart-auto": return "SMART_AUTO";
    case "smart-proxy": return "SMART_PROXY";
  }
}

export interface DurableConfirmationRuntimeState {
  appointmentStatus: AppointmentStatusRecord | null;
  persistenceFailed: boolean;
  /** A confirmed appointment exists, but the source applicant could not be disabled. */
  disableFailed?: boolean;
}

/**
 * A continuous applicant may start another CREATE_NEW attempt only after the
 * exact appointment being continued has a saved, verified PDF. A missing or
 * malformed locator is deliberately treated as not ready.
 */
export function canContinueAfterConfirmedPdf(
  state: DurableConfirmationRuntimeState,
  locator: string,
): boolean {
  if (typeof locator !== "string" || locator.trim() === "") return false;
  try {
    const appointment = state.appointmentStatus === null
      ? null
      : appointmentByLocator(state.appointmentStatus, locator);
    return appointment?.pdf.status === "SAVED";
  } catch {
    return false;
  }
}

export interface DurableConfirmationHandlers {
  readonly onBeforeFinalSubmit: NonNullable<
    RunApplicantAttemptOptions["onBeforeFinalSubmit"]
  >;
  readonly onAuthoritativeEmpty: NonNullable<
    RunApplicantAttemptOptions["onAuthoritativeEmpty"]
  >;
  readonly onWebsiteConfirmed: NonNullable<
    RunApplicantAttemptOptions["onWebsiteConfirmed"]
  >;
  readonly onPdfPublished: NonNullable<
    RunApplicantAttemptOptions["onPdfPublished"]
  >;
  readonly onPostConfirmationFailure: NonNullable<
    RunApplicantAttemptOptions["onPostConfirmationFailure"]
  >;
  readonly canDisableApplicant: () => boolean;
}

const workspace = process.cwd();
const sourcePath = resolve(workspace, "applicant.local.json");
const reporterOutput = {
  isTTY: process.stdout.isTTY === true,
  writeOutput: (line: string) => console.log(line),
  writeError: (line: string) => console.error(line),
};
let reporter = createLiveBatchReporter({
  environment: {},
  ...reporterOutput,
});

export async function main(): Promise<void> {
  let batchLock: Awaited<ReturnType<typeof acquireBatchRunLock>> | null = null;
  try {
    loadWorkspaceEnvironment(join(workspace, ".env"));
    reporter = createLiveBatchReporter({
      environment: process.env,
      ...reporterOutput,
    });
    const localAppData = requireEnvironment("LOCALAPPDATA");
    const runUntil = parseRunUntilCheckpoint(process.env.CITA_RUN_UNTIL);
    const statusStore = new ApplicantStatusStore(sourcePath);
    const appointmentStatusStore = new AppointmentStatusStore(join(
      localAppData,
      "cita-huellas-assistant",
      "live",
    ));
    batchLock = await acquireBatchRunLock(join(
      localAppData,
      "cita-huellas-assistant",
      "live",
      "batch-run.lock",
    ));
    await runBatch(statusStore, appointmentStatusStore, runUntil, localAppData);
  } catch (error) {
    reporter.failed(batchFailureReason(error));
    process.exitCode = 1;
  } finally {
    await batchLock?.release();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

/** Loads durable appointment status before any batch work item is constructed. */
export async function buildRestartSafeBatchWork(
  applicants: readonly LocalApplicant[],
  statusStore: Pick<AppointmentStatusStore, "load">,
): Promise<RestartSafeBatchWork[]> {
  const work: RestartSafeBatchWork[] = [];
  for (const applicant of applicants) {
    const applicantFingerprint = applicantCaseFingerprint(applicant);
    const appointmentStatus = await statusStore.load(
      applicant.id,
      applicantFingerprint,
    );
    const decision = decideRestartAppointment(applicant, appointmentStatus);
    if (decision.kind === "SKIP") continue;
    if (decision.kind === "RECOVER_EXISTING") {
      if (appointmentStatus === null) throw new Error("DURABLE_APPOINTMENT_NOT_FOUND");
      work.push(recoveryWork(
        applicant,
        applicantFingerprint,
        appointmentStatus,
        decision.locator,
        decision.confirmationPending,
      ));
      continue;
    }
    if (decision.kind === "RECONCILE_UNKNOWN") {
      if (appointmentStatus === null) throw new Error("UNKNOWN_APPOINTMENT_STATUS_MISSING");
      work.push({
        id: applicant.id,
        applicant,
        applicantFingerprint,
        appointmentStatus,
        documentNumber: applicant.documentNumber,
        routing: { mode: "RECONCILE_UNKNOWN" },
        confirmationPending: false,
        targetIndex: decision.province === null
          ? 0
          : targetIndexForProvince(applicant, decision.province),
      });
      continue;
    }
    work.push({
      id: applicant.id,
      applicant,
      applicantFingerprint,
      appointmentStatus,
      documentNumber: applicant.documentNumber,
      routing: { mode: "CREATE_NEW" },
      confirmationPending: false,
      targetIndex: 0,
    });
  }
  return work;
}

function recoveryWork(
  applicant: LocalApplicant,
  applicantFingerprint: string,
  appointmentStatus: AppointmentStatusRecord,
  locator: string,
  confirmationPending: boolean,
): RestartSafeBatchWork {
  const stored = appointmentByLocator(appointmentStatus, locator)?.confirmation;
  if (stored === null || stored === undefined) {
    throw new Error("DURABLE_APPOINTMENT_NOT_FOUND");
  }
  return {
    id: applicant.id,
    applicant,
    applicantFingerprint,
    appointmentStatus,
    documentNumber: stored.documentNumber,
    routing: recoveredRouting(stored),
    confirmationPending,
    targetIndex: targetIndexForProvince(applicant, stored.province),
  };
}

function recoveredRouting(stored: {
  readonly locator: string;
  readonly procedure: string;
  readonly office: string;
  readonly date: string;
  readonly time: string;
  readonly confirmedAt: string;
}): ApplicantAttemptRouting {
  return {
    mode: "RECOVER_EXISTING",
    locator: stored.locator,
    confirmation: {
      locator: stored.locator,
      procedure: stored.procedure,
      office: stored.office,
      date: stored.date,
      time: stored.time,
      source: ConfirmationSource.RECOVERED_EXISTING,
      confirmedAt: stored.confirmedAt,
    },
  };
}

function routeAfterUnknownClear(
  applicant: BatchApplicantRecord,
): ApplicantAttemptRouting {
  const status = applicant.durableConfirmation.appointmentStatus;
  if (status === null) return { mode: "CREATE_NEW" };
  const pending = status.appointments.find(({ pdf }) => pdf.status !== "SAVED");
  if (pending !== undefined) return recoveredRouting(pending.confirmation);
  const ideal = status.appointments.find(({ confirmation }) =>
    appointmentDateIsIdeal(confirmation.date, applicant.applicant.appointmentWindow)
  );
  if (ideal !== undefined) return recoveredRouting(ideal.confirmation);
  if (
    applicant.applicant.enabled &&
    applicant.applicant.condition_continuos === true &&
    status.appointments.length > 0
  ) {
    return { mode: "CREATE_NEW" };
  }
  const latest = latestAppointment(status);
  return latest === null ? { mode: "CREATE_NEW" } : recoveredRouting(latest.confirmation);
}

export function routeNextAttemptFailClosed(
  state: DurableConfirmationRuntimeState,
  current: ApplicantAttemptRouting,
): ApplicantAttemptRouting {
  const status = state.appointmentStatus;
  if (state.disableFailed === true || status?.latestAttempt.outcome === "APPLICANT_DISABLE_FAILED") {
    const latest = status === null ? null : latestAppointment(status);
    return latest === null
      ? { mode: "RECONCILE_UNKNOWN" }
      : recoveredRouting(latest.confirmation);
  }
  return status?.appointment.state === "RESULT_UNKNOWN"
    ? { mode: "RECONCILE_UNKNOWN" }
    : current;
}

export function createActiveApplicantIdentity(
  work: Pick<RestartSafeBatchWork, "documentNumber" | "applicant">,
  generateNie: () => string = nie,
  generatePhone: () => string = phone,
): ActiveApplicantDocument {
  return createActiveApplicantDocument(
    work.documentNumber,
    work.applicant.phone,
    generateNie,
    generatePhone,
  );
}

export function preserveShadowBanOnRotationFailure(
  activeIdentity: Pick<ActiveApplicantDocument, "recordAttemptOutcome">,
  attempt: BatchAttemptResult,
): BatchAttemptResult {
  if (attempt.outcome !== "SHADOW_BAN") return attempt;
  try {
    activeIdentity.recordAttemptOutcome(attempt.outcome);
    return attempt;
  } catch {
    return {
      ...attempt,
      haltApplicant: true,
      shadowBanRotationFailed: true,
    };
  }
}

function targetIndexForProvince(
  applicant: LocalApplicant,
  province: string,
): number {
  const normalized = province.trim().toLocaleUpperCase("es");
  const index = applicantTargets(applicant).findIndex((target) =>
    target.province.trim().toLocaleUpperCase("es") === normalized
  );
  if (index < 0) throw new Error("DURABLE_APPOINTMENT_TARGET_NOT_FOUND");
  return index;
}

interface LiveBatchRunDependencies {
  readonly loadSettings?: typeof loadUnifiedSettings;
  readonly readApplicants?: typeof readLocalApplicants;
  readonly buildWork?: typeof buildRestartSafeBatchWork;
  readonly createDiscord?: typeof createDiscordRemoteStatus;
  readonly runOne?: typeof runOne;
  readonly retention?: Pick<typeof latestLiveBrowserRetention, "closeAll">;
  readonly writeComplete?: typeof writeBatchComplete;
  readonly adsPowerClient?: AdsPowerProfileClient;
  readonly readProxyEntries?: (file: string | null) => Promise<readonly string[]>;
}

export async function runBatch(
  statusStore: ApplicantStatusStore,
  appointmentStatusStore: AppointmentStatusStore,
  runUntil: RunUntilCheckpoint | null,
  localAppData: string,
  dependencies: LiveBatchRunDependencies = {},
): Promise<void> {
  // One immutable snapshot governs the entire batch. File edits apply next run.
  const unifiedSettings = await (dependencies.loadSettings ?? loadUnifiedSettings)(workspace);
  const settings = liveNetworkSettingsFromUnifiedSettings(unifiedSettings);
  const integrations = integrationSettingsFromUnifiedSettings(unifiedSettings);
  const caseLimit = unifiedSettings.runtime.caseLimit;
  const source = await (dependencies.readApplicants ?? readLocalApplicants)(sourcePath);
  const restartWork = await (dependencies.buildWork ?? buildRestartSafeBatchWork)(
    source.applicants,
    appointmentStatusStore,
  );
  const selection = selectRestartSafeBatchWork(restartWork, caseLimit);
  const { selectedWork } = selection;
  const totalEnabled = source.applicants.filter(({ enabled }) => enabled).length;
  if (selectedWork.length === 0) {
    (dependencies.writeComplete ?? writeBatchComplete)({
      stopped: false,
      confirmedCount: 0,
      remainingCount: 0,
      totalEnabled,
      selectedNew: selection.selectedNew,
      excludedByCaseLimit: selection.excludedByCaseLimit,
      recovery: selection.recovery,
      remainingSelected: 0,
      routesExhausted: false,
      routes: [],
    });
    return;
  }

  const proxies = liveNetworkModeUsesProxy(settings.networkMode)
    ? await (dependencies.readProxyEntries ?? readProxyEntries)(settings.proxyFile)
    : [];
  const routes = createLiveNetworkRoutes(proxies, {
    includeDirect: liveNetworkModeIncludesDirect(settings.networkMode),
  });
  const routeStateStore = new LiveNetworkRouteStateStore(join(
    localAppData,
    "cita-huellas-assistant",
    "network",
    "route-state.json",
  ));
  const restoredRouteState = await routeStateStore.restore(
    routes,
    async (adsPowerProfileId) => {
      try {
        const status = await (dependencies.adsPowerClient ??
          getDefaultAdsPowerApiClient()).getProfileStatus(adsPowerProfileId);
        return status.status === "INACTIVE" ? "CLOSED" : "ACTIVE";
      } catch {
        return "UNKNOWN";
      }
    },
  );
  const abort = new AbortController();
  const routePool = new LiveNetworkRoutePool(routes, {
    persistenceSignal: abort.signal,
    onPersistenceRetry: ({ code, retryCount }) => reporter.structuredLine(JSON.stringify({
      phase: "BATCH_RUN", event: "ROUTE_STATE_WRITE_RETRY", reason: code, retryCount,
    })),
    // Route failures are deliberately kept longer than the legacy five-minute
    // setting; a rejected route and a Shadow Ban get the required 15-minute
    // quarantine, while a proven proxy connection failure is excluded for
    // this run. Startup resets both after resolving leftover browser owners.
    cooldownMs: Math.max(settings.routeCooldownSeconds, 900) * 1_000,
    initialState: restoredRouteState,
    onStateChange: (snapshots, owners) => routeStateStore.save(snapshots, owners),
  });
  const runPolicy = createRunUntilBatchPolicy(
    runUntil,
    unifiedSettings.runtime.concurrentBrowsers,
  );
  const applicants: BatchApplicantRecord[] = selectedWork.map((work) => {
    const { applicant } = work;
    const targets = applicantTargets(applicant);
    return {
      id: applicant.id,
      applicant,
      applicantFingerprint: work.applicantFingerprint,
      activeDocument: createActiveApplicantIdentity(work),
      targets,
      targetIndex: work.targetIndex,
      targetCount: targets.length,
      targetEligibleAt: targets.map(() => 0),
      durableConfirmation: {
        appointmentStatus: work.appointmentStatus,
        persistenceFailed: false,
      },
      routing: work.routing,
      confirmationPending: work.confirmationPending,
    };
  });
  const discord = (dependencies.createDiscord ?? createDiscordRemoteStatus)(
    localAppData,
    integrations.discord,
  );
  if (discord !== null) {
    try {
      await discord.initialize(selectedWork.map(({ applicant }) => ({
        id: applicant.id,
        fullName: applicant.fullName,
        documentNumber: "已隐藏",
      })));
      await discord.heartbeat();
    } catch (error) {
      reporter.structuredLine(JSON.stringify({
        phase: "DISCORD_STATUS",
        event: "LOCAL_STATE_FAILED",
        reason: error instanceof Error ? error.message : "DISCORD_STATE_FAILED",
      }));
    }
  }
  const heartbeat = discord === null ? null : setInterval(() => {
    void discord.heartbeat();
  }, 60_000);

  const stop = () => abort.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const browserSlots = new Map<number, ThreadBrowserSlot>();
  const residentSlotPrimaryFailures = new Map<number, unknown>();
  const residentBrowser = runUntil === null && !keepLiveBrowserOpen(process.env);
  // Run-until and explicit keep-open modes retain the live owner for manual
  // inspection. Its route remains bound to this worker until that owner is
  // proven closed.
  const retainedBrowserRoute = runUntil !== null || keepLiveBrowserOpen(process.env);
  const bindRouteOwner = (routeLease: LiveNetworkRouteLease, workerId: number,
    adsPowerProfileId: string | null): Promise<void> => {
    return routeStateStore.bindOwner(routeLease.route.fingerprint(), {
      workerId,
      leaseId: routeLease.leaseId,
      processId: process.pid,
      phase: adsPowerProfileId === null ? "RESERVING" : "BOUND",
      ...(adsPowerProfileId === null ? {} : { adsPowerProfileId }),
    });
  };
  let batchFailure: unknown;
  try {
    const coordinator = new LiveBatchCoordinator<BatchApplicantRecord>({
      threads: runPolicy.threads,
      cycleDelayMs: unifiedSettings.runtime.attemptIntervalSeconds * 1_000,
      noSlotsRetrySeconds: unifiedSettings.runtime.noSlotsRetrySeconds ?? 60,
      routePool,
      routeReservationOwner: (workerId) => ({
        workerId,
        processId: process.pid,
        phase: "RESERVING",
      }),
      beforeRouteRelease: async (workerId, routeLease) => {
        const slot = browserSlots.get(workerId);
        // Retain the slot until both its browser and any retained partial
        // owners close. It may still own the previous route after a failed
        // route switch; retry that owner rather than ignoring the mismatch.
        if (slot !== undefined) {
          try {
            await slot.close();
            if (retainedBrowserRoute || slot.primaryFailure !== null ||
                residentSlotPrimaryFailures.has(workerId)) {
              await latestLiveBrowserRetention.prepareWorker(workerId);
            }
            await clearRouteCleanupUncertain(routePool, routeStateStore, slot.routeLease);
          } catch (cleanupError) {
            await markRouteCleanupUncertain(routeStateStore, slot.routeLease);
            throw residentSlotCleanupFailure(
              slot.primaryFailure ?? residentSlotPrimaryFailures.get(workerId),
              cleanupError,
            );
          }
          browserSlots.delete(workerId);
          residentSlotPrimaryFailures.delete(workerId);
        }
      },
      runAttempt: async (applicant, routeLease, signal, context) => {
        let slot: ThreadBrowserSlot | undefined;
        if (residentBrowser) {
          slot = browserSlots.get(context.workerId);
          if (slot !== undefined && slot.routeLease.leaseId !== routeLease.leaseId) {
            // A route cannot be handed back until its old resident browser
            // closes. Cleanup failures quarantine this worker for retry.
            const oldRouteLease = slot.routeLease;
            try {
              await slot.close();
              await clearRouteCleanupUncertain(routePool, routeStateStore, oldRouteLease);
            } catch (cleanupError) {
              await markRouteCleanupUncertain(routeStateStore, oldRouteLease);
              throw residentSlotCleanupFailure(
                slot.primaryFailure ?? residentSlotPrimaryFailures.get(context.workerId),
                cleanupError,
              );
            }
            browserSlots.delete(context.workerId);
            residentSlotPrimaryFailures.delete(context.workerId);
            slot = undefined;
          }
          if (slot === undefined) {
            slot = new ThreadBrowserSlot(context.workerId, routeLease, {
              onRuntimeBound: (boundSlot) => bindRouteOwner(
                routeLease,
                context.workerId,
                boundSlot.adsPowerProfileId,
              ),
            });
            browserSlots.set(context.workerId, slot);
          }
        }
        let attempt: BatchAttemptResult;
        try {
          attempt = await (dependencies.runOne ?? runOne)(
            applicant,
            routeLease,
            signal,
            runUntil,
            settings,
            statusStore,
            appointmentStatusStore,
            discord,
            integrations.autoVerification,
            integrations.debug,
            context.workerId,
            slot === undefined
              ? {}
              : {
                  slot,
                  residentBrowser,
                  openLiveBrowserRuntime,
                },
          );
        } catch (error) {
          if (slot !== undefined) {
            await closeResidentSlotAfterFailure(slot, {
              browserSlots,
              primaryFailures: residentSlotPrimaryFailures,
              routeStateStore,
              primaryError: error,
              bindOwner: () => bindRouteOwner(
                routeLease,
                context.workerId,
                slot.adsPowerProfileId,
              ),
            });
          }
          throw error;
        }
        if (slot !== undefined) {
          try {
            await bindRouteOwner(routeLease, context.workerId, slot.adsPowerProfileId);
          } catch (error) {
            await closeResidentSlotAfterFailure(slot, {
              browserSlots,
              primaryFailures: residentSlotPrimaryFailures,
              routeStateStore,
              primaryError: error,
            });
          }
        }
        if (slot !== undefined && slot.primaryFailure !== null) {
          await closeResidentSlotAfterFailure(slot, {
            browserSlots,
            primaryFailures: residentSlotPrimaryFailures,
            routeStateStore,
            primaryError: slot.primaryFailure,
          });
        }
        let terminalCleanupFailure: unknown;
        if (slot !== undefined && attempt.outcome !== "NO_SLOTS") {
          try {
            await slot.close();
          } catch (cleanupError) {
            // Preserve every known outcome, including confirmations, while
            // the affected worker proves browser cleanup before reusing it.
            residentSlotPrimaryFailures.set(
              context.workerId,
              slot.primaryFailure ?? attempt,
            );
            terminalCleanupFailure = cleanupError;
          }
          if (terminalCleanupFailure === undefined) {
            if (attempt.cleanupUncertain === true &&
                slot.runtime?.rejectionCleanupComplete === true) {
              // The outer slot close may be the first successful destructive
              // retry after applicant cleanup failed. Use the runtime's
              // delete+lease-release proof to remove only resource
              // uncertainty; keep the business disposition and warning.
              const { cleanupUncertain: _cleanupUncertain, ...provenAttempt } = attempt;
              attempt = provenAttempt;
              await clearRouteCleanupUncertain(routePool, routeStateStore, routeLease);
            }
            browserSlots.delete(context.workerId);
            residentSlotPrimaryFailures.delete(context.workerId);
          }
        }
        const rotatedAttempt = preserveShadowBanOnRotationFailure(
          applicant.activeDocument,
          attempt,
        );
        if (rotatedAttempt.outcome === "STOPPED_AT_CHECKPOINT") {
          abort.abort("run-until stop completed");
        }
        const now = Date.now();
        let advanced: BatchAttemptResult;
        try {
          advanced = advanceLiveTarget(
            applicant,
            rotatedAttempt,
            now,
            now + unifiedSettings.runtime.attemptIntervalSeconds * 1_000,
          );
        } catch (error) {
          // NO_SLOTS deliberately leaves the resident slot alive. If target
          // bookkeeping fails after that point, close it before allowing the
          // coordinator to release the route; an unproven close remains held.
          if (slot !== undefined && browserSlots.get(context.workerId) === slot) {
            await closeResidentSlotAfterFailure(slot, {
              browserSlots,
              primaryFailures: residentSlotPrimaryFailures,
              routeStateStore,
              primaryError: error,
              bindOwner: () => bindRouteOwner(
                routeLease,
                context.workerId,
                slot.adsPowerProfileId,
              ),
            });
          }
          throw error;
        }
        const completedAttempt = retainedBrowserRoute
          ? { ...advanced, holdRouteLease: true }
          : advanced;
        if (terminalCleanupFailure !== undefined) {
          throw new BatchAttemptCleanupFailure(
            {
              ...completedAttempt,
              cleanupUncertain: true,
              ...(completedAttempt.cleanupFailure === undefined
                ? { cleanupFailure: cleanupReason(terminalCleanupFailure) }
                : {}),
            },
            terminalCleanupFailure,
          );
        }
        return completedAttempt;
      },
      disableApplicant: runPolicy.disableConfirmedApplicant
        ? (applicant) => disableApplicantAfterDurableConfirmation(applicant, statusStore)
        : async () => undefined,
      event: (event) => {
        reporter.batchEvent(event);
        if (event.applicantId !== undefined) {
          if (event.type === "ATTEMPT_STARTED") {
            void discord?.attemptStarted(event.applicantId);
          } else if (event.type === "ATTEMPT_FINISHED" && event.outcome !== undefined) {
            void discord?.attemptFinished(
              event.applicantId,
              event.outcome,
              unifiedSettings.runtime.attemptIntervalSeconds * 1_000,
              event.shadowBanEvidence,
              event.shadowBanRotationFailed === true,
            );
            if (event.cleanupUncertain === true) {
              void discord?.majorEvent?.(
                event.applicantId,
                "CLEANUP_UNCERTAIN",
                "清理待确认：浏览器和 Profile 关闭结果仍待确认。",
                {
                  needsAction: true,
                  dedupeKey: `cleanup-uncertain:${event.applicantId}:${event.routeId ?? "unknown"}`,
                },
              );
            } else if (event.cleanupFailure !== undefined) {
              void discord?.majorEvent?.(
                event.applicantId,
                "CLEANUP_RECOVERED",
                "清理重试已恢复。",
                {
                  needsAction: false,
                  dedupeKey: `cleanup-recovered:${event.applicantId}:${event.routeId ?? "unknown"}`,
                },
              );
            }
          } else if (event.type === "APPLICANT_DISABLE_FAILED") {
            void discord?.majorEvent(
              event.applicantId,
              "APPLICANT_DISABLE_FAILED",
              "网站预约已经确认，但本机申请人状态更新失败。请勿重新预约，需要检查本机配置。",
              { needsAction: true, dedupeKey: `disable-failed:${event.applicantId}` },
            );
          }
        }
      },
    });
    let result: Awaited<ReturnType<typeof coordinator.run>>;
    try {
      result = await coordinator.run(applicants, abort.signal);
    } catch (error) {
      if (isBatchFatalError(error)) {
        await cleanupRetainedBrowsersAfterFatal(error, {
          ...(dependencies.retention === undefined
            ? {}
            : { retention: dependencies.retention }),
        });
      }
      throw error;
    }
    (dependencies.writeComplete ?? writeBatchComplete)({
      stopped: result.stopped,
      confirmedCount: result.confirmedApplicantIds.length,
      remainingCount: result.remainingApplicantIds.length,
      totalEnabled,
      selectedNew: selection.selectedNew,
      excludedByCaseLimit: selection.excludedByCaseLimit,
      recovery: selection.recovery,
      remainingSelected: result.remainingApplicantIds.length,
      routesExhausted: result.routesExhausted,
      routes: routePool.snapshot(),
    });
    await discord?.finishBatch(
      result.stopped ? "预约程序已停止。" : "本轮预约程序已正常结束。",
    );
  } catch (error) {
    batchFailure = error;
    for (const slot of browserSlots.values()) {
      residentSlotPrimaryFailures.set(
        slot.workerId,
        slot.primaryFailure ?? error,
      );
    }
    throw error;
  } finally {
    try {
      await closeResidentBrowserSlots(browserSlots, {
        primaryFailures: residentSlotPrimaryFailures,
        routeStateStore,
        routePool,
      });
    } catch (cleanupError) {
      if (batchFailure !== undefined) {
        preservePrimaryError(batchFailure, cleanupError);
      } else {
        throw cleanupError;
      }
    } finally {
      if (heartbeat !== null) clearInterval(heartbeat);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
}

export async function closeResidentBrowserSlots(
  browserSlots: Map<number, ThreadBrowserSlot>,
  options: {
    readonly primaryFailures?: Map<number, unknown>;
    readonly report?: (line: string) => void;
    readonly routeStateStore?: Pick<LiveNetworkRouteStateStore, "markCleanupUncertain">;
    readonly routePool?: Pick<LiveNetworkRoutePool, "clearCleanupUncertain">;
  } = {},
): Promise<void> {
  const settled = await Promise.allSettled(
    [...browserSlots.values()].map(async (slot) => {
      try {
        await slot.close();
        const routeLease = slot.routeLease;
        if (routeLease !== undefined) {
          await clearRouteCleanupUncertain(options.routePool, options.routeStateStore, routeLease);
        }
        browserSlots.delete(slot.workerId);
        options.primaryFailures?.delete(slot.workerId);
      } catch (error) {
        try {
          await options.routeStateStore?.markCleanupUncertain(
            slot.routeLease.route.fingerprint(),
            slot.routeLease.leaseId,
          );
        } catch {
          // The route remains held in memory even if its crash journal cannot
          // be written; the cleanup error below must stay visible.
        }
        // Keep an uncertain owner in the existing pending-cleanup registry;
        // never report the route/profile as safely released in this process.
        try {
          const pendingOwner = slot.pendingCleanupOwner ?? slot.runtime ?? slot;
          await latestLiveBrowserRetention.adoptPending({
            workerId: slot.workerId,
            ...(slot.adsPowerProfileId === null
              ? {}
              : { adsPowerProfileId: slot.adsPowerProfileId }),
            owner: pendingOwner,
          });
        } catch {
          // Preserve the cleanup failure report below when adoption itself
          // cannot be recorded.
        }
        try {
          const primary = options.primaryFailures?.get(slot.workerId) ?? slot.primaryFailure;
          (options.report ?? ((line: string) => reporter.structuredLine(line)))(JSON.stringify({
            phase: "BATCH_CLEANUP",
            event: "RESIDENT_BROWSER_SLOT_CLEANUP_FAILED",
            worker: slot.workerId,
            reason: cleanupReason(error),
            ...(primaryFailureReasonOrNull(primary) === null
              ? {}
              : { primaryReason: primaryFailureReasonOrNull(primary) }),
            ...(errorCleanupCauseReason(error) === null
              ? {}
              : { cleanupReason: errorCleanupCauseReason(error) }),
          }));
        } catch {
          // Diagnostics cannot replace the cleanup state.
        }
        throw error;
      }
    }),
  );
  const rejected = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (rejected !== undefined) throw rejected.reason;
}

/**
 * Seals a resident slot before propagating a bookkeeping/attempt failure.
 * Every exception path must either prove that the slot is closed (so the
 * coordinator may release the route) or leave the slot and route held for a
 * retry. In particular, an owner-binding failure must not bypass browser
 * cleanup, and a cleanup failure must never be downgraded to OTHER_FAILURE.
 */
export async function closeResidentSlotAfterFailure(
  slot: ThreadBrowserSlot,
  options: {
    readonly browserSlots: Map<number, ThreadBrowserSlot>;
    readonly primaryFailures?: Map<number, unknown>;
    readonly routeStateStore?: RouteCleanupStateStore;
    readonly primaryError: unknown;
    readonly bindOwner?: () => void | Promise<void>;
  },
): Promise<never> {
  let bindingError: unknown;
  try {
    await options.bindOwner?.();
  } catch (error) {
    bindingError = error;
  }

  try {
    await slot.close();
  } catch (cleanupError) {
    await markRouteCleanupUncertainForSlot(options.routeStateStore, slot);
    options.primaryFailures?.set(
      slot.workerId,
      slot.primaryFailure ?? options.primaryError,
    );
    throw residentSlotCleanupFailure(
      slot.primaryFailure ?? options.primaryError,
      cleanupError,
    );
  }

  const primary = slot.primaryFailure ?? options.primaryError;
  options.browserSlots.delete(slot.workerId);
  options.primaryFailures?.delete(slot.workerId);
  if (bindingError !== undefined) preservePrimaryError(primary, bindingError);
  if (slot.primaryFailure !== null) {
    try {
      reporter.structuredLine(JSON.stringify({
        phase: "BATCH_RUN",
        event: "RESIDENT_BROWSER_OPEN_FAILED",
        worker: slot.workerId,
        reason: primaryFailureReason(primary),
        errorName: primary instanceof Error && /^[A-Za-z0-9_]+$/.test(primary.name)
          ? primary.name : "Error",
        cleanupComplete: true,
      }));
    } catch {
      // Reporting must not replace the primary error or its fatal category.
    }
  }
  // The coordinator already retries ordinary errors. Preserve the original
  // type so capacity/fatal errors still stop, after the failed slot is closed.
  throw primary;
}

async function markRouteCleanupUncertainForSlot(
  routeStateStore: RouteCleanupStateStore | undefined,
  slot: ThreadBrowserSlot,
): Promise<void> {
  try {
    await routeStateStore?.markCleanupUncertain(
      slot.routeLease.route.fingerprint(),
      slot.routeLease.leaseId,
    );
  } catch {
    // The in-memory slot remains registered and the fatal error below keeps
    // the route held even when the diagnostic journal cannot be written.
  }
}

async function markRouteCleanupUncertain(
  routeStateStore: RouteCleanupStateStore,
  routeLease: LiveNetworkRouteLease,
): Promise<void> {
  try {
    await routeStateStore.markCleanupUncertain(
      routeLease.route.fingerprint(),
      routeLease.leaseId,
    );
  } catch {
    // The in-memory route lease remains held.  A journal write failure must
    // never turn an unproven browser cleanup into an available route.
  }
}

type RouteCleanupStateStore = Pick<
  LiveNetworkRouteStateStore,
  "markCleanupUncertain"
> & Partial<Pick<LiveNetworkRouteStateStore, "clearCleanupUncertain">>;

async function clearRouteCleanupUncertain(
  routePool: Pick<LiveNetworkRoutePool, "clearCleanupUncertain"> | undefined,
  routeStateStore: RouteCleanupStateStore | undefined,
  routeLease: LiveNetworkRouteLease,
): Promise<void> {
  if (routePool !== undefined) {
    await routePool.clearCleanupUncertain(routeLease.route.fingerprint());
    return;
  }
  await routeStateStore?.clearCleanupUncertain?.(
    routeLease.route.fingerprint(),
    routeLease.leaseId,
  );
}

export async function cleanupRetainedBrowsersAfterFatal(
  error: unknown,
  options: {
    readonly retention?: Pick<typeof latestLiveBrowserRetention, "closeAll">;
    readonly report?: (line: string) => void;
  } = {},
): Promise<never> {
  try {
    await (options.retention ?? latestLiveBrowserRetention).closeAll();
  } catch (cleanupError) {
    try {
      (options.report ?? ((line: string) => reporter.structuredLine(line)))(JSON.stringify({
        phase: "BATCH_CLEANUP",
        event: "RETAINED_BROWSER_CLEANUP_FAILED",
        reason: cleanupReason(cleanupError),
        primaryReason: primaryFailureReason(error),
      }));
    } catch {
      // Cleanup diagnostics are best effort and must not replace the fatal.
    }
  }
  throw error;
}

export async function runOne(
  applicant: BatchApplicantRecord,
  routeLease: LiveNetworkRouteLease,
  signal: AbortSignal,
  runUntil: RunUntilCheckpoint | null,
  settings: LiveNetworkSettings,
  applicantStatusStore: Pick<ApplicantStatusStore, "disable">,
  appointmentStatusStore: AppointmentStatusStore,
  discord?: DiscordRemoteStatus | null,
  autoVerification?: AutoFicationsConfig | null,
  debugModeState?: DebugModeState,
  workerId?: number,
  dependencies: {
    readonly runApplicantAttempt?: typeof runApplicantAttempt;
    readonly openLiveBrowserRuntime?: typeof openLiveBrowserRuntime;
    readonly slot?: ThreadBrowserSlot;
    readonly residentBrowser?: boolean;
  } = {},
): Promise<BatchAttemptResult> {
  const target = applicant.targets[applicant.targetIndex];
  if (target === undefined) throw new FatalBatchAttemptError("INVALID_TARGET_INDEX");
  const confirmationHandlers = createDurableConfirmationHandlers({
    applicantId: applicant.id,
    applicantFingerprint: applicant.applicantFingerprint,
    province: target.province,
    route: routeLease.route.id,
    authoritativeEmptyMayCreate:
      applicant.activeDocument.current === applicant.applicant.documentNumber,
    ...(applicant.applicant.condition_continuos === undefined
      ? {}
      : { condition_continuos: applicant.applicant.condition_continuos }),
    enabled: applicant.applicant.enabled,
    ...(applicant.applicant.appointmentWindow === undefined
      ? {}
      : { appointmentWindow: applicant.applicant.appointmentWindow }),
    ...(applicant.routing.mode === "RECOVER_EXISTING"
      ? { locator: applicant.routing.locator }
      : {}),
    state: applicant.durableConfirmation,
    statusStore: appointmentStatusStore,
    disableApplicant: () => disableApplicantAfterDurableConfirmation(
      applicant,
      applicantStatusStore,
    ),
    ...(discord === undefined || discord === null ? {} : { discord }),
  });
  try {
    const attempt = await (dependencies.runApplicantAttempt ?? runApplicantAttempt)(
      applicant.activeDocument.forAttempt(applicant.applicant),
      target,
      routeLease.route,
      {
        signal,
        workspaceRoot: workspace,
        environment: process.env,
        ...(autoVerification === undefined ? {} : {
          autoFicationsConfig: autoFicationsConfigForProvince(
            target.province,
            autoVerification,
          ),
        }),
        ...(debugModeState === undefined ? {} : { debugModeState }),
        profileSettings: {
          headless: settings.headless ?? false,
          persistentProfiles: settings.persistentProfiles,
          maxPersistentProfiles: settings.maxPersistentProfiles,
          ...(settings.protectedIds === undefined
            ? {}
            : { protectedIds: settings.protectedIds }),
          ...(settings.browserSystems === undefined
            ? {}
            : { browserSystems: settings.browserSystems }),
          onExitIpChange: settings.onExitIpChange,
        },
        ...(workerId === undefined ? {} : { workerId }),
        retention: latestLiveBrowserRetention,
        ...(dependencies.residentBrowser === undefined
          ? {}
          : { residentBrowser: dependencies.residentBrowser }),
        ...(dependencies.slot === undefined
          ? {}
          : {
              openLiveBrowserRuntime: (input, launchDependencies) =>
                dependencies.slot!.run(
                  input.binding,
                  () => (dependencies.openLiveBrowserRuntime ?? openLiveBrowserRuntime)(
                    input,
                    launchDependencies,
                  ),
                ) as never,
            }),
        verificationLog: (line) => {
          reporter.structuredLine(line);
          const step = discordStep(line);
          if (step !== null) void discord?.observeStep(applicant.id, step);
        },
        ...(workerId === undefined ? {} : {
          onProfileSelected: (selection) => reporter.profileSelected({
            workerId,
            applicantId: applicant.id,
            routeId: selection.route,
            proxyPort: selection.proxyPort,
            exitIp: selection.exitIp,
            exitIpHash: selection.exitIpHash,
            logicalProfileId: selection.logicalProfileId,
            adsPowerProfileId: selection.adsPowerProfileId,
            profileAction: selection.profileAction,
            preflightExitIpHash: selection.preflightExitIpHash,
            browserExitSamples: selection.browserExitSamples,
            browserExitStable: selection.browserExitStable,
            mappingIdentitySource: selection.mappingIdentitySource,
          }),
          onProfileSelectionError: () => reporter.profileSelectionLogFailed(),
        }),
        onWebsiteConfirmed: confirmationHandlers.onWebsiteConfirmed,
        onBeforeFinalSubmit: confirmationHandlers.onBeforeFinalSubmit,
        onAuthoritativeEmpty: confirmationHandlers.onAuthoritativeEmpty,
        onPdfPublished: confirmationHandlers.onPdfPublished,
        onPostConfirmationFailure: confirmationHandlers.onPostConfirmationFailure,
        routing: applicant.routing,
        ...(runUntil === null ? {} : { runUntil }),
      },
    );
    let normalizedAttempt = attempt;
    if (
      applicant.routing.mode === "RECOVER_EXISTING" &&
      (attempt.outcome === "CONFIRMED" || attempt.outcome === "EXISTING_APPOINTMENT")
    ) {
      if (attempt.outcome === "CONFIRMED") {
        await clearUnknownAfterRecoveredAppointment(
          applicant,
          routeLease.route.id,
          appointmentStatusStore,
        );
      }
      const authoritativeConfirmation = attempt.authoritativeConfirmation;
      if (authoritativeConfirmation === undefined) {
        // A recovery result without the website's appointment facts cannot be
        // classified or disabled safely.
        return {
          ...attempt,
          outcome: "ACTION_REQUIRED",
          haltApplicant: true,
        };
      }
      const classification = classifyConfirmationContinuation(
        authoritativeConfirmation,
        {
          enabled: applicant.applicant.enabled,
          ...(applicant.applicant.condition_continuos === undefined
            ? {}
            : { condition_continuos: applicant.applicant.condition_continuos }),
          ...(applicant.applicant.appointmentWindow === undefined
            ? {}
            : { appointmentWindow: applicant.applicant.appointmentWindow }),
        },
      );
      if ("kind" in classification) {
        return {
          ...attempt,
          outcome: "ACTION_REQUIRED",
          haltApplicant: true,
        };
      }
      normalizedAttempt = {
        ...attempt,
        authoritativeConfirmation,
        ...classification,
      };
    }
    if (applicant.durableConfirmation.persistenceFailed) {
      throw new FatalBatchAttemptError("CONFIRMATION_STATUS_PERSIST_FAILED");
    }
    if (
      normalizedAttempt.continueAfterConfirmation === true &&
      (!applicant.applicant.enabled || applicant.applicant.condition_continuos !== true)
    ) {
      normalizedAttempt = {
        ...normalizedAttempt,
        continueAfterConfirmation: false,
      };
    }
    if (normalizedAttempt.continueAfterConfirmation === true) {
      const hasIdealDateInHistory = applicant.durableConfirmation.appointmentStatus?.appointments
        .some(({ confirmation }) =>
          appointmentDateIsIdeal(confirmation.date, applicant.applicant.appointmentWindow)
        ) ?? false;
      if (hasIdealDateInHistory) {
        normalizedAttempt = {
          ...normalizedAttempt,
          continueAfterConfirmation: false,
        };
      }
    }
    if (normalizedAttempt.continueAfterConfirmation === true) {
      const currentAppointment = applicant.durableConfirmation.appointmentStatus === null
        ? null
        : applicant.routing.mode === "RECOVER_EXISTING"
          ? appointmentByLocator(
              applicant.durableConfirmation.appointmentStatus,
              applicant.routing.locator,
            )
          : latestAppointment(applicant.durableConfirmation.appointmentStatus);
      if (
        currentAppointment === null ||
        !canContinueAfterConfirmedPdf(
          applicant.durableConfirmation,
          currentAppointment.confirmation.locator,
        )
      ) {
        if (currentAppointment === null) return { outcome: "ACTION_REQUIRED" };
        const recovery = currentAppointment;
        const stored = recovery.confirmation;
        applicant.routing = recoveredRouting(stored);
        return {
          ...normalizedAttempt,
          outcome: "ACTION_REQUIRED",
        };
      }
      applicant.routing = { mode: "CREATE_NEW" };
    }
    applicant.routing = routeNextAttemptFailClosed(
      applicant.durableConfirmation,
      applicant.routing,
    );
    if (
      applicant.routing.mode === "RECONCILE_UNKNOWN" &&
      applicant.durableConfirmation.appointmentStatus?.appointment.state !== "RESULT_UNKNOWN"
    ) {
      applicant.routing = routeAfterUnknownClear(applicant);
    }
    return normalizedAttempt;
  } catch (error) {
    if (error instanceof BatchAttemptCleanupFailure) {
      const candidate = error.result;
      if (typeof candidate === "object" && candidate !== null &&
          typeof (candidate as { readonly outcome?: unknown }).outcome === "string") {
        const preserved = batchResult(
          candidate as Parameters<typeof batchResult>[0],
        );
        if (preserved.outcome === "SHADOW_BAN" ||
            preserved.outcome === "PROXY_NO_RESPONSE") {
           // Keep the authoritative business result. The coordinator will
           // apply its route disposition. Only browser/Profile cleanup keeps
           // the route owner uncertain; SMS cleanup is an independent pending
           // provider action.
           return {
             ...preserved,
             ...(error.routeCleanupUncertain ? { cleanupUncertain: true } : {}),
             cleanupFailure: cleanupReason(error.cleanupCause),
           };
        }
      }
      throw error;
    }
    if (error instanceof FatalBatchAttemptError || isAdsPowerProfileCapacityError(error)) {
      throw error;
    }
    return { outcome: "OTHER_FAILURE" };
  }
}

function isAdsPowerProfileCapacityError(error: unknown): boolean {
  if (error instanceof AdsPowerProfileCapacityError) return true;
  if (!(error instanceof Error)) return false;
  const candidate = error as Error & { readonly code?: unknown; readonly fatal?: unknown };
  return candidate.message === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED" ||
    candidate.code === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED" ||
    candidate.fatal === true && candidate.code === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED";
}

function isBatchFatalError(error: unknown): boolean {
  return error instanceof FatalBatchAttemptError ||
    isAdsPowerProfileCapacityError(error);
}

export function residentSlotCleanupFailure(
  primary?: unknown,
  cleanupError?: unknown,
): FatalBatchAttemptError | BatchAttemptCleanupFailure {
  const result = typeof primary === "object" && primary !== null &&
      typeof (primary as { outcome?: unknown }).outcome === "string"
    ? primary as BatchAttemptResult
    : { outcome: "OTHER_FAILURE" as const };
  const failure = isBatchFatalError(primary)
    ? new FatalBatchAttemptError("RESIDENT_BROWSER_SLOT_CLEANUP_FAILED")
    : new BatchAttemptCleanupFailure(result, cleanupError);
  failure.message = "RESIDENT_BROWSER_SLOT_CLEANUP_FAILED";
  if (primary !== undefined) {
    try {
      Object.defineProperty(failure, "cause", {
        value: primary,
        configurable: true,
      });
    } catch {
      // Keep the fatal cleanup category when a platform error is sealed.
    }
  }
  if (cleanupError !== undefined) {
    try {
      Object.defineProperty(failure, "cleanupCause", {
        value: cleanupError,
        configurable: true,
      });
    } catch {
      // The cleanup category remains visible in the fatal message.
    }
  }
  return failure;
}

function preservePrimaryError(primary: unknown, cleanupError: unknown): void {
  if (!(primary instanceof Error)) return;
  try {
    if (primary.cause === undefined) {
      Object.defineProperty(primary, "cause", {
        value: cleanupError,
        configurable: true,
      });
    } else {
      const target = primary as Error & { readonly cleanupCause?: unknown };
      if (target.cleanupCause === undefined) {
        Object.defineProperty(primary, "cleanupCause", {
          value: cleanupError,
          configurable: true,
        });
      }
    }
  } catch {
    // Preserve the original failure even when the error object is sealed.
  }
}

function cleanupReason(error: unknown): string {
  if (!(error instanceof Error)) return "RETAINED_BROWSER_CLEANUP_FAILED";
  return /^[A-Z0-9_]+$/.test(error.message)
    ? error.message
    : "RETAINED_BROWSER_CLEANUP_FAILED";
}

function errorCauseReason(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const cause = (error as Error & { readonly cause?: unknown }).cause;
  if (cause === undefined || cause === error) return null;
  return failureReason(cause);
}

function errorCleanupCauseReason(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const cleanupCause = (error as Error & { readonly cleanupCause?: unknown }).cleanupCause;
  if (cleanupCause === undefined || cleanupCause === error) return null;
  return cleanupReason(cleanupCause);
}

function primaryFailureReason(error: unknown): string {
  return error instanceof Error
    ? errorCauseReason(error) ?? cleanupReason(error)
    : failureReason(error) ?? cleanupReason(error);
}

function primaryFailureReasonOrNull(error: unknown): string | null {
  return error === undefined ? null : primaryFailureReason(error);
}

function failureReason(error: unknown): string | null {
  if (error instanceof Error) return cleanupReason(error);
  if (typeof error !== "object" || error === null) return null;
  const outcome = (error as { readonly outcome?: unknown }).outcome;
  return typeof outcome === "string" && /^[A-Z0-9_]+$/.test(outcome)
    ? `ATTEMPT_${outcome}`
    : null;
}

export async function disableApplicantAfterDurableConfirmation(
  applicant: Pick<
    BatchApplicantRecord,
    "id" | "applicantFingerprint" | "durableConfirmation"
  >,
  statusStore: Pick<ApplicantStatusStore, "disable">,
): Promise<void> {
  if (applicant.durableConfirmation.appointmentStatus?.appointment.state !== "CONFIRMED") {
    throw new Error("CONFIRMATION_NOT_DURABLY_PERSISTED");
  }
  await statusStore.disable(applicant.id, applicant.applicantFingerprint);
}

export function createDurableConfirmationHandlers(input: {
  readonly applicantId: string;
  readonly applicantFingerprint: string;
  readonly province: string;
  readonly route?: string;
  /** False when the final submit used a rotated document not present in source input. */
  readonly authoritativeEmptyMayCreate?: boolean;
  /** Locator whose delivery state is being recovered, when restarting. */
  readonly locator?: string;
  readonly enabled?: boolean;
  readonly condition_continuos?: boolean;
  readonly appointmentWindow?: AppointmentWindow;
  readonly state: DurableConfirmationRuntimeState;
  readonly statusStore: Pick<AppointmentStatusStore, "save"> &
    Partial<Pick<AppointmentStatusStore, "load" | "update">>;
  /** Invoked only after the website confirmation record was persisted. */
  readonly disableApplicant?: () => Promise<void>;
  readonly discord?: Pick<
    DiscordRemoteStatus,
    "markConfirmed" | "attachApplicantPdf" | "majorEvent"
  >;
  readonly clock?: () => Date;
}): DurableConfirmationHandlers {
  const now = () => (input.clock ?? (() => new Date()))().toISOString();
  let latestDecision: ConfirmationContinuationDecision | undefined;
  let currentLocator = input.locator;
  const persist = async (record: AppointmentStatusRecord): Promise<void> => {
    try {
      await input.statusStore.save(record);
      input.state.appointmentStatus = record;
    } catch (error) {
      input.state.persistenceFailed = true;
      throw error;
    }
  };
  const updateRecord = async (
    updater: (record: AppointmentStatusRecord | null) => AppointmentStatusRecord,
  ): Promise<AppointmentStatusRecord> => {
    if (input.statusStore.update === undefined) {
      const updated = updater(input.state.appointmentStatus);
      await persist(updated);
      return updated;
    }
    try {
      const updated = await input.statusStore.update(
        input.applicantId,
        input.applicantFingerprint,
        updater,
      );
      input.state.appointmentStatus = updated;
      return updated;
    } catch (error) {
      input.state.persistenceFailed = true;
      throw error;
    }
  };
  return {
    onBeforeFinalSubmit: async () => {
      const updatedAt = now();
      await updateRecord((currentRecord) => {
        // Parallel workers may submit; preserve any confirmation already saved.
        if (currentRecord?.appointment.state === "CONFIRMED") {
          return currentRecord;
        }
        const base = currentRecord ?? createAppointmentStatusRecord({
          applicantId: input.applicantId,
          fingerprint: input.applicantFingerprint,
          updatedAt,
        });
        const attempted = withAttemptOutcome(base, {
          outcome: "SUBMIT_RESULT_UNKNOWN",
          reason: input.authoritativeEmptyMayCreate === false
            ? "ROTATED_DOCUMENT_RECONCILIATION_REQUIRED"
            : "FINAL_SUBMIT_LATCHED",
          province: input.province,
          route: input.route ?? null,
          updatedAt,
        });
        return withAppointmentResultUnknown(attempted, updatedAt);
      });
    },
    onAuthoritativeEmpty: async () => {
      const updatedAt = now();
      await updateRecord((currentRecord) => {
        if (currentRecord === null || currentRecord.appointment.state !== "RESULT_UNKNOWN") {
          throw new Error("AUTHORITATIVE_EMPTY_REQUIRES_RESULT_UNKNOWN");
        }
        if (currentRecord.latestAttempt.reason === "ROTATED_DOCUMENT_RECONCILIATION_REQUIRED") {
          throw new Error("ROTATED_DOCUMENT_RECONCILIATION_REQUIRED");
        }
        const updated = withAttemptOutcome(currentRecord, {
          outcome: "AUTHORITATIVE_EMPTY",
          reason: null,
          province: input.province,
          route: input.route ?? null,
          updatedAt,
        });
        return clearAppointmentState(updated, updatedAt);
      });
    },
    onWebsiteConfirmed: async (confirmation, documentNumber) => {
      const decision = classifyConfirmationContinuation(confirmation, {
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.condition_continuos === undefined
          ? {}
          : { condition_continuos: input.condition_continuos }),
        ...(input.appointmentWindow === undefined
          ? {}
          : { appointmentWindow: input.appointmentWindow }),
      });
      if ("kind" in decision) {
        throw new Error(decision.reason);
      }
      latestDecision = decision;
      currentLocator = confirmation.locator;
      await updateRecord((currentRecord) => {
        const confirmationInput = {
          locator: confirmation.locator,
          date: confirmation.date,
          time: confirmation.time,
          office: confirmation.office,
          procedure: confirmation.procedure,
          province: input.province,
          confirmedAt: confirmation.confirmedAt,
          documentNumber,
        };
        const base = currentRecord ?? createAppointmentStatusRecord({
          applicantId: input.applicantId,
          fingerprint: input.applicantFingerprint,
          updatedAt: confirmation.confirmedAt,
        });
        const confirmed = confirmation.source === ConfirmationSource.POST_SUBMIT_LOOKUP
          ? withAuthoritativeAppointmentConfirmation(base, confirmationInput)
          : withAppointmentConfirmation(base, confirmationInput);
        return confirmed.appointmentState === "RESULT_UNKNOWN"
          ? clearAppointmentState(confirmed, confirmation.confirmedAt)
          : confirmed;
      });
      if (!decision.continueAfterConfirmation) {
        try {
          await input.disableApplicant?.();
        } catch {
          input.state.disableFailed = true;
          try {
            await updateRecord((currentRecord) => withAttemptOutcome(
              currentRecord!,
              {
                outcome: "APPLICANT_DISABLE_FAILED",
                reason: "APPLICANT_DISABLE_FAILED",
                province: input.province,
                route: input.route ?? null,
                updatedAt: now(),
              },
            ));
          } catch {
            // The confirmed appointment remains in memory and the caller will
            // still fail closed even if this second status write also fails.
          }
          throw new Error("APPLICANT_DISABLE_FAILED");
        }
      }
      if (input.discord === undefined) return decision;
      try {
        await input.discord.markConfirmed(
          input.applicantId,
          confirmation.locator,
          decision.continueAfterConfirmation
            ? `网站已明确确认预约（${confirmation.date} ${confirmation.time}）。PDF 回执正在处理，保存完成后将继续寻找理想日期。`
            : `网站已明确确认预约（${confirmation.date} ${confirmation.time}）。请勿重新预约；PDF 回执正在处理。`,
        );
        await updateRecord((currentRecord) => withDiscordStatus(
          currentRecord!,
          confirmation.locator,
          {
            status: "SENT",
            failureReason: null,
            updatedAt: now(),
          },
        ));
      } catch {
        await updateRecord((currentRecord) => withDiscordStatus(
          currentRecord!,
          confirmation.locator,
          {
            status: "FAILED",
            failureReason: "DISCORD_CONFIRMATION_FAILED",
            updatedAt: now(),
          },
        ));
      }
      return decision;
    },
    onPdfPublished: async (published) => {
      const publishedLocator = published.locator;
      const locator = publishedLocator ?? currentLocator ?? (
        input.state.appointmentStatus === null
          ? undefined
          : latestAppointment(input.state.appointmentStatus)?.confirmation.locator
      );
      if (locator === undefined) throw new Error("APPOINTMENT_LOCATOR_REQUIRED");
      if (publishedLocator === undefined) currentLocator = locator;
      await updateRecord((currentRecord) => withPdfStatus(
        currentRecord!,
        locator,
        {
          status: "SAVED",
          evidence: {
            uri: published.uri,
            sha256: published.sha256,
            byteLength: published.byteLength,
          },
          failureReason: null,
          updatedAt: now(),
        },
      ));
      if (input.discord === undefined) return;
      if (!published.uri.startsWith("file:")) throw new Error("DISCORD_PDF_URI_INVALID");
      const filePath = fileURLToPath(published.uri);
      await input.discord.attachApplicantPdf(input.applicantId, locator, {
        filePath,
        fileName: basename(filePath),
        sha256: published.sha256,
        byteLength: published.byteLength,
      });
    },
    onPostConfirmationFailure: async (failure, failureLocator) => {
      const locator = failureLocator ?? currentLocator ?? (
        input.state.appointmentStatus === null
          ? undefined
          : latestAppointment(input.state.appointmentStatus)?.confirmation.locator
      );
      if (locator === undefined) throw new Error("APPOINTMENT_LOCATOR_REQUIRED");
      if (failureLocator === undefined) currentLocator = locator;
      if (failure === "PDF_EXPORT_FAILED") {
        await updateRecord((currentRecord) => withPdfStatus(
          currentRecord!,
          locator,
          {
            status: "FAILED",
            evidence: null,
            failureReason: failure,
            updatedAt: now(),
          },
        ));
      } else {
        await updateRecord((currentRecord) => withDiscordStatus(
          currentRecord!,
          locator,
          {
            status: "FAILED",
            failureReason: failure,
            updatedAt: now(),
          },
        ));
      }
      const pdfFailure = failure === "PDF_EXPORT_FAILED";
      await input.discord?.majorEvent(
        input.applicantId,
        failure,
        pdfFailure
          ? "网站预约已经确认；只有 PDF 回执保存失败。请勿重新预约，需要人工登录网站下载回执。"
          : "网站预约已经确认且 PDF 已保存；Discord 回执发送失败。请勿重新预约，请人工检查或补发回执。",
        {
          needsAction: pdfFailure,
          dedupeKey: `${failure}:${input.applicantId}:${scopedLocatorKey(locator)}`,
        },
      ).catch(() => undefined);
    },
    canDisableApplicant: () =>
      input.state.appointmentStatus?.appointment.state === "CONFIRMED" &&
      latestDecision?.continueAfterConfirmation !== true,
  };
}

function clearAppointmentState(
  record: AppointmentStatusRecord,
  updatedAt: string,
): AppointmentStatusRecord {
  const {
    appointmentState: _appointmentState,
    appointment: _appointment,
    pdf: _pdf,
    discord: _discord,
    ...core
  } = record;
  return normalizeAppointmentStatusRecord({
    ...core,
    updatedAt,
  });
}

async function clearUnknownAfterRecoveredAppointment(
  applicant: BatchApplicantRecord,
  route: string,
  statusStore: AppointmentStatusStore,
): Promise<void> {
  if (applicant.durableConfirmation.appointmentStatus?.appointment.state !== "RESULT_UNKNOWN") {
    return;
  }
  const updatedAt = new Date().toISOString();
  try {
    const updated = await statusStore.update(
      applicant.id,
      applicant.applicantFingerprint,
      (currentRecord) => {
        if (currentRecord === null) throw new Error("CONFIRMATION_STATUS_NOT_INITIALIZED");
        if (currentRecord.appointment.state !== "RESULT_UNKNOWN") return currentRecord;
        return clearAppointmentState(withAttemptOutcome(currentRecord, {
          outcome: "RECOVERED_EXISTING",
          reason: null,
          province: applicant.targets[applicant.targetIndex]?.province ?? null,
          route,
          updatedAt,
        }), updatedAt);
      },
    );
    applicant.durableConfirmation.appointmentStatus = updated;
  } catch {
    applicant.durableConfirmation.persistenceFailed = true;
    throw new FatalBatchAttemptError("CONFIRMATION_STATUS_PERSIST_FAILED");
  }
}

function createDiscordRemoteStatus(
  localAppData: string,
  config: DiscordNotificationConfig,
): DiscordRemoteStatus | null {
  if (!config.enabled) return null;
  const client = new DiscordWebhookClient({
    timeoutMs: config.webhookTimeoutMs,
    maxRetries: config.webhookMaxRetries,
    retryBaseMs: config.webhookRetryBaseMs,
  });
  return new DiscordRemoteStatus({
    webhookUrl: config.webhookUrl!,
    pdfRoot: resolve(workspace, "output", "pdf"),
    statePath: join(localAppData, "cita-huellas-assistant", "discord", "remote-status.json"),
    transport: client,
  });
}

function discordStep(line: string): string | null {
  if (line.startsWith("[verification]")) return "OCR";
  try {
    const value = JSON.parse(line) as { phase?: unknown; state?: unknown; event?: unknown };
    if (value.phase === "AUTOFICATIONS_SMS") return "SMS";
    if (value.phase === "NAVIGATION_STATE" && typeof value.state === "string") {
      return value.state;
    }
  } catch {
    // Only known structured progress is used; raw error text is never sent.
  }
  return null;
}

function scopedLocatorKey(locator: string): string {
  const normalized = locator.trim();
  return /^[A-Za-z0-9_.-]{1,128}$/.test(normalized)
    ? normalized
    : createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 32);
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
  readonly totalEnabled: number;
  readonly selectedNew: number;
  readonly excludedByCaseLimit: number;
  readonly recovery: number;
  readonly remainingSelected: number;
  readonly routesExhausted: boolean;
  readonly routes: readonly unknown[];
}): void {
  reporter.complete(value);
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
