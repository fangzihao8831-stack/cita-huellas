import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseRunUntilCheckpoint, type RunUntilCheckpoint } from "../src/adapters/run-until-policy.js";
import {
  classifyConfirmationContinuation,
  runApplicantAttempt,
  type ConfirmationContinuationDecision,
  type ApplicantAttemptRouting,
  type RunApplicantAttemptOptions,
} from "../src/app/applicant-attempt.js";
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
  FatalBatchAttemptError,
  LiveBatchCoordinator,
  type BatchAttemptResult,
} from "../src/batch/live-batch-coordinator.js";
import {
  createLiveNetworkRoutes,
  liveNetworkModeIncludesDirect,
  liveNetworkModeUsesProxy,
} from "../src/network/live-network-route.js";
import { LiveNetworkRoutePool } from "../src/network/live-network-route-pool.js";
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

async function runBatch(
  statusStore: ApplicantStatusStore,
  appointmentStatusStore: AppointmentStatusStore,
  runUntil: RunUntilCheckpoint | null,
  localAppData: string,
): Promise<void> {
  // One immutable snapshot governs the entire batch. File edits apply next run.
  const unifiedSettings = await loadUnifiedSettings(workspace);
  const settings = liveNetworkSettingsFromUnifiedSettings(unifiedSettings);
  const integrations = integrationSettingsFromUnifiedSettings(unifiedSettings);
  const caseLimit = unifiedSettings.runtime.caseLimit;
  const source = await readLocalApplicants(sourcePath);
  const restartWork = await buildRestartSafeBatchWork(
    source.applicants,
    appointmentStatusStore,
  );
  const selection = selectRestartSafeBatchWork(restartWork, caseLimit);
  const { selectedWork } = selection;
  const totalEnabled = source.applicants.filter(({ enabled }) => enabled).length;
  if (selectedWork.length === 0) {
    writeBatchComplete({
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
    ? await readProxyEntries(settings.proxyFile)
    : [];
  const routes = createLiveNetworkRoutes(proxies, {
    includeDirect: liveNetworkModeIncludesDirect(settings.networkMode),
  });
  const routePool = new LiveNetworkRoutePool(routes, {
    cooldownMs: settings.routeCooldownSeconds * 1_000,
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
  const discord = createDiscordRemoteStatus(localAppData, integrations.discord);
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

  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const coordinator = new LiveBatchCoordinator<BatchApplicantRecord>({
      threads: runPolicy.threads,
      cycleDelayMs: unifiedSettings.runtime.attemptIntervalSeconds * 1_000,
      routePool,
      runAttempt: async (applicant, routeLease, signal) => {
        const attempt = await runOne(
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
        );
        const rotatedAttempt = preserveShadowBanOnRotationFailure(
          applicant.activeDocument,
          attempt,
        );
        if (rotatedAttempt.outcome === "STOPPED_AT_CHECKPOINT") {
          abort.abort("run-until stop completed");
        }
        const now = Date.now();
        return advanceLiveTarget(
          applicant,
          rotatedAttempt,
          now,
          now + unifiedSettings.runtime.attemptIntervalSeconds * 1_000,
        );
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
    const result = await coordinator.run(applicants, abort.signal);
    writeBatchComplete({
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
  } finally {
    if (heartbeat !== null) clearInterval(heartbeat);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function runOne(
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
    const attempt = await runApplicantAttempt(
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
          persistentProfiles: settings.persistentProfiles,
          maxPersistentProfiles: settings.maxPersistentProfiles,
          ...(settings.browserSystems === undefined
            ? {}
            : { browserSystems: settings.browserSystems }),
          onExitIpChange: settings.onExitIpChange,
        },
        verificationLog: (line) => {
          reporter.structuredLine(line);
          const step = discordStep(line);
          if (step !== null) void discord?.observeStep(applicant.id, step);
        },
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
    if (error instanceof FatalBatchAttemptError) throw error;
    return { outcome: "OTHER_FAILURE" };
  }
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
    Partial<Pick<AppointmentStatusStore, "update">>;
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
