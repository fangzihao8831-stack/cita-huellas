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
  type AuthoritativeBaselineOutcome,
} from "../browser/index.js";
import type { BatchAttemptResult } from "../batch/live-batch-coordinator.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ErrorKind,
  PageState,
  RunOutcome,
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
import { JsonlPageChangeMonitor } from "../observability/page-change-monitor.js";
import {
  readDebugModeState,
  type DebugModeState,
} from "../observability/debug-mode.js";
import { DiscordBookingNotifier } from "../notifications/discord-booking-notifier.js";
import {
  VerifiedPdfExporter,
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
  fillBarcelonaSmsCode,
  isBarcelonaSmsCodeRequired,
  loadBarcelonaAutoFicationsConfig,
  type AutoFicationsConfig,
} from "../sms/index.js";
import {
  DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
  openLiveBrowserRuntime,
  type LiveBrowserPersistentProfileSettings,
} from "./live-browser.js";
import type { LiveBrowserRuntimeOwner } from "../browser/profile/persistent-live-context.js";
import {
  liveHarContextOptions,
} from "../observability/live-har-capture.js";
import {
  keepLiveBrowserOpen,
  LatestLiveBrowserRetention,
  latestLiveBrowserRetention,
} from "./live-browser-retention.js";
import {
  classifyConfirmationContinuation,
  type ConfirmationContinuationDecision,
} from "./continuous-appointment-policy.js";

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
  readonly verificationModelEvalDir?: string;
  readonly verificationLog?: (message: string) => void;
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
  readonly runUntil?: RunUntilCheckpoint;
  readonly clock?: () => Date;
  readonly runIdFactory?: () => string;
  readonly execute?: ApplicantAttemptExecution;
  readonly profileSettings?: PersistentProfileRuntimeSettings;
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
    if (this.#claimed) {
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
    if (this.#claimed) {
      throw new FinalSubmitDispatchError(
        "DUPLICATE_DISPATCH",
        "final submit dispatcher has already been claimed",
      );
    }
    await this.#beforeFinalSubmit?.();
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
    ...(options.verificationModelEvalDir === undefined
      ? {}
      : { verificationModelEvalDir: options.verificationModelEvalDir }),
    ...(options.verificationLog === undefined
      ? {}
      : { verificationLog: options.verificationLog }),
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
  let confirmationDecision: ConfirmationContinuationDecision | undefined;
  let confirmationFailureReason: string | undefined;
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
    await latestLiveBrowserRetention.close();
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
        ...(input.verificationLog === undefined
          ? {}
          : {
              audit: (event: Readonly<Record<string, unknown>>) =>
                input.verificationLog!(JSON.stringify(event)),
            }),
      });
    }
    const harContextOptions = await liveHarContextOptions(
      input.workspaceRoot,
      input.runId,
      input.environment,
      debugModeState,
    );
    const opened = await openLiveBrowserRuntime({
      route: input.route,
      environment: input.environment,
      profileSettings: input.profileSettings,
      binding: { caseId: input.bookingCase.caseId, runId: input.runId },
      identityKey: applicantIdentityKey(input.applicant.id),
      contextOptions: {
        ...DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
        ...harContextOptions,
      },
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    session = opened.session;
    runtime = opened.runtime;
    abortBeforeSubmit = () => {
      if (!dispatcher?.claimed) void session?.close().catch(() => undefined);
    };
    input.signal?.addEventListener("abort", abortBeforeSubmit, { once: true });
    if (input.signal?.aborted) return stoppedResult();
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
      return await recordTimelineResult(pageChangeObserver, stoppedResult());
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
        return await recordTimelineResult(pageChangeObserver, result(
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
        return await recordTimelineResult(pageChangeObserver, result(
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
          exporter: new VerifiedPdfExporter(resolve(input.workspaceRoot, "output", "pdf")),
        }, input.verificationLog, input.onPostConfirmationFailure, input.onPdfPublished),
      });
      if (!confirmationPersisted) {
        const disableFailed = confirmationFailureReason === "APPLICANT_DISABLE_FAILED";
        return await recordTimelineResult(pageChangeObserver, result(
          RunOutcome.ACTION_REQUIRED,
          decision.finalState,
          disableFailed ? "APPLICANT_DISABLE_FAILED" : "CONFIRMATION_STATUS_PERSIST_FAILED",
          undefined,
          disableFailed,
        ));
      }
      return await recordTimelineResult(pageChangeObserver, {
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
        return await recordTimelineResult(pageChangeObserver, result(
          RunOutcome.ACTION_REQUIRED,
          PageState.UNKNOWN_PAGE,
          decision.reason,
        ));
      }
      if (decision.kind === "CREATE_NEW") {
        if (input.onAuthoritativeEmpty === undefined) {
          return await recordTimelineResult(pageChangeObserver, result(
            RunOutcome.ACTION_REQUIRED,
            PageState.UNKNOWN_PAGE,
            "AUTHORITATIVE_EMPTY_NOT_PERSISTED",
          ));
        }
        try {
          await input.onAuthoritativeEmpty();
        } catch {
          return await recordTimelineResult(pageChangeObserver, result(
            RunOutcome.ACTION_REQUIRED,
            PageState.UNKNOWN_PAGE,
            "AUTHORITATIVE_EMPTY_NOT_PERSISTED",
          ));
        }
      } else {
        if (onWebsiteConfirmed === undefined) {
          return await recordTimelineResult(pageChangeObserver, result(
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
            exporter: new VerifiedPdfExporter(resolve(input.workspaceRoot, "output", "pdf")),
          }, input.verificationLog, input.onPostConfirmationFailure, input.onPdfPublished),
        });
        return await recordTimelineResult(pageChangeObserver, persisted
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
      durability: inMemoryDurability(collector, input.clock),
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
              captureFilled: () => pageChangeObserver?.captureFilled?.(
                observedPage,
                "verification-filled",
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
          return await recordTimelineResult(pageChangeObserver, result(
            RunOutcome.ACTION_REQUIRED,
            PageState.UNKNOWN_PAGE,
            "AUTHORITATIVE_EXISTING_APPOINTMENT_UNRESOLVED",
            undefined,
            true,
          ));
        }
        const decision = decideUnknownReconciliation(input.bookingCase, authoritative);
        if (decision.kind !== "RECOVER_EXISTING") {
          return await recordTimelineResult(pageChangeObserver, result(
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
          return await recordTimelineResult(pageChangeObserver, result(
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
            exporter: new VerifiedPdfExporter(resolve(input.workspaceRoot, "output", "pdf")),
          }, input.verificationLog, input.onPostConfirmationFailure, input.onPdfPublished),
        });
        if (!confirmationPersisted) {
          const disableFailed = confirmationFailureReason === "APPLICANT_DISABLE_FAILED";
          return await recordTimelineResult(pageChangeObserver, result(
            RunOutcome.ACTION_REQUIRED,
            decision.finalState,
            disableFailed ? "APPLICANT_DISABLE_FAILED" : "CONFIRMATION_STATUS_PERSIST_FAILED",
            undefined,
            disableFailed,
          ));
        }
        return await recordTimelineResult(pageChangeObserver, {
          ...adapterResult,
          finalState: decision.finalState,
          authoritativeConfirmation: confirmation,
          ...classification,
        });
      }
      retainBrowserForManualIntervention =
        shouldRetainBrowserForManualIntervention(adapterResult);
      return await recordTimelineResult(pageChangeObserver, adapterResult);
    }
    const confirmation = dispatcher.confirmation?.confirmation;
    if (confirmation === undefined) {
      return await recordTimelineResult(pageChangeObserver, result(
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
        exporter: new VerifiedPdfExporter(pdfRoot),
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
      return await recordTimelineResult(pageChangeObserver, result(
        RunOutcome.ACTION_REQUIRED,
        PageState.RECEIPT,
        "CONFIRMATION_STATUS_PERSIST_FAILED",
      ));
    }
    return await recordTimelineResult(pageChangeObserver, {
      ...adapterResult,
      ...confirmationDecision,
    });
  } catch (error) {
    await recordTimelineFailureBestEffort(pageChangeObserver, error);
    return await recordTimelineResult(pageChangeObserver, executionFailure(error));
  } finally {
    if (abortBeforeSubmit !== null) {
      input.signal?.removeEventListener("abort", abortBeforeSubmit);
    }
    collector?.dispose();
    await pageChangeObserver?.close().catch(() => undefined);
    const keepOpen = keepLiveBrowserOpen(input.environment, input.runUntil) ||
      retainBrowserForManualIntervention;
    if (!keepOpen) {
      await smsSession?.releaseIfUnused().catch(() => undefined);
    }
    await finalizeLiveApplicantRuntime({
      runtime,
      session,
      keepOpen,
      retention: latestLiveBrowserRetention,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.verificationLog === undefined ? {} : { log: input.verificationLog }),
    });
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
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
}): Promise<void> {
  const retention = input.retention ?? latestLiveBrowserRetention;
  const owner = input.runtime ?? input.session;
  if (owner === null) return;
  try {
    if (input.keepOpen && input.runtime !== null) await retention.retain(input.runtime);
    else {
      await waitBeforeBrowserClose(input.signal);
      await owner.close();
    }
  } catch {
    await retention.adoptPending(owner);
    input.log?.("[browser-cleanup] PENDING_RETRY");
  }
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
): AdapterDurabilityRuntime {
  return {
    now: () => validClock(clock).getTime(),
    heartbeat: async () => undefined,
    checkpoint: async () => undefined,
    captureErrorEvidence: async () => {
      const evidence = collector.capture();
      return actionableErrorEvidence(evidence) ? evidence : null;
    },
    captureStallErrorEvidence: async () => {
      const evidence = collector.captureStallErrorEvidence();
      return actionableErrorEvidence(evidence) ? evidence : null;
    },
    transitionError: async (evidence) => {
      const classification = new ErrorClassifier().classify(evidence);
      return {
        outcome: classification.kind === ErrorKind.BLOCKED
          ? RunOutcome.BLOCKED
          : classification.kind === ErrorKind.RATE_LIMITED
            ? RunOutcome.RETRY_SCHEDULED
            : RunOutcome.FLOW_STALLED,
        finalState: PageState.SITE_ERROR,
        transitions: 0,
        lastMarker: null,
        reason: classification.kind,
      };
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
  readonly captureFilled?: () => Promise<void> | void;
  readonly smsSession?: Pick<BarcelonaSmsSession, "waitForCode">;
  readonly modelEvalDir?: string;
  readonly log?: (message: string) => void;
}): Promise<"FILLED" | void> {
  let captured: Awaited<ReturnType<typeof verification>> = null;
  try {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      captured = await verification(input.page, {
        timeoutMs: CONTROL_READINESS_TIMEOUT_MS,
        actionSequence: input.actions,
        acceptableDates: input.slotPreferences.acceptableDates,
        acceptableTimeRanges: input.slotPreferences.acceptableTimeRanges,
        ...(input.slotPreferences.appointmentWindow === undefined
          ? {}
          : { appointmentWindow: input.slotPreferences.appointmentWindow }),
      });
      if (captured === null) {
        throw new VerificationWorkflowError("VERIFICATION_IMAGE_NOT_FOUND");
      }
      input.log?.(`[verification] 第${attempt}次：已截取验证码图片`);
      await input.storage.store(captured);
      let recognition;
      try {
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
      await fillVerificationAnswer(input.page, recognition, {
        inputTimeoutMs: CONTROL_READINESS_TIMEOUT_MS,
        actionSequence: input.actions,
        ...(input.captureFilled === undefined
          ? {}
          : { onFilled: input.captureFilled }),
      });
      if (input.stopAfterFill) return "FILLED";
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
  if (!await runTimelineEnabled(input.workspaceRoot, input.debugModeState)) {
    return null;
  }
  return new JsonlPageChangeMonitor({
    outputDirectory: resolve(input.workspaceRoot, "reports", "run-timelines"),
    caseId: input.caseId,
    runId: input.runId,
  });
}

function executionFailure(error: unknown): AdapterRunResult {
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
    if (error.code === "SHADOW_BAN") {
      const evidence = error.shadowBanEvidence;
      return result(
        RunOutcome.SHADOW_BAN,
        PageState.SHADOW_BAN,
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

function stoppedResult(): AdapterRunResult {
  return result(RunOutcome.ACTION_REQUIRED, PageState.UNKNOWN_PAGE, "ABORTED");
}

function batchResult(value: AdapterRunResult): BatchAttemptResult {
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
      value.reason?.startsWith("RUN_UNTIL_")
    ) return { outcome: "STOPPED_AT_CHECKPOINT" };
    if (
      value.outcome === RunOutcome.ACTION_REQUIRED &&
      value.reason === "EXISTING_APPOINTMENT_DETECTED"
    ) return { outcome: "EXISTING_APPOINTMENT" };
    switch (value.outcome) {
      case RunOutcome.SHADOW_BAN:
        return {
          outcome: "SHADOW_BAN",
          ...(value.shadowBanEvidence === undefined
            ? {}
            : { shadowBanEvidence: value.shadowBanEvidence }),
        };
      case RunOutcome.CONFIRMED:
        return { outcome: "CONFIRMED" };
      case RunOutcome.NO_AVAILABILITY:
      case RunOutcome.SLOT_LOST:
        return { outcome: "NO_SLOTS" };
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
  if (mapped.outcome !== "CONFIRMED" && mapped.outcome !== "EXISTING_APPOINTMENT") {
    return { ...mapped, ...safety };
  }
  const confirmationDecision = readConfirmationContinuationDecision(value);
  return {
    ...mapped,
    ...safety,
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
