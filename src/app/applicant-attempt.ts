import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { Page } from "playwright";

import {
  TomaDeHuellasAdapter,
  type AdapterDurabilityRuntime,
  type AdapterRunResult,
  type VerificationReloadRecovery,
} from "../adapters/toma-de-huellas-adapter.js";
import {
  BaselineGuard,
  appointmentApplicantHash,
  candidateMatchesPreferences,
  type AppointmentCandidate,
} from "../booking/baseline-guard.js";
import { createDomConfirmationProvider } from "../adapters/dom-production-providers.js";
import type { RunUntilCheckpoint } from "../adapters/run-until-policy.js";
import {
  LiveAppointmentNavigator,
  LiveNavigationError,
  ICPPLUS_ENTRY_URL,
  PUBLIC_ENTRY_URL,
  SanitizedErrorEvidenceCollector,
  isVerifiedExplicitProxyRejectionEvidence,
  type AuthoritativeBaselineOutcome,
} from "../browser/index.js";
import {
  BatchAttemptCleanupFailure,
  FatalBatchAttemptError,
  type BatchAttemptResult,
} from "../batch/live-batch-coordinator.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ErrorKind,
  PageState,
  RunOutcome,
  isFlaggedOutcome,
  appointmentWindowDates,
  createBookingCase,
  recordAppointmentConfirmation,
  type AppointmentPreferenceTier,
  type BookingCase,
} from "../domain/index.js";
import { resolveProcedureChoice } from "../config/procedure-options.js";
import { ErrorClassifier, type ErrorEvidence } from "../errors/index.js";
import { VerificationStorage } from "../interaction/verification-storage.js";
import {
  VerificationTextRecognizerError,
  recognizeVerificationText,
} from "../interaction/verification-text-recognizer.js";
import {
  VerificationWorkflowError,
  advanceAfterVerification,
  discardVerification,
  fillVerificationAnswer,
  reloadVerificationChallenge,
  verification,
} from "../interaction/verification.js";
import type { LiveNetworkRoute } from "../network/live-network-route.js";
import {
  DEFAULT_LIVE_NETWORK_SETTINGS,
} from "../network/live-network-settings.js";
import type {
  CommitConfirmationInput,
  DurableConfirmation,
} from "../orchestration/types.js";
import {
  JsonlPageChangeMonitor,
  type ActionScreenshotLabel,
} from "../observability/page-change-monitor.js";
import {
  readDebugModeState,
  type DebugModeState,
} from "../observability/debug-mode.js";
import { liveHarContextOptions } from "../observability/live-har-capture.js";
import { DiscordBookingNotifier } from "../notifications/discord-booking-notifier.js";
import {
  VerifiedPdfExporter,
  renderHtmlReceiptToPdf,
  type PublishedPdfEvidence,
  type VerifiedPdfPublishInput,
} from "../receipt/verified-pdf-exporter.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
} from "../runtime/browser-action-sequence.js";
import { CONTROL_READINESS_TIMEOUT_MS } from "../runtime/control-readiness.js";
import {
  FinalSubmitDispatchError,
  type FinalSubmitCommand,
  type FinalSubmitDispatcher,
  type ReviewSubmitContext,
} from "../runtime/single-submit-dispatcher.js";
import type { ApplicantTarget, LocalApplicant } from "../security/local-applicant-source.js";
import type {
  AppointmentSelectionMetadata,
  RunBoundBrowserContext,
} from "../runtime/run-browser-context.js";
import {
  AutoFicationsClient,
  BarcelonaSmsSession,
  JsonBarcelonaSmsPendingCleanupStore,
  fillBarcelonaSmsCode,
  isBarcelonaSmsCodeRequired,
  loadBarcelonaAutoFicationsConfig,
  type AutoFicationsConfig,
} from "../sms/index.js";
import {
  DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
  openLiveBrowserRuntime,
  type LiveBrowserPersistentProfileSettings,
  type LiveBrowserProfileSelection,
} from "./live-browser.js";
import type { AdsPowerLiveRuntimeOwner as LiveBrowserRuntimeOwner } from "../browser/adspower/adspower-live-context.js";
import { AdsPowerProfileCapacityError } from "../browser/persistence/persistent-profile-registry.js";
import {
  keepLiveBrowserOpen,
  LatestLiveBrowserRetention,
  latestLiveBrowserRetention,
  type RetainedLiveBrowser,
} from "./live-browser-retention.js";
import {
  classifyConfirmationContinuation,
  type ConfirmationContinuationDecision,
} from "./continuous-appointment-policy.js";

const EXPLICIT_PROXY_REJECTION_RESULTS = new WeakSet<object>();

function isVerifiedExplicitProxyRejectionResult(value: unknown): value is AdapterRunResult {
  return value !== null && typeof value === "object" &&
    EXPLICIT_PROXY_REJECTION_RESULTS.has(value);
}

export {
  classifyConfirmationContinuation,
  type AuthoritativePreferenceClassification,
  type ConfirmationClassification,
  type ConfirmationContinuationDecision,
} from "./continuous-appointment-policy.js";

/** Published evidence carries the authoritative locator through post-processing. */
export type PublishedAppointmentPdfEvidence = PublishedPdfEvidence & {
  readonly locator?: string;
};

export interface ApplicantAttemptExecutionInput {
  readonly applicant: LocalApplicant;
  readonly bookingCase: BookingCase;
  readonly route: LiveNetworkRoute;
  readonly runId: string;
  readonly signal?: AbortSignal;
  readonly workspaceRoot: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly debugModeState: DebugModeState;
  readonly autoFicationsConfig?: AutoFicationsConfig | null;
  readonly clock: () => Date;
  readonly profileSettings: PersistentProfileRuntimeSettings;
  readonly workerId?: number;
  readonly retention?: LatestLiveBrowserRetention;
  /** Existing worker slot runtime, when this applicant is a healthy retry. */
  readonly residentRuntime?: LiveBrowserRuntimeOwner;
  /** Keep the AdsPower runtime alive after this run for another applicant. */
  readonly residentBrowser?: boolean;
  readonly verificationModelEvalDir?: string;
  readonly verificationLog?: (message: string) => void;
  readonly openLiveBrowserRuntime?: typeof openLiveBrowserRuntime;
  readonly onProfileSelected?: (selection: LiveBrowserProfileSelection) => void | Promise<void>;
  readonly onProfileSelectionError?: () => void | Promise<void>;
  readonly runUntil?: RunUntilCheckpoint;
  readonly routing: ApplicantAttemptRouting;
  readonly onBeforeFinalSubmit?: () => Promise<void>;
  readonly onAuthoritativeEmpty?: () => Promise<void>;
  readonly onWebsiteConfirmed?: (
    confirmation: DurableConfirmation,
    documentNumber: string,
  ) => Promise<ConfirmationContinuationDecision | void>;
  readonly onPostConfirmationFailure?: (
    failure: "PDF_EXPORT_FAILED" | "BOOKED_DISCORD_FAILED",
    locator?: string,
  ) => Promise<void>;
  readonly onPdfPublished?: (published: PublishedAppointmentPdfEvidence) => Promise<void>;
}

export type ApplicantAttemptExecution = (
  input: ApplicantAttemptExecutionInput,
) => Promise<AdapterRunResult>;

/** Barcelona verification can read the code only from the provider number submitted at CONTACT. */
export function barcelonaContactPhoneProvider(
  smsSession: Pick<BarcelonaSmsSession, "phoneForContact"> | null,
): (() => Promise<string>) | undefined {
  return smsSession === null ? undefined : () => smsSession.phoneForContact();
}

export type ApplicantAttemptRouting =
  | { readonly mode: "CREATE_NEW" }
  | {
      readonly mode: "RECOVER_EXISTING";
      readonly locator: string;
      readonly confirmation: DurableConfirmation;
    }
  | { readonly mode: "RECONCILE_UNKNOWN" };

export interface RunApplicantAttemptOptions {
  readonly signal?: AbortSignal;
  readonly workspaceRoot?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly debugModeState?: DebugModeState;
  readonly autoFicationsConfig?: AutoFicationsConfig | null;
  readonly publicEntryUrl?: string;
  readonly procedureEntryUrl?: string;
  readonly verificationModelEvalDir?: string;
  readonly verificationLog?: (message: string) => void;
  readonly openLiveBrowserRuntime?: typeof openLiveBrowserRuntime;
  readonly onProfileSelected?: (selection: LiveBrowserProfileSelection) => void | Promise<void>;
  readonly onProfileSelectionError?: () => void | Promise<void>;
  readonly runUntil?: RunUntilCheckpoint;
  readonly clock?: () => Date;
  readonly runIdFactory?: () => string;
  readonly execute?: ApplicantAttemptExecution;
  readonly profileSettings?: PersistentProfileRuntimeSettings;
  readonly workerId?: number;
  readonly retention?: LatestLiveBrowserRetention;
  readonly residentRuntime?: LiveBrowserRuntimeOwner;
  readonly residentBrowser?: boolean;
  readonly routing?: ApplicantAttemptRouting;
  readonly onBeforeFinalSubmit?: () => Promise<void>;
  readonly onAuthoritativeEmpty?: () => Promise<void>;
  readonly onWebsiteConfirmed?: (
    confirmation: DurableConfirmation,
    documentNumber: string,
  ) => Promise<ConfirmationContinuationDecision | void>;
  readonly onPostConfirmationFailure?: (
    failure: "PDF_EXPORT_FAILED" | "BOOKED_DISCORD_FAILED",
    locator?: string,
  ) => Promise<void>;
  readonly onPdfPublished?: (published: PublishedAppointmentPdfEvidence) => Promise<void>;
}

export interface PublishApplicantConfirmationInput {
  readonly applicant: LocalApplicant;
  readonly bookingCase: BookingCase;
  readonly runId: string;
  readonly session: RunBoundBrowserContext;
  readonly confirmation: DurableConfirmation;
  readonly receipt: Pick<LiveAppointmentNavigator, "fetchReceipt">;
  readonly exporter: Pick<VerifiedPdfExporter, "publishWithEvidence">;
  readonly notifier?: Pick<DiscordBookingNotifier, "send">;
}

/**
 * The process-local final-submit fence. A failed attempt ends with the process
 * state discarded; the next attempt starts from the site's Solicitar Cita
 * duplicate check instead of replaying browser state.
 */
export class InMemoryFinalSubmitDispatcher implements FinalSubmitDispatcher {
  readonly #binding: { readonly caseId: string; readonly runId: string };
  readonly #signal: AbortSignal | undefined;
  readonly #beforeFinalSubmit: (() => Promise<void>) | undefined;
  #reviewPrepared = false;
  #claimed = false;
  #dispatching = false;
  #externalCallReturned = false;
  #confirmation: CommitConfirmationInput | null = null;

  public constructor(
    binding: { readonly caseId: string; readonly runId: string },
    signal?: AbortSignal,
    beforeFinalSubmit?: () => Promise<void>,
  ) {
    this.#binding = Object.freeze({ ...binding });
    this.#signal = signal;
    this.#beforeFinalSubmit = beforeFinalSubmit;
  }

  public get binding(): { readonly caseId: string; readonly runId: string } {
    return { ...this.#binding };
  }

  public get confirmation(): CommitConfirmationInput | null {
    return this.#confirmation === null ? null : structuredClone(this.#confirmation);
  }

  public get claimed(): boolean {
    return this.#claimed;
  }

  public async prepareReview(_context: ReviewSubmitContext): Promise<void> {
    if (this.#claimed || this.#dispatching) {
      throw new FinalSubmitDispatchError(
        "DUPLICATE_DISPATCH",
        "final submit dispatcher has already been claimed",
      );
    }
    this.#reviewPrepared = true;
  }

  public async dispatch<T>(command: FinalSubmitCommand<T>): Promise<T> {
    if (command.bookingCaseId !== this.#binding.caseId) {
      throw new FinalSubmitDispatchError(
        "BINDING_MISMATCH",
        "final submit command belongs to another case",
      );
    }
    if (command.operation !== AppointmentIntent.CREATE_NEW) {
      throw new FinalSubmitDispatchError(
        "RECOVERY_SUBMIT_FORBIDDEN",
        "only CREATE_NEW may dispatch final submit",
      );
    }
    if (!this.#reviewPrepared) {
      throw new FinalSubmitDispatchError(
        "PERMIT_NOT_PREPARED",
        "the live review page has not been verified",
      );
    }
    if (this.#signal?.aborted) {
      throw new FinalSubmitDispatchError(
        "PERMIT_NOT_PREPARED",
        "the attempt was stopped before final submit",
      );
    }
    if (this.#claimed || this.#dispatching) {
      throw new FinalSubmitDispatchError(
        "DUPLICATE_DISPATCH",
        "final submit dispatcher has already been claimed",
      );
    }
    // Claim the in-memory fence before the first await.  A second caller can
    // otherwise pass the check above while the durable latch is pending and
    // both calls would eventually perform the external submit.
    this.#dispatching = true;
    try {
      await this.#beforeFinalSubmit?.();
      if (this.#signal?.aborted) {
        throw new FinalSubmitDispatchError(
          "PERMIT_NOT_PREPARED",
          "the attempt was stopped before final submit",
        );
      }
      this.#claimed = true;
      try {
        const result = await command.perform();
        this.#externalCallReturned = true;
        return result;
      } catch (cause) {
        throw new FinalSubmitDispatchError(
          "SUBMIT_RESULT_UNKNOWN",
          "the final submit call did not return a known result",
          { cause },
        );
      }
    } finally {
      this.#dispatching = false;
    }
  }

  public async commitConfirmation(input: CommitConfirmationInput): Promise<void> {
    if (!this.#claimed || !this.#externalCallReturned) {
      throw new FinalSubmitDispatchError(
        "CONFIRMATION_BEFORE_SUBMIT",
        "confirmation was observed before final submit returned",
      );
    }
    this.#confirmation = structuredClone(input);
  }

  public async markOutcomeUnknown(): Promise<void> {
    // The claimed bit remains set for the rest of this process-local attempt.
  }
}

export async function runApplicantAttempt(
  applicant: LocalApplicant,
  target: ApplicantTarget,
  route: LiveNetworkRoute,
  options: RunApplicantAttemptOptions = {},
): Promise<BatchAttemptResult> {
  const clock = options.clock ?? (() => new Date());
  const now = validClock(clock).toISOString();
  const runId = requiredId((options.runIdFactory ?? randomUUID)(), "runId");
  const routing = options.routing ?? { mode: "CREATE_NEW" };
  const bookingCase = createBookingCase({
    caseId: applicantAttemptCaseId(applicant, target),
    documentType: applicant.documentType,
    documentNumber: applicant.documentNumber,
    fullName: applicant.fullName,
    nationality: applicant.nationality,
    phone: applicant.phone,
    email: applicant.email,
    provincePreference: target.province,
    procedure: resolveProcedureChoice(applicant.procedure),
    acceptableOffices: target.acceptableOffices,
    acceptableDates: applicant.appointmentWindow === undefined
      ? []
      : appointmentWindowDates(applicant.appointmentWindow),
    acceptableTimeRanges: applicant.appointmentWindow?.dailyTimeRanges ?? [],
    condition_continuos: applicant.condition_continuos ?? false,
    ...(applicant.appointmentWindow === undefined
      ? {}
      : { appointmentWindow: applicant.appointmentWindow }),
    appointmentIntent: routing.mode === "RECOVER_EXISTING"
      ? AppointmentIntent.RECOVER_EXISTING
      : AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: routing.mode === "RECOVER_EXISTING"
      ? routing.locator
      : null,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now,
  });
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const debugModeState = options.debugModeState ??
    await readApplicantAttemptDebugModeState(workspaceRoot);
  const execute = options.execute ?? ((input) => executeLiveApplicantAttempt(
    input,
    options.publicEntryUrl ?? PUBLIC_ENTRY_URL,
    options.procedureEntryUrl ?? ICPPLUS_ENTRY_URL,
    debugModeState,
  ));
  const result = await execute({
    applicant,
    bookingCase,
    route,
    runId,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    workspaceRoot,
    environment: options.environment ?? process.env,
    debugModeState,
    ...(options.autoFicationsConfig === undefined
      ? {}
      : { autoFicationsConfig: options.autoFicationsConfig }),
    clock,
    routing,
    profileSettings: options.profileSettings ?? {
      persistentProfiles: DEFAULT_LIVE_NETWORK_SETTINGS.persistentProfiles,
      maxPersistentProfiles: DEFAULT_LIVE_NETWORK_SETTINGS.maxPersistentProfiles,
      onExitIpChange: DEFAULT_LIVE_NETWORK_SETTINGS.onExitIpChange,
    },
    ...(options.workerId === undefined ? {} : { workerId: options.workerId }),
    ...(options.retention === undefined ? {} : { retention: options.retention }),
    ...(options.residentRuntime === undefined
      ? {}
      : { residentRuntime: options.residentRuntime }),
    ...(options.residentBrowser === undefined
      ? {}
      : { residentBrowser: options.residentBrowser }),
    ...(options.verificationModelEvalDir === undefined
      ? {}
      : { verificationModelEvalDir: options.verificationModelEvalDir }),
    ...(options.verificationLog === undefined
      ? {}
      : { verificationLog: options.verificationLog }),
    ...(options.openLiveBrowserRuntime === undefined
      ? {}
      : { openLiveBrowserRuntime: options.openLiveBrowserRuntime }),
    ...(options.onProfileSelected === undefined
      ? {}
      : { onProfileSelected: options.onProfileSelected }),
    ...(options.onProfileSelectionError === undefined
      ? {}
      : { onProfileSelectionError: options.onProfileSelectionError }),
    ...(options.onWebsiteConfirmed === undefined
      ? {}
      : { onWebsiteConfirmed: options.onWebsiteConfirmed }),
    ...(options.onBeforeFinalSubmit === undefined
      ? {}
      : { onBeforeFinalSubmit: options.onBeforeFinalSubmit }),
    ...(options.onAuthoritativeEmpty === undefined
      ? {}
      : { onAuthoritativeEmpty: options.onAuthoritativeEmpty }),
    ...(options.onPostConfirmationFailure === undefined
      ? {}
      : { onPostConfirmationFailure: options.onPostConfirmationFailure }),
    ...(options.onPdfPublished === undefined ? {} : { onPdfPublished: options.onPdfPublished }),
    ...(options.runUntil === undefined ? {} : { runUntil: options.runUntil }),
  });
  return batchResult(result);
}

async function executeLiveApplicantAttempt(
  input: ApplicantAttemptExecutionInput,
  publicEntryUrl: string,
  procedureEntryUrl: string,
  debugModeState: DebugModeState,
): Promise<AdapterRunResult> {
  if (input.signal?.aborted) return stoppedResult();
  let session: RunBoundBrowserContext | null = null;
  let runtime: LiveBrowserRuntimeOwner | null = null;
  let collector: SanitizedErrorEvidenceCollector | null = null;
  let dispatcher: InMemoryFinalSubmitDispatcher | null = null;
  let abortBeforeSubmit: (() => void) | null = null;
  let pageChangeObserver: JsonlPageChangeMonitor | null = null;
  let smsSession: BarcelonaSmsSession | null = null;
  let retainBrowserForManualIntervention = false;
  let selectedProfile: LiveBrowserProfileSelection | null = null;
  let confirmationDecision: ConfirmationContinuationDecision | undefined;
  let confirmationFailureReason: string | undefined;
  let lastResult: AdapterRunResult | null = null;
  const finish = async (value: AdapterRunResult): Promise<AdapterRunResult> => {
    const recorded = await recordTimelineResult(pageChangeObserver, value);
    lastResult = recorded;
    return recorded;
  };
  const onWebsiteConfirmed = input.onWebsiteConfirmed === undefined
    ? undefined
    : async (
        confirmation: DurableConfirmation,
        documentNumber: string,
      ): Promise<ConfirmationContinuationDecision | void> => {
        let decision: ConfirmationContinuationDecision | void;
        try {
          decision = await input.onWebsiteConfirmed!(confirmation, documentNumber);
        } catch (error) {
          confirmationFailureReason = error instanceof Error
            ? error.message
            : "CONFIRMATION_STATUS_PERSIST_FAILED";
          throw error;
        }
        const classified = readConfirmationContinuationDecision(decision);
        if (classified !== null) {
          confirmationDecision = classified;
        }
        return decision;
      };
  try {
    const retention = input.retention ?? latestLiveBrowserRetention;
    const workerId = input.workerId ?? 1;
    await retention.prepareWorker(workerId);
    const smsConfig = input.autoFicationsConfig === undefined
      ? loadBarcelonaAutoFicationsConfig(
          input.bookingCase.provincePreference,
          input.environment,
        )
      : input.autoFicationsConfig;
    if (smsConfig !== null) {
      smsSession = new BarcelonaSmsSession({
        client: new AutoFicationsClient(smsConfig),
        config: smsConfig,
        pendingCleanup: new JsonBarcelonaSmsPendingCleanupStore(
          resolve(input.workspaceRoot, "reports", "sms", "pending-cleanup.json"),
        ),
        ...(input.verificationLog === undefined
          ? {}
          : {
              audit: (event: Readonly<Record<string, unknown>>) =>
                input.verificationLog!(JSON.stringify(event)),
            }),
      });
    }
    await liveHarContextOptions(
      input.workspaceRoot,
      input.runId,
      input.environment,
      debugModeState,
    );
    const binding = { caseId: input.bookingCase.caseId, runId: input.runId };
    let opened: { readonly session: RunBoundBrowserContext; readonly runtime: LiveBrowserRuntimeOwner };
    if (input.residentRuntime !== undefined) {
      const session = await input.residentRuntime.openRun(binding);
      opened = { session, runtime: input.residentRuntime };
    } else {
      const openRuntime = input.openLiveBrowserRuntime ?? openLiveBrowserRuntime;
      opened = await openRuntime({
        route: input.route,
        environment: input.environment,
        profileSettings: input.profileSettings,
        binding,
        identityKey: applicantIdentityKey(input.applicant.id),
        contextOptions: {
          ...DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
        },
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        onProfileSelected: async (selection) => {
          selectedProfile = selection;
          await input.onProfileSelected?.(selection);
        },
        ...(input.onProfileSelectionError === undefined
          ? {}
          : { onProfileSelectionError: input.onProfileSelectionError }),
      }, {
        registerPendingCleanup: (owner) => {
          const adsPowerProfileId = selectedProfile?.adsPowerProfileId;
          return retention.adoptPending({
            workerId,
            ...(adsPowerProfileId === undefined ? {} : { adsPowerProfileId }),
            owner,
          });
        },
      });
    }
    session = opened.session;
    runtime = opened.runtime;
    abortBeforeSubmit = () => {
      if (dispatcher?.claimed) return;
      const owner = runtime ?? session;
      void owner?.close().catch(() => undefined);
    };
    input.signal?.addEventListener("abort", abortBeforeSubmit, { once: true });
    if (input.signal?.aborted) return await finish(stoppedResult());
    const page = await session.page();
    collector = new SanitizedErrorEvidenceCollector(page, input.route.kind === "PROXY");
    const actions = new BrowserActionSequence({
      delayMs: LIVE_BROWSER_ACTION_DELAY_MS,
      jitterMs: LIVE_BROWSER_ACTION_JITTER_MS,
      initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS,
      targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS,
      targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
    });
    pageChangeObserver = await createRunTimelineMonitor({
      workspaceRoot: input.workspaceRoot,
      caseId: input.bookingCase.caseId,
      runId: input.runId,
      debugModeState,
    });
    pageChangeObserver = startRunTimelineMonitorBestEffort(
      pageChangeObserver,
      page,
      { routeId: input.route.id, routeKind: input.route.kind },
    );
    const navigator = new LiveAppointmentNavigator({
      publicEntryUrl,
      procedureEntryUrl,
      initialRequestUsesProxy: input.route.kind === "PROXY",
      actionSequence: actions,
      clock: input.clock,
      ...(pageChangeObserver === null ? {} : { pageChangeObserver }),
    });
    await navigator.navigateToOptions({
      session,
      bookingCase: input.bookingCase,
      runId: input.runId,
    });
    if (input.signal?.aborted) {
      return await finish(stoppedResult());
    }
    const boundSession = session;

    if (input.routing.mode === "RECOVER_EXISTING") {
      const authoritative = await navigator.queryAuthoritativeFromOptions({
        session: boundSession,
        bookingCase: input.bookingCase,
        runId: input.runId,
      });
      const decision = decideStoredRecovery(input.bookingCase, authoritative);
      if (decision.kind === "ACTION_REQUIRED") {
        return await finish(result(
          RunOutcome.ACTION_REQUIRED,
          PageState.UNKNOWN_PAGE,
          decision.reason,
        ));
      }
      const confirmation = decision.confirmation;
      const classification = classifyConfirmationContinuation(
        confirmation,
        {
          enabled: input.applicant.enabled,
          ...(input.bookingCase.condition_continuos === undefined
            ? {}
            : { condition_continuos: input.bookingCase.condition_continuos }),
          ...(input.bookingCase.appointmentWindow === undefined
            ? {}
            : { appointmentWindow: input.bookingCase.appointmentWindow }),
        },
      );
      if ("kind" in classification) {
        return await finish(result(
          RunOutcome.ACTION_REQUIRED,
          decision.finalState,
          classification.reason,
        ));
      }
      const confirmationPersisted = await persistConfirmationBeforePostProcessing({
        confirmation,
        documentNumber: decision.candidate.documentNumber,
        ...(onWebsiteConfirmed === undefined ? {} : { onWebsiteConfirmed }),
        ...(input.verificationLog === undefined ? {} : { log: input.verificationLog }),
        postProcess: () => publishApplicantConfirmationBestEffort({
          applicant: input.applicant,
          bookingCase: input.bookingCase,
          runId: input.runId,
          session: boundSession,
          confirmation,
          receipt: navigator,
          exporter: createLiveReceiptExporter(
            resolve(input.workspaceRoot, "output", "pdf"),
            boundSession,
          ),
        }, input.verificationLog, input.onPostConfirmationFailure, input.onPdfPublished),
      });
      if (!confirmationPersisted) {
        const disableFailed = confirmationFailureReason === "APPLICANT_DISABLE_FAILED";
        return await finish(result(
          RunOutcome.ACTION_REQUIRED,
          decision.finalState,
          disableFailed ? "APPLICANT_DISABLE_FAILED" : "CONFIRMATION_STATUS_PERSIST_FAILED",
          undefined,
          disableFailed,
        ));
      }
      return await finish({
        outcome: RunOutcome.CONFIRMED,
        finalState: decision.finalState,
        transitions: 0,
        lastMarker: "stored-confirmation-recovered",
        reason: "STORED_CONFIRMATION_RECOVERED",
        authoritativeConfirmation: confirmation,
        ...classification,
      });
    }

    if (input.routing.mode === "RECONCILE_UNKNOWN") {
      const authoritative = await navigator.queryAuthoritativeFromOptions({
        session,
        bookingCase: input.bookingCase,
        runId: input.runId,
      });
      const decision = decideUnknownReconciliation(input.bookingCase, authoritative);
      if (decision.kind === "ACTION_REQUIRED") {
        return await finish(result(
          RunOutcome.ACTION_REQUIRED,
          PageState.UNKNOWN_PAGE,
          decision.reason,
        ));
      }
      if (decision.kind === "CREATE_NEW") {
        if (input.onAuthoritativeEmpty === undefined) {
          return await finish(result(
            RunOutcome.ACTION_REQUIRED,
            PageState.UNKNOWN_PAGE,
            "AUTHORITATIVE_EMPTY_NOT_PERSISTED",
          ));
        }
        try {
          await input.onAuthoritativeEmpty();
        } catch {
          return await finish(result(
            RunOutcome.ACTION_REQUIRED,
            PageState.UNKNOWN_PAGE,
            "AUTHORITATIVE_EMPTY_NOT_PERSISTED",
          ));
        }
      } else {
        if (onWebsiteConfirmed === undefined) {
          return await finish(result(
            RunOutcome.ACTION_REQUIRED,
            decision.finalState,
            "CONFIRMATION_STATUS_PERSIST_REQUIRED",
          ));
        }
        const persisted = await persistConfirmationBeforePostProcessing({
          confirmation: decision.confirmation,
          documentNumber: input.bookingCase.documentNumber,
          onWebsiteConfirmed,
          ...(input.verificationLog === undefined ? {} : { log: input.verificationLog }),
          postProcess: () => publishApplicantConfirmationBestEffort({
            applicant: input.applicant,
            bookingCase: input.bookingCase,
            runId: input.runId,
            session: boundSession,
            confirmation: decision.confirmation,
            receipt: navigator,
            exporter: createLiveReceiptExporter(
              resolve(input.workspaceRoot, "output", "pdf"),
              boundSession,
            ),
          }, input.verificationLog, input.onPostConfirmationFailure, input.onPdfPublished),
        });
        return await finish(persisted
          ? {
              outcome: RunOutcome.CONFIRMED,
              finalState: decision.finalState,
              transitions: 0,
              lastMarker: "authoritative-existing-recovered",
              reason: "AUTHORITATIVE_EXISTING_RECOVERED",
              ...confirmationDecision,
            }
          : result(
              RunOutcome.ACTION_REQUIRED,
              decision.finalState,
              "CONFIRMATION_STATUS_PERSIST_FAILED",
            ));
      }
    }

    dispatcher = new InMemoryFinalSubmitDispatcher(
      { caseId: input.bookingCase.caseId, runId: input.runId },
      input.signal,
      input.onBeforeFinalSubmit,
    );
    const confirmationProvider = createDomConfirmationProvider({
      metadata: () => ({
        source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
        confirmedAt: validClock(input.clock).toISOString(),
      }),
      proof: ({ confirmation }) => ({
        baselineHash: "memory:new-attempt",
        decision: {
          kind: "CONFIRMED" as const,
          locator: confirmation.locator,
          candidate: {
            locator: confirmation.locator,
            documentType: input.bookingCase.documentType,
            documentNumber: input.bookingCase.documentNumber,
            procedure: confirmation.procedure,
            office: confirmation.office,
            date: confirmation.date,
            time: confirmation.time,
          },
          finalSubmitCount: 0 as const,
        },
      }),
    });
    const verificationStorage = new VerificationStorage({
      workspaceRoot: input.workspaceRoot,
      debugModeState,
      ...(input.verificationLog === undefined
        ? {}
        : {
            onFailure: ({ attemptedPath, errorCode }) => input.verificationLog?.(
              JSON.stringify({
                phase: "VERIFICATION",
                event: "VERIFICATION_IMAGE_SAVE_FAILED",
                capturedAt: new Date().toISOString(),
                attemptedPath,
                errorCode,
              }),
            ),
          }),
    });
    const contactPhoneProvider = barcelonaContactPhoneProvider(smsSession);
    const adapter = new TomaDeHuellasAdapter({
      session,
      bookingCase: input.bookingCase,
      finalSubmitDispatcher: dispatcher,
      actionSequence: actions,
      ...(contactPhoneProvider === undefined
        ? {}
        : { contactPhoneProvider }),
      durability: inMemoryDurability(
        collector,
        input.clock,
        input.route.kind === "PROXY",
      ),
      verification: (observedPage, recovery) => runVerification({
        page: observedPage,
        actions,
        slotPreferences: input.bookingCase,
        recovery,
        onSlotSelected: async (selection) => {
          boundSession.rememberSelectedAppointment(selection);
          await pageChangeObserver?.recordAppointmentSelection?.(selection);
        },
        storage: verificationStorage,
        stopAfterFill: input.runUntil === "VERIFICATION_FILLED",
        ...(pageChangeObserver?.captureFilled === undefined
          ? {}
          : {
              captureFilled: (label) => pageChangeObserver?.captureFilled?.(
                observedPage,
                label,
              ),
            }),
        ...(smsSession === null ? {} : { smsSession }),
        ...(input.verificationModelEvalDir === undefined
          ? {}
          : { modelEvalDir: input.verificationModelEvalDir }),
        ...(input.verificationLog === undefined
          ? {}
          : { log: input.verificationLog }),
      }),
      confirmationProvider,
      ...(pageChangeObserver === null ? {} : { pageChangeObserver }),
      ...(input.runUntil === undefined ? {} : { runUntil: input.runUntil }),
    });
    const adapterResult = await adapter.run({
      maxTransitions: 40,
      deadlineMs: smsSession === null ? 120_000 : 360_000,
      maxStateDwellMs: smsSession === null ? 30_000 : 240_000,
      maxNoProgress: 3,
    });
    if (adapterResult.outcome !== RunOutcome.CONFIRMED) {
      if (
        input.bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW &&
        adapterResult.reason === "EXISTING_APPOINTMENT_DETECTED"
      ) {
        let authoritative: AuthoritativeBaselineOutcome;
        try {
          authoritative = await navigator.queryAuthoritativeFromOptions({
            session: boundSession,
            bookingCase: input.bookingCase,
            runId: input.runId,
          }, { resetCreateNew: false });
        } catch {
          return await finish(result(
            RunOutcome.ACTION_REQUIRED,
            PageState.UNKNOWN_PAGE,
            "AUTHORITATIVE_EXISTING_APPOINTMENT_UNRESOLVED",
            undefined,
            true,
          ));
        }
        const decision = decideUnknownReconciliation(input.bookingCase, authoritative);
        if (decision.kind !== "RECOVER_EXISTING") {
          return await finish(result(
            RunOutcome.ACTION_REQUIRED,
            decision.kind === "ACTION_REQUIRED" ? PageState.UNKNOWN_PAGE : PageState.PROVINCE,
            decision.kind === "ACTION_REQUIRED"
              ? decision.reason
              : "AUTHORITATIVE_EXISTING_APPOINTMENT_UNRESOLVED",
            undefined,
            true,
          ));
        }
        const confirmation = decision.confirmation;
        const classification = classifyConfirmationContinuation(
          confirmation,
          {
            enabled: input.applicant.enabled,
            ...(input.bookingCase.condition_continuos === undefined
              ? {}
              : { condition_continuos: input.bookingCase.condition_continuos }),
            ...(input.bookingCase.appointmentWindow === undefined
              ? {}
              : { appointmentWindow: input.bookingCase.appointmentWindow }),
          },
        );
        if ("kind" in classification) {
          return await finish(result(
            RunOutcome.ACTION_REQUIRED,
            decision.finalState,
            classification.reason,
            undefined,
            true,
          ));
        }
        const confirmationPersisted = await persistConfirmationBeforePostProcessing({
          confirmation,
          documentNumber: decision.candidate.documentNumber,
          ...(onWebsiteConfirmed === undefined ? {} : { onWebsiteConfirmed }),
          ...(input.verificationLog === undefined ? {} : { log: input.verificationLog }),
          postProcess: () => publishApplicantConfirmationBestEffort({
            applicant: input.applicant,
            bookingCase: input.bookingCase,
            runId: input.runId,
            session: boundSession,
            confirmation,
            receipt: navigator,
            exporter: createLiveReceiptExporter(
              resolve(input.workspaceRoot, "output", "pdf"),
              boundSession,
            ),
          }, input.verificationLog, input.onPostConfirmationFailure, input.onPdfPublished),
        });
        if (!confirmationPersisted) {
          const disableFailed = confirmationFailureReason === "APPLICANT_DISABLE_FAILED";
          return await finish(result(
            RunOutcome.ACTION_REQUIRED,
            decision.finalState,
            disableFailed ? "APPLICANT_DISABLE_FAILED" : "CONFIRMATION_STATUS_PERSIST_FAILED",
            undefined,
            disableFailed,
          ));
        }
        return await finish({
          ...adapterResult,
          finalState: decision.finalState,
          authoritativeConfirmation: confirmation,
          ...classification,
        });
      }
      retainBrowserForManualIntervention =
        shouldRetainBrowserForManualIntervention(adapterResult);
      return await finish(adapterResult);
    }
    const confirmation = dispatcher.confirmation?.confirmation;
    if (confirmation === undefined) {
          return await finish(result(
        RunOutcome.UNKNOWN_COMMIT_RESULT,
        PageState.RECEIPT,
        "CONFIRMATION_NOT_CAPTURED",
      ));
    }
    const pdfRoot = resolve(input.workspaceRoot, "output", "pdf");
    if (session === null) throw new Error("CONFIRMED_SESSION_MISSING");
    const confirmedSession = session;
    const postProcess = () => publishApplicantConfirmationBestEffort({
        applicant: input.applicant,
        bookingCase: input.bookingCase,
        runId: input.runId,
        session: confirmedSession,
        confirmation,
        receipt: navigator,
        exporter: createLiveReceiptExporter(pdfRoot, confirmedSession),
      }, input.verificationLog, input.onPostConfirmationFailure, input.onPdfPublished);
    const confirmationPersisted = await persistConfirmationBeforePostProcessing({
      confirmation,
      documentNumber: input.bookingCase.documentNumber,
      ...(onWebsiteConfirmed === undefined
        ? {}
        : { onWebsiteConfirmed }),
      ...(input.verificationLog === undefined ? {} : { log: input.verificationLog }),
      postProcess,
    });
    if (!confirmationPersisted) {
          return await finish(result(
        RunOutcome.ACTION_REQUIRED,
        PageState.RECEIPT,
        "CONFIRMATION_STATUS_PERSIST_FAILED",
      ));
    }
    return await finish({
      ...adapterResult,
      ...confirmationDecision,
    });
  } catch (error) {
    await recordTimelineFailureBestEffort(pageChangeObserver, error);
    if (isAdsPowerProfileCapacityError(error)) throw error;
    return await finish(executionFailure(error));
  } finally {
    if (abortBeforeSubmit !== null) {
      input.signal?.removeEventListener("abort", abortBeforeSubmit);
    }
    collector?.dispose();
    await pageChangeObserver?.close().catch(() => undefined);
    const keepOpen = keepLiveBrowserOpen(input.environment, input.runUntil) ||
      retainBrowserForManualIntervention;
    // A retained browser is still the end of this applicant attempt. SMS
    // activations are run-local and must be released even when the browser is
    // kept open for the next lifecycle decision.
    const cleanupErrors: unknown[] = [];
    const profileCleanupErrors: unknown[] = [];
    const rejectionCleanupFailures: unknown[] = [];
    let rejectionCleanupRetrySucceeded = false;
    let smsCleanupFailed = false;
    try {
      await smsSession?.releaseIfUnused();
    } catch (error) {
      // SMS blacklist is part of the attempt's durable cleanup contract. Do
      // not hide a provider failure behind a successful booking result.
      smsCleanupFailed = true;
      cleanupErrors.push(smsPendingCleanupFailure(error));
    }
    const retainedProfileId =
      (selectedProfile as LiveBrowserProfileSelection | null)?.adsPowerProfileId;
    const residentRuntime = runtime;
    const completedResult = lastResult as AdapterRunResult | null;
    const completedOutcome = completedResult === null
      ? null
      : batchResult(completedResult).outcome;
    const shouldDiscardForRejection = completedResult !== null &&
      (isFlaggedOutcome(completedOutcome) ||
        isVerifiedExplicitProxyRejectionResult(completedResult) &&
          completedOutcome === "PAGE_REJECTED");
    if (shouldDiscardForRejection && residentRuntime !== null &&
        typeof residentRuntime.discardForRejection === "function" &&
        (isFlaggedOutcome(completedOutcome) || !input.signal?.aborted)) {
      // A Shadow Ban or explicit proxy rejection invalidates the route/Profile
      // pairing. Close the CDP owner first, then delete only through the
      // exclusive persistent-profile lease. Protected or uncertain profiles
      // remain fail-closed; NO_SLOTS never enters this destructive path.
      try {
        await residentRuntime.discardForRejection();
        if (residentRuntime.rejectionCleanupComplete !== true) {
          rejectionCleanupFailures.push(rejectionCleanupProofFailure());
        }
      } catch (error) {
        // A failed discard must not skip the ordinary terminal cleanup. The
        // owner/lease remains available for the rejection-aware retry below.
        rejectionCleanupFailures.push(error);
      }
    }
    if (rejectionCleanupFailures.length > 0 && residentRuntime !== null &&
        typeof residentRuntime.discardForRejection === "function") {
      try {
        await residentRuntime.discardForRejection();
        rejectionCleanupRetrySucceeded = residentRuntime.rejectionCleanupComplete === true;
        if (!rejectionCleanupRetrySucceeded) {
          rejectionCleanupFailures.push(rejectionCleanupProofFailure());
        }
      } catch (error) {
        rejectionCleanupFailures.push(error);
      }
    }
    const canReuseResidentBrowser = input.residentBrowser === true &&
      !keepOpen &&
      !input.signal?.aborted &&
      residentRuntime !== null &&
      isNoSlotsResult(lastResult) &&
      !smsCleanupFailed &&
      (dispatcher === null || dispatcher.claimed === false);
    if (canReuseResidentBrowser) {
      try {
        await residentRuntime.resetForReuse();
      } catch (error) {
        // A failed reset is never handed to the next applicant. Try the full
        // terminal cleanup path so an uncertain profile is retained pending.
        let cleanupError: unknown;
        try {
          await finalizeLiveApplicantRuntime({
            runtime: residentRuntime,
            session,
            keepOpen: false,
            retention: input.retention ?? latestLiveBrowserRetention,
            workerId: input.workerId ?? 1,
            ...(retainedProfileId === undefined ? {} : { adsPowerProfileId: retainedProfileId }),
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            ...(input.verificationLog === undefined ? {} : { log: input.verificationLog }),
          });
        } catch (secondary) {
          cleanupError = secondary;
        }
        cleanupErrors.push(residentBrowserResetFailure(error, cleanupError));
        profileCleanupErrors.push(cleanupErrors.at(-1));
      }
    } else {
      try {
        await finalizeLiveApplicantRuntime({
          runtime,
          session,
          keepOpen,
          retention: input.retention ?? latestLiveBrowserRetention,
          workerId: input.workerId ?? 1,
          ...(retainedProfileId === undefined
            ? {}
            : { adsPowerProfileId: retainedProfileId }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(input.verificationLog === undefined ? {} : { log: input.verificationLog }),
        });
      } catch (error) {
        if (shouldDiscardForRejection) {
          rejectionCleanupFailures.push(error);
          profileCleanupErrors.push(error);
        } else {
          cleanupErrors.push(error);
          profileCleanupErrors.push(error);
        }
      }
    }
    let recoveredRejectionCleanupWarning: string | undefined;
    if (rejectionCleanupFailures.length > 0) {
      const cleanupProven = rejectionCleanupRetrySucceeded ||
        residentRuntime !== null && residentRuntime.rejectionCleanupComplete === true;
      if (cleanupProven) {
        recoveredRejectionCleanupWarning = cleanupFailureReason(
          rejectionCleanupFailures[0],
        );
      } else {
        cleanupErrors.push(...rejectionCleanupFailures);
        profileCleanupErrors.push(...rejectionCleanupFailures);
      }
    }
    if (recoveredRejectionCleanupWarning !== undefined && lastResult !== null) {
      Object.assign(lastResult, {
        cleanupFailure: recoveredRejectionCleanupWarning,
      });
    }
    if (cleanupErrors.length > 0) {
      const cleanupFailure = aggregateAttemptCleanupFailures(cleanupErrors);
      if (completedResult !== null &&
           (isFlaggedOutcome(completedOutcome) || completedOutcome === "PROXY_NO_RESPONSE")) {
        // The site/proxy fact is already authoritative. Carry it across the
        // secondary cleanup failure so the batch can apply its disposition
        // while retaining the owner in a fail-closed cleanup state.
        throw new BatchAttemptCleanupFailure(completedResult, cleanupFailure, {
          routeCleanupUncertain: profileCleanupErrors.length > 0,
        });
      }
      throw cleanupFailure;
    }
  }
}

export async function persistConfirmationBeforePostProcessing(input: {
  readonly confirmation: DurableConfirmation;
  readonly documentNumber: string;
  readonly onWebsiteConfirmed?: (
    confirmation: DurableConfirmation,
    documentNumber: string,
  ) => Promise<ConfirmationContinuationDecision | void>;
  readonly postProcess: () => Promise<void>;
  readonly log?: (message: string) => void;
}): Promise<boolean> {
  try {
    await input.onWebsiteConfirmed?.(input.confirmation, input.documentNumber);
  } catch {
    input.log?.("[post-confirmation] CONFIRMATION_STATUS_PERSIST_FAILED");
    return false;
  }
  await input.postProcess();
  return true;
}

export type UnknownReconciliationDecision =
  | { readonly kind: "CREATE_NEW" }
  | {
      readonly kind: "RECOVER_EXISTING";
      readonly confirmation: DurableConfirmation;
      readonly candidate: AppointmentCandidate;
      readonly finalState: PageState.CONFIRMED | PageState.RECEIPT;
    }
  | {
      readonly kind: "ACTION_REQUIRED";
      readonly reason:
        | "AUTHORITATIVE_RESET_UNPROVEN"
        | "AUTHORITATIVE_RESULT_AMBIGUOUS"
        | "AUTHORITATIVE_APPOINTMENT_NOT_UNIQUE";
    };

export type StoredRecoveryDecision =
  | {
      readonly kind: "RECOVER_EXISTING";
      readonly candidate: AppointmentCandidate;
      readonly confirmation: DurableConfirmation;
      readonly finalState: PageState.CONFIRMED | PageState.RECEIPT;
    }
  | { readonly kind: "ACTION_REQUIRED"; readonly reason: string };

/** Converts an authoritative appointment row into the only confirmation facts
 * allowed to drive recovery classification and receipt publication. */
export function authoritativeConfirmationFromCandidate(
  candidate: AppointmentCandidate,
  confirmedAt: string,
): DurableConfirmation {
  return {
    locator: candidate.locator,
    procedure: candidate.procedure,
    office: candidate.office,
    date: candidate.date,
    time: candidate.time,
    source: ConfirmationSource.POST_SUBMIT_LOOKUP,
    confirmedAt,
  };
}

export function decideStoredRecovery(
  bookingCase: BookingCase,
  outcome: AuthoritativeBaselineOutcome,
): StoredRecoveryDecision {
  if (outcome.kind === "ACTION_REQUIRED") {
    return { kind: "ACTION_REQUIRED", reason: "AUTHORITATIVE_LOOKUP_UNPROVEN" };
  }
  if (
    outcome.proof.explicitEmpty ||
    (outcome.proof.state !== PageState.CONFIRMED &&
      outcome.proof.state !== PageState.RECEIPT)
  ) {
    return { kind: "ACTION_REQUIRED", reason: "STORED_APPOINTMENT_NOT_FOUND" };
  }
  const decision = new BaselineGuard().evaluate(
    bookingCase,
    outcome.proof.candidates,
  );
  if (decision.kind !== "RECOVER") {
    return {
      kind: "ACTION_REQUIRED",
      reason: decision.kind === "ACTION_REQUIRED"
        ? decision.reason
        : "STORED_APPOINTMENT_NOT_FOUND",
    };
  }
  return {
    kind: "RECOVER_EXISTING",
    candidate: decision.candidate,
    confirmation: authoritativeConfirmationFromCandidate(
      decision.candidate,
      outcome.proof.checkedAt,
    ),
    finalState: outcome.proof.state,
  };
}

/**
 * RESULT_UNKNOWN is allowed to become CREATE_NEW only when the authoritative
 * lookup proved an empty result and reset the browser to a fresh entry page.
 */
export function decideUnknownReconciliation(
  bookingCase: BookingCase,
  outcome: AuthoritativeBaselineOutcome,
): UnknownReconciliationDecision {
  if (outcome.kind === "ACTION_REQUIRED") {
    return { kind: "ACTION_REQUIRED", reason: "AUTHORITATIVE_RESET_UNPROVEN" };
  }
  const { proof } = outcome;
  if (proof.explicitEmpty) {
    if (proof.candidates.length !== 0 || outcome.reset === undefined) {
      return { kind: "ACTION_REQUIRED", reason: "AUTHORITATIVE_RESULT_AMBIGUOUS" };
    }
    return { kind: "CREATE_NEW" };
  }
  if (proof.state !== PageState.CONFIRMED && proof.state !== PageState.RECEIPT) {
    return { kind: "ACTION_REQUIRED", reason: "AUTHORITATIVE_RESULT_AMBIGUOUS" };
  }
  const applicantHash = appointmentApplicantHash(bookingCase);
  const matches = proof.candidates.filter((candidate) =>
    appointmentApplicantHash(candidate) === applicantHash &&
    candidateMatchesPreferences(bookingCase, candidate)
  );
  if (matches.length !== 1) {
    return { kind: "ACTION_REQUIRED", reason: "AUTHORITATIVE_APPOINTMENT_NOT_UNIQUE" };
  }
  const candidate = matches[0]!;
  return {
    kind: "RECOVER_EXISTING",
    candidate: structuredClone(candidate),
    finalState: proof.state,
    confirmation: authoritativeConfirmationFromCandidate(candidate, proof.checkedAt),
  };
}

export async function finalizeLiveApplicantRuntime(input: {
  readonly runtime: LiveBrowserRuntimeOwner | null;
  readonly session: RunBoundBrowserContext | null;
  readonly keepOpen: boolean;
  readonly retention?: LatestLiveBrowserRetention;
  readonly workerId?: number;
  readonly adsPowerProfileId?: string;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
}): Promise<void> {
  const retention = input.retention ?? latestLiveBrowserRetention;
  const workerId = input.workerId ?? 1;
  const owner = input.runtime ?? input.session;
  if (owner === null) return;
  try {
    if (input.keepOpen && input.runtime !== null) {
      const adsPowerProfileId = input.adsPowerProfileId ??
        runtimeAdsPowerProfileId(input.runtime);
      if (adsPowerProfileId === undefined) {
        throw new Error("ADSPOWER_PROFILE_ID_REQUIRED_FOR_RETENTION");
      }
      await retention.retain({
        workerId,
        adsPowerProfileId,
        owner: input.runtime,
      });
    }
    else {
      await waitBeforeBrowserClose(input.signal);
      await owner.close();
    }
  } catch (primaryError) {
    try {
      await retention.adoptPending({
        workerId,
        ...(input.adsPowerProfileId === undefined
          ? {}
          : { adsPowerProfileId: input.adsPowerProfileId }),
        owner,
      });
      input.log?.("[browser-cleanup] PENDING_RETRY");
    } catch (registrationError) {
      // If the pending registry cannot retain the owner, the route must stay
      // held forever until an explicit cleanup attempt proves it closed.
      throw cleanupUncertainFailure(owner, primaryError, registrationError);
    }
  }
}

function cleanupUncertainFailure(
  owner: RetainedLiveBrowser,
  primary: unknown,
  registrationError: unknown,
): FatalBatchAttemptError {
  const failure = new FatalBatchAttemptError("LIVE_BROWSER_CLEANUP_UNCERTAIN");
  Object.defineProperties(failure, {
    cause: { value: primary, configurable: true },
    cleanupCause: { value: registrationError, configurable: true },
    pendingCleanupOwner: { value: owner, configurable: true },
  });
  return failure;
}

function runtimeAdsPowerProfileId(
  runtime: LiveBrowserRuntimeOwner,
): string | undefined {
  const candidate = runtime as LiveBrowserRuntimeOwner & {
    readonly adsPowerProfileId?: unknown;
  };
  return typeof candidate.adsPowerProfileId === "string" &&
    candidate.adsPowerProfileId.trim() !== ""
    ? candidate.adsPowerProfileId
    : undefined;
}

export function shouldRetainBrowserForManualIntervention(
  result: Pick<AdapterRunResult, "outcome" | "finalState" | "reason">,
): boolean {
  void result;
  return false;
}

const BROWSER_RESULT_DISPLAY_MS = 2_000;

async function waitBeforeBrowserClose(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolveDelay) => {
    const timer = setTimeout(finish, BROWSER_RESULT_DISPLAY_MS);
    signal?.addEventListener("abort", finish, { once: true });
    function finish(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolveDelay();
    }
  });
}

export async function publishApplicantConfirmationBestEffort(
  input: PublishApplicantConfirmationInput,
  log?: (message: string) => void,
  onFailure?: (
    failure: "PDF_EXPORT_FAILED" | "BOOKED_DISCORD_FAILED",
    locator?: string,
  ) => Promise<void>,
  onPublished?: (published: PublishedAppointmentPdfEvidence) => Promise<void>,
): Promise<void> {
  const confirmedCase = recordAppointmentConfirmation(input.bookingCase, {
    confirmationId: input.confirmation.locator,
    source: input.confirmation.source,
    confirmedAt: input.confirmation.confirmedAt,
    appointmentAt: null,
    procedure: input.confirmation.procedure,
    office: input.confirmation.office,
    appointmentDate: input.confirmation.date,
    appointmentTime: input.confirmation.time,
  });
  let published: PublishedPdfEvidence;
  try {
    const bytes = await input.receipt.fetchReceipt({
      session: input.session,
      bookingCase: confirmedCase,
      runId: input.runId,
      locator: input.confirmation.locator,
    });
    published = await input.exporter.publishWithEvidence({
      caseId: input.bookingCase.caseId,
      locator: input.confirmation.locator,
      fullName: input.applicant.fullName,
      appointmentDate: input.confirmation.date,
      appointmentTime: input.confirmation.time,
      office: input.confirmation.office,
      procedure: input.confirmation.procedure,
      mediaType: receiptMediaType(bytes),
      bytes,
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      byteLength: bytes.length,
    });
  } catch {
    log?.("[post-confirmation] PDF_EXPORT_FAILED");
    await onFailure?.("PDF_EXPORT_FAILED", input.confirmation.locator);
    return;
  }
  if (onPublished !== undefined) {
    try {
      await onPublished({ ...published, locator: input.confirmation.locator });
    } catch {
      log?.("[post-confirmation] BOOKED_DISCORD_FAILED");
      await onFailure?.("BOOKED_DISCORD_FAILED", input.confirmation.locator);
    }
  }
  if (input.notifier === undefined) return;
  try {
    await input.notifier.send({
      fullName: input.applicant.fullName,
      procedure: input.confirmation.procedure,
      office: input.confirmation.office,
      appointmentDate: input.confirmation.date,
      appointmentTime: input.confirmation.time,
      locator: input.confirmation.locator,
      pdfUri: published.uri,
      pdfSha256: published.sha256,
      pdfByteLength: published.byteLength,
    });
  } catch {
    log?.("[post-confirmation] BOOKED_DISCORD_FAILED");
    await onFailure?.("BOOKED_DISCORD_FAILED", input.confirmation.locator);
  }
}

export async function publishApplicantConfirmation(
  input: PublishApplicantConfirmationInput,
): Promise<PublishedPdfEvidence> {
  const confirmedCase = recordAppointmentConfirmation(input.bookingCase, {
    confirmationId: input.confirmation.locator,
    source: input.confirmation.source,
    confirmedAt: input.confirmation.confirmedAt,
    appointmentAt: null,
    procedure: input.confirmation.procedure,
    office: input.confirmation.office,
    appointmentDate: input.confirmation.date,
    appointmentTime: input.confirmation.time,
  });
  const bytes = await input.receipt.fetchReceipt({
    session: input.session,
    bookingCase: confirmedCase,
    runId: input.runId,
    locator: input.confirmation.locator,
  });
  const published = await input.exporter.publishWithEvidence({
    caseId: input.bookingCase.caseId,
    locator: input.confirmation.locator,
    fullName: input.applicant.fullName,
    appointmentDate: input.confirmation.date,
    appointmentTime: input.confirmation.time,
    office: input.confirmation.office,
    procedure: input.confirmation.procedure,
    mediaType: receiptMediaType(bytes),
    bytes,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    byteLength: bytes.length,
  } satisfies VerifiedPdfPublishInput);
  await input.notifier?.send({
    fullName: input.applicant.fullName,
    procedure: input.confirmation.procedure,
    office: input.confirmation.office,
    appointmentDate: input.confirmation.date,
    appointmentTime: input.confirmation.time,
    locator: input.confirmation.locator,
    pdfUri: published.uri,
    pdfSha256: published.sha256,
    pdfByteLength: published.byteLength,
  });
  return published;
}

function createLiveReceiptExporter(
  directory: string,
  session: RunBoundBrowserContext,
): VerifiedPdfExporter {
  return new VerifiedPdfExporter(
    directory,
    (html) => renderHtmlReceiptToPdf(html, session.browserContext),
  );
}

function receiptMediaType(
  bytes: Buffer,
): "application/pdf" | "text/html" {
  const head = bytes.subarray(0, Math.min(bytes.length, 64)).toString("ascii");
  const tail = bytes.subarray(Math.max(0, bytes.length - 128)).toString("ascii");
  if (head.startsWith("%PDF-") && tail.includes("%%EOF")) {
    return "application/pdf";
  }
  const html = bytes.toString("utf8").trim().toLocaleLowerCase("en");
  if (
    (html.startsWith("<!doctype html") || html.startsWith("<html")) &&
    html.endsWith("</html>")
  ) return "text/html";
  throw new Error("RECEIPT_FORMAT_INVALID");
}

function inMemoryDurability(
  collector: SanitizedErrorEvidenceCollector,
  clock: () => Date,
  initialRequestUsesProxy = false,
): AdapterDurabilityRuntime {
  return {
    now: () => validClock(clock).getTime(),
    heartbeat: async () => undefined,
    checkpoint: async () => undefined,
    captureErrorEvidence: async () => {
      const evidence = await collector.captureVerified();
      return actionableErrorEvidence(evidence) ? evidence : null;
    },
    captureStallErrorEvidence: async () => {
      const evidence = collector.captureStallErrorEvidence();
      return actionableErrorEvidence(evidence) ? evidence : null;
    },
    transitionError: async (evidence) => {
      const classification = new ErrorClassifier().classify(evidence);
      const result: AdapterRunResult = {
        outcome: classification.kind === ErrorKind.BLOCKED
          ? RunOutcome.BLOCKED
          : classification.kind === ErrorKind.RATE_LIMITED
            ? RunOutcome.RETRY_SCHEDULED
            : RunOutcome.FLOW_STALLED,
        finalState: PageState.SITE_ERROR,
        transitions: 0,
        lastMarker: null,
        reason: classification.kind,
        ...(initialRequestUsesProxy &&
          explicitProxyRejectionEvidence(evidence)
          ? { explicitProxyRejection: true as const }
          : {}),
      };
      if (initialRequestUsesProxy && explicitProxyRejectionEvidence(evidence)) {
        EXPLICIT_PROXY_REJECTION_RESULTS.add(result);
      }
      return result;
    },
    transitionAdapterActionRequired: async (terminal) => ({
      outcome: RunOutcome.ACTION_REQUIRED,
      ...terminal,
    }),
    transitionFlowStalled: async (terminal) => ({
      outcome: RunOutcome.FLOW_STALLED,
      ...terminal,
    }),
  };
}

async function runVerification(input: {
  readonly page: Page;
  readonly actions: BrowserActionSequence;
  readonly slotPreferences: Pick<
    BookingCase,
    "acceptableDates" | "acceptableTimeRanges" | "appointmentWindow"
  >;
  readonly recovery: VerificationReloadRecovery;
  readonly onSlotSelected?: (
    selection: AppointmentSelectionMetadata,
  ) => Promise<void> | void;
  readonly storage: VerificationStorage;
  readonly stopAfterFill: boolean;
  readonly captureFilled?: (label: ActionScreenshotLabel) => Promise<void> | void;
  readonly smsSession?: Pick<BarcelonaSmsSession, "waitForCode">;
  readonly modelEvalDir?: string;
  readonly log?: (message: string) => void;
}): Promise<"FILLED" | void> {
  let captured: Awaited<ReturnType<typeof verification>> = null;
  let stage = "CAPTURE";
  try {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      stage = "CAPTURE";
      input.log?.(`[verification] attempt=${attempt} stage=${stage}`);
      captured = await verification(input.page, {
        timeoutMs: CONTROL_READINESS_TIMEOUT_MS,
        actionSequence: input.actions,
        acceptableDates: input.slotPreferences.acceptableDates,
        acceptableTimeRanges: input.slotPreferences.acceptableTimeRanges,
        ...(input.slotPreferences.appointmentWindow === undefined
          ? {}
          : { appointmentWindow: input.slotPreferences.appointmentWindow }),
        ...(input.captureFilled === undefined
          ? {}
          : { onSlotOptionsVisible: () => input.captureFilled?.("slot-options-visible") }),
      });
      if (captured === null) {
        throw new VerificationWorkflowError("VERIFICATION_IMAGE_NOT_FOUND");
      }
      input.log?.(`[verification] 第${attempt}次：已截取验证码图片`);
      stage = "SAVE_IMAGE";
      const stored = await input.storage.store(captured);
      input.log?.(`[verification] image_saved=${stored !== null} bytes=${captured.bytes}`);
      let recognition;
      try {
        stage = "MODEL";
        input.log?.(`[verification] attempt=${attempt} stage=${stage}`);
        recognition = await recognizeVerificationText(captured.image, {
          allowEnvironmentModelOverride: false,
          ...(input.modelEvalDir === undefined
            ? {}
            : { modelEvalDir: input.modelEvalDir }),
          ...(input.log === undefined ? {} : { log: input.log }),
        });
      } catch (error) {
        if (error instanceof VerificationWorkflowError) throw error;
        if (error instanceof VerificationTextRecognizerError) {
          input.log?.(`[verification] model_error=${error.code}`);
          throw new VerificationWorkflowError("VERIFICATION_MODEL_NOT_STARTED");
        }
        throw error;
      }
      if (!recognition.accepted) {
        if (attempt === 4) {
          throw new VerificationWorkflowError("VERIFICATION_MODEL_REJECTED");
        }
        discardVerification(captured);
        captured = null;
        stage = "RELOAD";
        let stillOnVerificationPage = true;
        await reloadVerificationChallenge(input.page, {
          actionSequence: input.actions,
          afterReload: async () => {
            stillOnVerificationPage = await input.recovery.restoreAppointmentSelection();
          },
        });
        if (!stillOnVerificationPage) return;
        continue;
      }
      stage = "FILL";
      await fillVerificationAnswer(input.page, recognition, {
        inputTimeoutMs: CONTROL_READINESS_TIMEOUT_MS,
        actionSequence: input.actions,
        ...(input.captureFilled === undefined
          ? {}
          : { onFilled: () => input.captureFilled?.("verification-filled") }),
      });
      input.log?.(`[verification] attempt=${attempt} stage=FILLED`);
      if (input.stopAfterFill) return "FILLED";
      stage = "ADVANCE";
      try {
        await advanceAfterVerification(input.page, {
          actionSequence: input.actions,
          acceptableDates: input.slotPreferences.acceptableDates,
          acceptableTimeRanges: input.slotPreferences.acceptableTimeRanges,
          ...(input.slotPreferences.appointmentWindow === undefined
            ? {}
            : { appointmentWindow: input.slotPreferences.appointmentWindow }),
          ...(input.onSlotSelected === undefined
            ? {}
            : { onSlotSelected: input.onSlotSelected }),
        });
      } catch (error) {
        await input.captureFilled?.("verification-advance-failed");
        throw error;
      }
      await input.captureFilled?.("verification-advanced");
      if (input.smsSession !== undefined) {
        if (await isBarcelonaSmsCodeRequired(input.page)) {
          const smsCode = await input.smsSession.waitForCode();
          await fillBarcelonaSmsCode(input.page, smsCode, {
            actionSequence: input.actions,
          });
        } else {
          input.log?.(JSON.stringify({
            phase: "AUTOFICATIONS_SMS",
            event: "SMS_NOT_REQUIRED",
            capturedAt: new Date().toISOString(),
            path: new URL(input.page.url()).pathname,
          }));
        }
      }
      return;
    }
  } catch (error) {
    input.log?.(`[verification] failed_stage=${stage} reason=${
      error instanceof VerificationWorkflowError ? error.code : "UNEXPECTED_ERROR"
    }`);
    // Keep the original workflow failure even if optional diagnostics fail.
    try {
      await input.captureFilled?.("verification-failed");
    } catch {
      // Diagnostics must never replace the failure being investigated.
    }
    throw error;
  } finally {
    discardVerification(captured);
  }
}

export async function recordTimelineResult(
  monitor: JsonlPageChangeMonitor | null,
  value: AdapterRunResult,
): Promise<AdapterRunResult> {
  try {
    await monitor?.recordOutcome({
      outcome: value.outcome,
      state: value.finalState,
      reason: value.reason ?? "NONE",
      ...(value.shadowBanEvidence === undefined
        ? {}
        : { shadowBanEvidence: value.shadowBanEvidence }),
    });
  } catch {
    // Diagnostics are best effort and must not replace the appointment result.
  }
  return value;
}

export type PersistentProfileRuntimeSettings =
  LiveBrowserPersistentProfileSettings;

export async function recordTimelineFailureBestEffort(
  monitor: JsonlPageChangeMonitor | null,
  error: unknown,
): Promise<void> {
  await monitor?.recordFailure(error).catch(() => undefined);
}

export function startRunTimelineMonitorBestEffort(
  monitor: JsonlPageChangeMonitor | null,
  page: Page,
  route: { readonly routeId: string; readonly routeKind: "DIRECT" | "PROXY" },
): JsonlPageChangeMonitor | null {
  if (monitor === null) return null;
  try {
    monitor.start(page, route);
    return monitor;
  } catch {
    void monitor.close().catch(() => undefined);
    return null;
  }
}

export async function runTimelineEnabled(
  workspaceRoot: string,
  debugModeState?: DebugModeState,
): Promise<boolean> {
  const debug = debugModeState ?? await readDebugModeState(workspaceRoot);
  return debug.enabled;
}

export async function readApplicantAttemptDebugModeState(
  workspaceRoot: string,
): Promise<DebugModeState> {
  try {
    return await readDebugModeState(workspaceRoot);
  } catch {
    return Object.freeze({ configured: false, enabled: false });
  }
}

export async function createRunTimelineMonitor(input: {
  readonly workspaceRoot: string;
  readonly caseId: string;
  readonly runId: string;
  readonly debugModeState?: DebugModeState;
}): Promise<JsonlPageChangeMonitor | null> {
  const persistTimeline = await runTimelineEnabled(
    input.workspaceRoot,
    input.debugModeState,
  );
  return new JsonlPageChangeMonitor({
    outputDirectory: resolve(input.workspaceRoot, "reports", "run-timelines"),
    caseId: input.caseId,
    runId: input.runId,
    persist: persistTimeline,
  });
}

function executionFailure(error: unknown): AdapterRunResult {
  if (isAdsPowerProfileCapacityError(error)) throw error;
  if (error instanceof Error && error.message === "LIVE_BROWSER_OPEN_ABORTED") {
    return stoppedResult();
  }
  if (
    error instanceof Error &&
    [
      "PERSISTENT_PROFILE_IN_USE",
      "PERSISTENT_PROFILE_CAPACITY_LOCKED",
      "PERSISTENT_PROFILE_CAPACITY_REDUCTION_LOCKED",
    ].includes(error.message)
  ) {
    return result(
      RunOutcome.ACTION_REQUIRED,
      PageState.UNKNOWN_PAGE,
      "PERSISTENT_PROFILE_IN_USE",
    );
  }
  if (error instanceof LiveNavigationError) {
    if (isFlaggedOutcome(error.code)) {
      const evidence = error.shadowBanEvidence;
      return result(
        error.code === "FLAG_CODR" ? RunOutcome.FLAG_CODR : RunOutcome.FLAGGED,
        PageState.FLAGGED,
        error.code,
        evidence,
      );
    }
    if (error.code === "NO_SLOTS") {
      return result(RunOutcome.NO_AVAILABILITY, PageState.NO_SLOTS, error.code);
    }
    if (error.code === "BLOCKED") {
      return result(RunOutcome.BLOCKED, PageState.BLOCKED, error.code);
    }
    if (error.code === "RATE_LIMITED") {
      return result(RunOutcome.RETRY_SCHEDULED, PageState.SITE_ERROR, error.code);
    }
    if (error.code === "UNHEALTHY_PAGE") {
      return result(RunOutcome.FLOW_STALLED, PageState.SITE_ERROR, error.code);
    }
    if (error.code === "PROXY_TRANSPORT_ERROR") {
      return result(RunOutcome.FLOW_STALLED, PageState.SITE_ERROR, "PROXY_NO_RESPONSE");
    }
    if (["DEADLINE_EXCEEDED", "DWELL_EXCEEDED", "NETWORK_TIMEOUT"].includes(error.code)) {
      return result(RunOutcome.FLOW_STALLED, PageState.UNKNOWN_PAGE, "TARGET_TIMEOUT");
    }
    return result(RunOutcome.ACTION_REQUIRED, PageState.UNKNOWN_PAGE, error.code);
  }
  if (
    error instanceof Error &&
    /^(?:AUTOFICATIONS|BARCELONA_SMS)_/.test(error.message)
  ) {
    return result(
      RunOutcome.ACTION_REQUIRED,
      PageState.INTERACTION_GATE,
      error.message,
    );
  }
  return result(RunOutcome.FAILED, PageState.UNKNOWN_PAGE, "ATTEMPT_FAILED");
}

export function isNoSlotsResult(value: AdapterRunResult | null): boolean {
  return value !== null &&
    (value.outcome === RunOutcome.NO_AVAILABILITY ||
      value.outcome === RunOutcome.RETRY_SCHEDULED) &&
    value.finalState === PageState.NO_SLOTS &&
    value.reason === "NO_SLOTS";
}

function result(
  outcome: RunOutcome,
  finalState: PageState,
  reason: string,
  shadowBanEvidence?: AdapterRunResult["shadowBanEvidence"],
  haltApplicant = false,
): AdapterRunResult {
  return {
    outcome,
    finalState,
    transitions: 0,
    lastMarker: null,
    reason,
    ...(shadowBanEvidence === undefined ? {} : { shadowBanEvidence }),
    ...(haltApplicant ? { haltApplicant: true } : {}),
  };
}

function isAdsPowerProfileCapacityError(error: unknown): boolean {
  if (error instanceof AdsPowerProfileCapacityError) return true;
  if (!(error instanceof Error)) return false;
  const candidate = error as Error & { readonly code?: unknown; readonly fatal?: unknown };
  return candidate.message === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED" ||
    candidate.code === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED" ||
    candidate.fatal === true && candidate.code === "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED";
}

function residentBrowserResetFailure(
  primary: unknown,
  cleanupError?: unknown,
): FatalBatchAttemptError {
  const failure = new FatalBatchAttemptError("RESIDENT_BROWSER_RESET_FAILED");
  try {
    Object.defineProperty(failure, "cause", {
      value: primary,
      configurable: true,
    });
    if (cleanupError !== undefined) {
      Object.defineProperty(failure, "cleanupCause", {
        value: cleanupError,
        configurable: true,
      });
    }
  } catch {
    // Preserve the fatal reset category when an error object is sealed.
  }
  return failure;
}

function smsPendingCleanupFailure(primary: unknown): FatalBatchAttemptError {
  const failure = new FatalBatchAttemptError("SMS_PENDING_CLEANUP_FAILED");
  try {
    Object.defineProperty(failure, "cause", {
      value: primary,
      configurable: true,
    });
  } catch {
    // Preserve the fatal cleanup category when the original error is sealed.
  }
  return failure;
}

function rejectionCleanupProofFailure(): Error {
  return new Error("ADSPOWER_REJECTION_CLEANUP_UNPROVEN");
}

function cleanupFailureReason(error: unknown): string {
  return error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
    ? error.message
    : "RETAINED_BROWSER_CLEANUP_FAILED";
}

function aggregateAttemptCleanupFailures(errors: readonly unknown[]): Error {
  const normalized = errors.map((error) =>
    error instanceof Error ? error : new Error(String(error)));
  if (normalized.length === 1) return normalized[0]!;
  const fatal = normalized.find((error): error is FatalBatchAttemptError =>
    error instanceof FatalBatchAttemptError);
  if (fatal !== undefined) {
    const secondary = normalized.filter((error) => error !== fatal);
    try {
      Object.defineProperty(fatal, "cleanupCause", {
        value: new AggregateError(secondary, "LIVE_APPLICANT_CLEANUP_FAILED"),
        configurable: true,
      });
    } catch {
      // Preserve the fatal category when its error object is sealed.
    }
    return fatal;
  }
  return new AggregateError(
    normalized,
    "LIVE_APPLICANT_CLEANUP_FAILED",
    { cause: normalized[0] },
  );
}

function stoppedResult(): AdapterRunResult {
  return result(RunOutcome.ACTION_REQUIRED, PageState.UNKNOWN_PAGE, "ABORTED");
}

export function batchResult(value: AdapterRunResult): BatchAttemptResult {
  const map = (): BatchAttemptResult => {
    if (
      value.outcome === RunOutcome.ACTION_REQUIRED &&
      value.reason?.startsWith("RUN_UNTIL_")
    ) return { outcome: "STOPPED_AT_CHECKPOINT" };
    if (
      value.outcome === RunOutcome.ACTION_REQUIRED &&
      value.reason?.endsWith("_CONTROLS_UNRESOLVED")
    ) return { outcome: "PAGE_REJECTED" };
    if (
      value.outcome === RunOutcome.ACTION_REQUIRED &&
      value.reason === "EXISTING_APPOINTMENT_DETECTED"
    ) return { outcome: "EXISTING_APPOINTMENT" };
    switch (value.outcome) {
      case RunOutcome.FLAGGED:
      case RunOutcome.FLAG_CODR:
        return {
          outcome: value.outcome,
          ...(value.shadowBanEvidence === undefined
            ? {}
            : { shadowBanEvidence: value.shadowBanEvidence }),
        };
      case RunOutcome.CONFIRMED:
        return { outcome: "CONFIRMED" };
      case RunOutcome.NO_AVAILABILITY:
        return { outcome: "NO_SLOTS" };
      case RunOutcome.SLOT_LOST:
        // A lost slot can be reported while final-submit reconciliation is
        // still ambiguous. It is never evidence of a healthy reusable page;
        // force the worker to dispose the resident slot.
        return { outcome: "OTHER_FAILURE" };
      case RunOutcome.BLOCKED:
        return { outcome: "PAGE_REJECTED" };
      case RunOutcome.RETRY_SCHEDULED:
        return value.reason === "NO_SLOTS"
          ? { outcome: "NO_SLOTS" }
          : value.reason === ErrorKind.RATE_LIMITED || value.reason === "RATE_LIMITED"
            ? { outcome: "RATE_LIMITED" }
            : value.reason === ErrorKind.PROXY_TRANSPORT_ERROR ||
                value.reason === "PROXY_NO_RESPONSE"
              ? { outcome: "PROXY_NO_RESPONSE" }
              : { outcome: "PAGE_REJECTED" };
      case RunOutcome.FLOW_STALLED:
        return value.reason === "PROXY_NO_RESPONSE" ||
            value.reason === ErrorKind.PROXY_TRANSPORT_ERROR
          ? { outcome: "PROXY_NO_RESPONSE" }
          : value.reason === "TARGET_TIMEOUT" || value.reason === "DEADLINE_EXCEEDED"
            ? { outcome: "TARGET_TIMEOUT" }
            : { outcome: "PAGE_REJECTED" };
      case RunOutcome.ACTION_REQUIRED:
        if (value.reason === "PERSISTENT_PROFILE_IN_USE") {
          return { outcome: "PROFILE_IN_USE" };
        }
        return { outcome: "ACTION_REQUIRED" };
      case RunOutcome.VALIDATION_ERROR:
      case RunOutcome.LIVE_INPUT_INVALID:
      case RunOutcome.LIVE_INPUT_MISSING:
      case RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING:
      case RunOutcome.UNKNOWN_COMMIT_RESULT:
        return { outcome: "ACTION_REQUIRED" };
      case RunOutcome.RECOVERED_EXISTING:
        return { outcome: "EXISTING_APPOINTMENT" };
      case RunOutcome.FAILED:
        return { outcome: "OTHER_FAILURE" };
    }
  };
  const mapped = map();
  const safety = value.haltApplicant === true ? { haltApplicant: true } : {};
  const cleanup = value.cleanupFailure === undefined
    ? {}
    : { cleanupFailure: value.cleanupFailure };
  if (mapped.outcome !== "CONFIRMED" && mapped.outcome !== "EXISTING_APPOINTMENT") {
    return { ...mapped, ...safety, ...cleanup };
  }
  const confirmationDecision = readConfirmationContinuationDecision(value);
  return {
    ...mapped,
    ...safety,
    ...cleanup,
    ...(value.authoritativeConfirmation === undefined
      ? {}
      : { authoritativeConfirmation: value.authoritativeConfirmation }),
    ...(confirmationDecision === null ? {} : confirmationDecision),
  };
}

function readConfirmationContinuationDecision(
  value: unknown,
): ConfirmationContinuationDecision | null {
  if (value === null || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.continueAfterConfirmation !== "boolean") return null;
  if (
    candidate.authoritativePreference === null ||
    typeof candidate.authoritativePreference !== "object"
  ) return null;
  const preference = candidate.authoritativePreference as Record<string, unknown>;
  if (
    typeof preference.date !== "string" ||
    typeof preference.time !== "string" ||
    typeof preference.preferenceTier !== "string" ||
    typeof preference.idealDate !== "boolean" ||
    typeof preference.idealTime !== "boolean"
  ) return null;
  return {
    continueAfterConfirmation: candidate.continueAfterConfirmation,
    authoritativePreference: {
      date: preference.date,
      time: preference.time,
      preferenceTier: preference.preferenceTier as AppointmentPreferenceTier,
      idealDate: preference.idealDate,
      idealTime: preference.idealTime,
    },
    authoritativePreferenceTier: typeof candidate.authoritativePreferenceTier === "string"
      ? candidate.authoritativePreferenceTier as AppointmentPreferenceTier
      : preference.preferenceTier as AppointmentPreferenceTier,
    authoritativeIdealDate: typeof candidate.authoritativeIdealDate === "boolean"
      ? candidate.authoritativeIdealDate
      : preference.idealDate,
    authoritativeIdealTime: typeof candidate.authoritativeIdealTime === "boolean"
      ? candidate.authoritativeIdealTime
      : preference.idealTime,
  };
}

function actionableErrorEvidence(evidence: ErrorEvidence): boolean {
  return evidence.httpStatus === 403 ||
    evidence.httpStatus === 429 ||
    (typeof evidence.httpStatus === "number" && evidence.httpStatus >= 500) ||
    typeof evidence.navigationError === "string" ||
    typeof evidence.browserError === "string" ||
    typeof evidence.proxyErrorCode === "string" ||
    evidence.sessionExpired === true ||
    evidence.validationError === true;
}

export function isExplicitProxyRejectionEvidence(evidence: ErrorEvidence): boolean {
  return isVerifiedExplicitProxyRejectionEvidence(evidence);
}

const explicitProxyRejectionEvidence = isExplicitProxyRejectionEvidence;

function applicantAttemptCaseId(
  applicant: LocalApplicant,
  target: ApplicantTarget,
): string {
  const digest = createHash("sha256")
    .update(applicant.id, "utf8")
    .update("\0")
    .update(target.province, "utf8")
    .update("\0")
    .update(target.acceptableOffices.join("\0"), "utf8")
    .digest("hex");
  return `local-${digest}`;
}

function applicantIdentityKey(applicantId: string): string {
  return createHash("sha256").update(applicantId, "utf8").digest("hex");
}

function validClock(clock: () => Date): Date {
  const value = clock();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("INVALID_ATTEMPT_CLOCK");
  }
  return value;
}

function requiredId(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new TypeError(`INVALID_${field.toUpperCase()}`);
  return normalized;
}
