import { randomUUID } from "node:crypto";
import type { Page } from "playwright";

import type { BookingCase } from "../domain/index.js";
import { AppointmentIntent, PageState, RunOutcome } from "../domain/index.js";
import type { ErrorEvidence } from "../errors/index.js";
import {
  HandlerConditionError,
  createTomaDeHuellasHandlers,
  findEarliestSlot,
  type RandomIndex,
  type VerifiedPageHandler,
} from "../handlers/index.js";
import {
  ReviewSummaryVerifier,
  type CommitConfirmationInput,
  type ReviewSummaryObservation,
} from "../orchestration/index.js";
import { sanitizedPageFingerprint } from "../privacy/index.js";
import {
  CapabilityExtractor,
  HandlerRegistry,
  PageRecognizer,
  hasCapability,
  markCapability,
  type HandlerContext,
  type PageCapabilities,
} from "../recognition/index.js";
import {
  LIVE_BROWSER_CLICK_DELAY_MS,
  type BrowserActionSequence,
  type BrowserActionSleep,
  type FinalSubmitDispatcher,
  type RunBoundBrowserContext,
} from "../runtime/index.js";
import type { PageChangeObserver } from "../observability/index.js";
import type { PersistedCheckpoint } from "../workflow/index.js";
import type {
  InteractionCheckpoint,
  InteractionCheckpointState,
  InteractionProvider,
  InteractionResult,
  PersistedInteractionCheckpoint,
} from "../interaction/index.js";
import { VerificationWorkflowError } from "../interaction/index.js";
import { createDomReviewSummaryProvider } from "./dom-production-providers.js";
import type { RunUntilCheckpoint } from "./run-until-policy.js";

export interface AdapterTerminalTransitionInput {
  readonly finalState: PageState;
  readonly transitions: number;
  readonly lastMarker: string | null;
  readonly reason: string;
}

export interface VerificationReloadRecovery {
  /**
   * Re-observe the page after a CAPTCHA refresh. Returns false when the site
   * moved back to an earlier booking step, so the normal state machine can
   * continue from there instead of filling a CAPTCHA on the wrong page.
   */
  restoreAppointmentSelection(): Promise<boolean>;
}

export interface BeginAdapterInteractionInput {
  readonly checkpointId: string;
  readonly pageState: PageState.INTERACTION_GATE;
  readonly fingerprint: string;
  readonly deadlineAt: string;
}

export interface AdapterDurabilityRuntime {
  heartbeat(): Promise<void>;
  checkpoint(checkpoint: PersistedCheckpoint): Promise<void>;
  captureErrorEvidence(): Promise<ErrorEvidence | null>;
  transitionError(evidence: ErrorEvidence): Promise<AdapterRunResult>;
  loadCheckpoint?(): Promise<PersistedCheckpoint | null>;
  beginInteraction?(
    input: BeginAdapterInteractionInput,
  ): Promise<PersistedInteractionCheckpoint>;
  interactionCheckpointState?(
    checkpoint: InteractionCheckpoint,
  ): Promise<InteractionCheckpointState | null>;
  settleInteraction?(
    checkpoint: InteractionCheckpoint,
    result: Extract<InteractionResult, "CANCELLED" | "TIMEOUT">,
  ): Promise<void>;
  transitionAdapterActionRequired?(
    input: AdapterTerminalTransitionInput,
  ): Promise<AdapterRunResult>;
  transitionFlowStalled?(
    input: AdapterTerminalTransitionInput,
  ): Promise<AdapterRunResult>;
  now(): number;
}

export interface TomaDeHuellasAdapterOptions {
  readonly session: RunBoundBrowserContext;
  readonly bookingCase: BookingCase;
  readonly finalSubmitDispatcher: FinalSubmitDispatcher;
  readonly randomOfficeIndex?: RandomIndex;
  readonly actionSequence?: BrowserActionSequence;
  readonly actionDelayMs?: number;
  readonly actionSleep?: BrowserActionSleep;
  readonly extractor?: CapabilityExtractor;
  readonly recognizer?: PageRecognizer;
  readonly durability?: AdapterDurabilityRuntime;
  readonly interactionProvider?: InteractionProvider;
  readonly interactionCheckpointIdFactory?: () => string;
  readonly verification?: (
    page: Page,
    recovery: VerificationReloadRecovery,
  ) => Promise<void>;
  readonly confirmationProvider?: (
    page: Page,
    bookingCase: BookingCase,
  ) => Promise<CommitConfirmationInput>;
  readonly reviewSummaryProvider?: (
    page: Page,
    bookingCase: BookingCase,
  ) => Promise<ReviewSummaryObservation>;
  readonly pageChangeObserver?: PageChangeObserver;
  /** Runs only after an otherwise unattributed browser timeout. */
  readonly proxyResponsivenessCheck?: () => Promise<boolean>;
  /** Stop a read-only availability probe before slot selection or verification. */
  readonly stopAtAvailableSlot?: boolean;
  /**
   * Run the normal workflow only until this user-selected point. Any selected
   * point also makes REVIEW a mandatory no-submit fallback.
   */
  readonly runUntil?: RunUntilCheckpoint;
}

export interface AdapterRunLimits {
  readonly maxTransitions: number;
  readonly deadlineMs?: number;
  readonly maxStateDwellMs?: number;
  readonly maxNoProgress?: number;
}

export interface AdapterRunResult {
  readonly outcome: RunOutcome;
  readonly finalState: PageState;
  readonly transitions: number;
  readonly lastMarker: string | null;
  readonly reason?: string;
}

class AdapterDeadlineError extends Error {}

function recognizeAdapterState(
  recognizer: PageRecognizer,
  capabilities: PageCapabilities,
): PageState {
  const state = recognizer.recognize(capabilities);
  if (
    state === PageState.AMBIGUOUS_PAGE &&
    hasCapability(capabilities, "provinceSelection") &&
    !hasCapability(capabilities, "identityFields") &&
    !hasCapability(capabilities, "contactFields") &&
    !hasCapability(capabilities, "slotList") &&
    !hasCapability(capabilities, "reviewSummary")
  ) {
    return PageState.PROVINCE;
  }
  return state;
}

async function adaptCapabilities(
  page: Page,
  capabilities: PageCapabilities,
): Promise<PageCapabilities> {
  if (
    !hasCapability(capabilities, "actionMenu") &&
    capabilities.semanticText.includes("solicitar cita")
  ) {
    capabilities = markCapability(
      capabilities,
      "actionMenu",
      "semantic:solicitar-cita",
    );
  }
  if (!hasCapability(capabilities, "actionMenu")) {
    for (
      const name of [
        "Solicitar cita",
        "Consultar Citas Confirmadas",
        "Consultar cita",
        "Anular cita",
      ]
    ) {
      if ((await page.getByRole("button", { name, exact: true }).count()) === 1) {
        capabilities = markCapability(
          capabilities,
          "actionMenu",
          "role:appointment-action",
        );
        break;
      }
    }
  }
  if (!hasCapability(capabilities, "slotList")) {
    const legends = (await page.locator("legend").allTextContents()).map((value) =>
      value.normalize("NFD").replace(/\p{M}+/gu, "").toLocaleLowerCase("es"),
    );
    const namedSlot = await page
      .locator(
        'input[type="radio"][name*="slot" i], input[type="radio"][name*="cita" i]',
      )
      .count();
    if (
      (await page.getByRole("radio").count()) > 0 &&
      (namedSlot > 0 ||
        legends.some((legend) =>
          /\b(?:citas?|horarios?)\s+disponibles?\b/.test(legend)
        ))
    ) {
      capabilities = markCapability(
        capabilities,
        "slotList",
        "role:available-slot",
      );
    }
  }
  return capabilities;
}

async function observePostActionPage(
  page: Page,
  extractor: CapabilityExtractor,
  recognizer: PageRecognizer,
): Promise<{ capabilities: PageCapabilities; state: PageState }> {
  let capabilities = await adaptCapabilities(page, await extractor.extract(page));
  let state = recognizeAdapterState(recognizer, capabilities);
  for (
    let attempt = 0;
    state === PageState.UNKNOWN_PAGE && attempt < 20;
    attempt += 1
  ) {
    await page.waitForTimeout(25);
    capabilities = await adaptCapabilities(page, await extractor.extract(page));
    state = recognizeAdapterState(recognizer, capabilities);
  }
  return { capabilities, state };
}

/**
 * A CAPTCHA advance can remove its controls before the review form has fully
 * rendered. Do not create an interaction checkpoint from that transient DOM.
 * A visible review form wins over any stale CAPTCHA marker left by the page.
 */
async function observePostVerificationPage(
  page: Page,
  extractor: CapabilityExtractor,
  recognizer: PageRecognizer,
): Promise<{ capabilities: PageCapabilities; state: PageState }> {
  const deadlineAt = Date.now() + 2_000;
  let observation = await observePostActionPage(page, extractor, recognizer);
  do {
    if (hasCapability(observation.capabilities, "reviewSummary")) {
      return { ...observation, state: PageState.REVIEW };
    }
    if (isAllowedAfterInteraction(observation.state)) return observation;
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return observation;
    await page.waitForTimeout(Math.min(100, remainingMs));
    observation = await observePostActionPage(page, extractor, recognizer);
  } while (true);
}

function isAllowedAfterInteraction(state: PageState): boolean {
  return ![
    PageState.UNKNOWN,
    PageState.UNKNOWN_PAGE,
    PageState.AMBIGUOUS_PAGE,
    PageState.INTERACTION_GATE,
    PageState.INTERACTION_REQUIRED,
    PageState.BLOCKED,
    PageState.SITE_ERROR,
  ].includes(state);
}

function isBrowserTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

export class TomaDeHuellasAdapter {
  readonly #session: RunBoundBrowserContext;
  readonly #bookingCase: BookingCase;
  readonly #dispatcher: FinalSubmitDispatcher;
  readonly #randomOfficeIndex: RandomIndex | undefined;
  readonly #actionSequence: BrowserActionSequence | undefined;
  readonly #actionDelayMs: number;
  readonly #actionSleep: BrowserActionSleep | undefined;
  readonly #extractor: CapabilityExtractor;
  readonly #recognizer: PageRecognizer;
  readonly #durability: AdapterDurabilityRuntime | null;
  readonly #interactionProvider: InteractionProvider | null;
  readonly #interactionCheckpointIdFactory: () => string;
  readonly #verification: TomaDeHuellasAdapterOptions["verification"];
  readonly #confirmationProvider: TomaDeHuellasAdapterOptions["confirmationProvider"];
  readonly #reviewSummaryProvider: TomaDeHuellasAdapterOptions["reviewSummaryProvider"];
  readonly #pageChangeObserver: PageChangeObserver | null;
  readonly #stopAtAvailableSlot: boolean;
  readonly #runUntil: RunUntilCheckpoint | null;
  readonly #proxyResponsivenessCheck: (() => Promise<boolean>) | undefined;
  #started = false;
  #confirmationPersisted = false;
  #verificationAttempted = false;

  public constructor(options: TomaDeHuellasAdapterOptions) {
    this.#session = options.session;
    this.#bookingCase = structuredClone(options.bookingCase);
    this.#runUntil = options.runUntil ?? null;
    this.#dispatcher = this.#runUntil === null
      ? options.finalSubmitDispatcher
      : noSubmitDispatcher(options.finalSubmitDispatcher);
    this.#randomOfficeIndex = options.randomOfficeIndex;
    this.#actionSequence = options.actionSequence;
    this.#actionDelayMs = options.actionDelayMs ?? 0;
    this.#actionSleep = options.actionSleep;
    this.#extractor = options.extractor ?? new CapabilityExtractor();
    this.#recognizer = options.recognizer ?? new PageRecognizer();
    this.#durability = options.durability ?? null;
    this.#interactionProvider = options.interactionProvider ?? null;
    this.#interactionCheckpointIdFactory =
      options.interactionCheckpointIdFactory ?? randomUUID;
    this.#verification = options.verification;
    this.#confirmationProvider = options.confirmationProvider;
    this.#reviewSummaryProvider =
      options.reviewSummaryProvider ?? createDomReviewSummaryProvider();
    this.#pageChangeObserver = options.pageChangeObserver ?? null;
    this.#stopAtAvailableSlot = options.stopAtAvailableSlot ?? false;
    this.#proxyResponsivenessCheck = options.proxyResponsivenessCheck;

    const binding = this.#session.binding;
    if (
      binding.caseId !== this.#bookingCase.caseId ||
      binding.caseId !== this.#dispatcher.binding.caseId ||
      binding.runId !== this.#dispatcher.binding.runId
    ) {
      throw new Error("adapter, BrowserContext and submit dispatcher bindings differ");
    }
  }

  public async run(limits: AdapterRunLimits): Promise<AdapterRunResult> {
    const deadlineMs = limits.deadlineMs ?? 120_000;
    const maxStateDwellMs = limits.maxStateDwellMs ?? 30_000;
    const maxNoProgress = limits.maxNoProgress ?? 3;
    if (
      !Number.isSafeInteger(limits.maxTransitions) ||
      limits.maxTransitions <= 0 ||
      !Number.isFinite(deadlineMs) ||
      deadlineMs <= 0 ||
      !Number.isFinite(maxStateDwellMs) ||
      maxStateDwellMs <= 0 ||
      !Number.isSafeInteger(maxNoProgress) ||
      maxNoProgress <= 0
    ) {
      throw new TypeError("adapter limits must be positive finite values");
    }
    if (this.#started) throw new Error("adapter instances are single-run");
    this.#started = true;

    const binding = this.#session.binding;
    this.#session.assertBinding(this.#bookingCase.caseId, binding.runId);
    const page = await this.#session.page();
    const handlers = createTomaDeHuellasHandlers({
      page,
      bookingCase: this.#bookingCase,
      runId: binding.runId,
      selectedSlot: {
        remember: (marker) => this.#session.rememberSelectedSlot(marker),
      },
      finalSubmitDispatcher: this.#dispatcher,
      ...(this.#randomOfficeIndex === undefined
        ? {}
        : { randomOfficeIndex: this.#randomOfficeIndex }),
      ...(this.#actionSequence === undefined
        ? {}
        : { actionSequence: this.#actionSequence }),
      actionDelayMs: this.#actionDelayMs,
      ...(this.#actionSleep === undefined ? {} : { actionSleep: this.#actionSleep }),
    });
    const registry = new HandlerRegistry(handlers);
    const verifiedById = new Map<string, VerifiedPageHandler>(
      handlers.map((handler) => [handler.id, handler]),
    );
    const startedAt = this.#now();
    const wallDeadlineAt = Date.now() + deadlineMs;
    let stateEnteredAt = startedAt;
    let previousState: PageState | null = null;
    let previousProgress = "";
    let noProgress = 0;
    let lastMarker: string | null = null;
    let finalSubmitReturned = false;
    let resumeCheckpoint: PersistedCheckpoint | null = null;
    let initialTransition = 0;

    try {
      if (this.#durability?.loadCheckpoint) {
        await this.#bounded(() => this.#heartbeat(), wallDeadlineAt);
        resumeCheckpoint = await this.#bounded(
          () => this.#durability!.loadCheckpoint!(),
          wallDeadlineAt,
        );
        if (resumeCheckpoint) {
          const observed = await this.#bounded(
            async () => adaptCapabilities(page, await this.#extractor.extract(page)),
            wallDeadlineAt,
          );
          const observedState = recognizeAdapterState(this.#recognizer, observed);
          const observedFingerprint = sanitizedPageFingerprint(observed);
          if (
            observedState !== resumeCheckpoint.state ||
            observedFingerprint !== resumeCheckpoint.fingerprint
          ) {
            return this.#actionRequired({
              finalState: observedState,
              transitions: resumeCheckpoint.transition,
              lastMarker: resumeCheckpoint.marker,
              reason: "CHECKPOINT_STATE_MISMATCH",
            });
          }
          initialTransition = resumeCheckpoint.transition;
          lastMarker = resumeCheckpoint.marker;
          previousState = resumeCheckpoint.state;
          stateEnteredAt = this.#now();
        }
      }
      for (
        let transition = initialTransition;
        transition < limits.maxTransitions;
        transition += 1
      ) {
        const now = this.#now();
        if (now - startedAt > deadlineMs) {
          return this.#stalled(PageState.UNKNOWN_PAGE, transition, lastMarker, "DEADLINE_EXCEEDED");
        }
        await this.#bounded(() => this.#heartbeat(), wallDeadlineAt);

        // Error evidence is always consumed before reading semantic capabilities.
        const error = await this.#bounded(
          () => this.#captureErrorEvidence(),
          wallDeadlineAt,
        );
        if (error) {
          return this.#errorTransition(
            error,
            transition,
            lastMarker,
            wallDeadlineAt,
          );
        }

        const beforeCapabilities = await this.#bounded(
          async () => adaptCapabilities(page, await this.#extractor.extract(page)),
          wallDeadlineAt,
        );
        const beforeState = recognizeAdapterState(
          this.#recognizer,
          beforeCapabilities,
        );
        await this.#observePageChange({
          phase: "BEFORE",
          transition,
          state: beforeState,
          page,
          capabilities: beforeCapabilities,
        });
        const beforeError = await this.#terminalError(
          beforeState,
          transition,
          lastMarker,
          wallDeadlineAt,
        );
        if (beforeError !== null) return beforeError;
        const runUntilStop = this.#runUntilStop(
          beforeState,
          transition,
          lastMarker,
        );
        if (runUntilStop !== null) return runUntilStop;
        if (this.#stopAtAvailableSlot && beforeState === PageState.SLOT) {
          return {
            outcome: RunOutcome.ACTION_REQUIRED,
            finalState: PageState.SLOT,
            transitions: transition,
            lastMarker,
            reason: "AVAILABILITY_FOUND_DRY_RUN_STOP",
          };
        }
        if (
          this.#stopAtAvailableSlot &&
          beforeState === PageState.INTERACTION_GATE
        ) {
          return {
            outcome: RunOutcome.ACTION_REQUIRED,
            finalState: PageState.INTERACTION_GATE,
            transitions: transition,
            lastMarker,
            reason: "INTERACTION_GATE_DRY_RUN_STOP",
          };
        }
        if (beforeState !== previousState) stateEnteredAt = now;
        if (now - stateEnteredAt > maxStateDwellMs) {
          return this.#stalled(beforeState, transition, lastMarker, "STATE_DWELL_LIMIT");
        }

        if (beforeState === PageState.INTERACTION_GATE) {
          const interaction = await this.#handleInteractionGate(
            page,
            beforeCapabilities,
            transition,
            lastMarker,
            Math.min(wallDeadlineAt, Date.now() + deadlineMs),
          );
          if (interaction) return interaction;
          previousState = PageState.INTERACTION_GATE;
          stateEnteredAt = this.#now();
          continue;
        }

        const terminal = await this.#terminal(
          page,
          beforeState,
          transition,
          lastMarker,
          wallDeadlineAt,
        );
        if (terminal) return terminal;
        if (
          beforeState === PageState.UNKNOWN_PAGE ||
          beforeState === PageState.AMBIGUOUS_PAGE
        ) {
          return {
            outcome: RunOutcome.VALIDATION_ERROR,
            finalState: beforeState,
            transitions: transition,
            lastMarker,
            reason: "PAGE_NOT_DECISIVE",
          };
        }
        if (
          beforeState === PageState.REVIEW &&
          this.#bookingCase.appointmentIntent === AppointmentIntent.RECOVER_EXISTING
        ) {
          return {
            outcome: RunOutcome.ACTION_REQUIRED,
            finalState: beforeState,
            transitions: transition,
            lastMarker,
            reason: "RECOVERY_REVIEW_SUBMIT_FORBIDDEN",
          };
        }

        const before: HandlerContext = {
          state: beforeState,
          capabilities: beforeCapabilities,
          procedure: this.#bookingCase.procedure,
        };
        const selected = registry.resolve(
          beforeState,
          beforeCapabilities,
          this.#bookingCase.procedure,
        );
        const handler = verifiedById.get(selected.id);
        if (!handler) throw new Error(`resolved handler is not verified: ${selected.id}`);
        if (resumeCheckpoint) {
          const currentFingerprint = sanitizedPageFingerprint(beforeCapabilities);
          if (
            beforeState !== resumeCheckpoint.state ||
            currentFingerprint !== resumeCheckpoint.fingerprint
          ) {
            return this.#actionRequired({
              finalState: beforeState,
              transitions: transition,
              lastMarker,
              reason: "CHECKPOINT_STATE_MISMATCH",
            });
          }
          if (handler.id === resumeCheckpoint.handlerId) {
            return this.#actionRequired({
              finalState: beforeState,
              transitions: transition,
              lastMarker,
              reason: "CHECKPOINT_REPLAY_RISK",
            });
          }
          resumeCheckpoint = null;
        }
        if (!(await this.#bounded(() => handler.verifyPrecondition(before), wallDeadlineAt))) {
          throw new HandlerConditionError("PRECONDITION", handler.id);
        }

        if (beforeState === PageState.REVIEW) {
          if (
            !this.#durability ||
            !this.#dispatcher.prepareReview ||
            !this.#reviewSummaryProvider ||
            !this.#confirmationProvider ||
            !this.#dispatcher.commitConfirmation
          ) {
            return {
              outcome: RunOutcome.ACTION_REQUIRED,
              finalState: beforeState,
              transitions: transition,
              lastMarker,
              reason: "DURABLE_SUBMIT_COORDINATION_REQUIRED",
            };
          }
          const checkpoint: PersistedCheckpoint = {
            state: PageState.REVIEW,
            handlerId: handler.id,
            marker: "review-verified",
            fingerprint: sanitizedPageFingerprint(beforeCapabilities),
            transition,
          };
          await this.#bounded(() => this.#heartbeat(), wallDeadlineAt);
          await this.#bounded(
            () => this.#durability!.checkpoint(checkpoint),
            wallDeadlineAt,
          );
          const observedReview = await this.#bounded(
            () => this.#reviewSummaryProvider!(
              page,
              structuredClone(this.#bookingCase),
            ),
            wallDeadlineAt,
          );
          const verifiedReview = new ReviewSummaryVerifier().verify(
            this.#bookingCase,
            observedReview,
          );
          await this.#bounded(
            () => this.#dispatcher.prepareReview!({
              checkpoint,
              reviewSummaryHash: verifiedReview.hash,
              reviewSummary: verifiedReview.summary,
            }),
            wallDeadlineAt,
          );
        }

        const action = await this.#bounded(() => handler.execute(before), wallDeadlineAt);
        if (beforeState === PageState.REVIEW) finalSubmitReturned = true;
        await this.#bounded(
          () => page.waitForLoadState("domcontentloaded"),
          wallDeadlineAt,
        );
        const after = await this.#bounded(
          () => observePostActionPage(page, this.#extractor, this.#recognizer),
          wallDeadlineAt,
        );
        await this.#observePageChange({
          phase: "AFTER",
          transition: transition + 1,
          state: after.state,
          page,
          capabilities: after.capabilities,
        });
        const postActionRunUntilStop = this.#runUntilStop(
          after.state,
          transition + 1,
          action.marker,
        );
        if (postActionRunUntilStop !== null) return postActionRunUntilStop;
        const capturedAfterAction = await this.#bounded(
          () => this.#captureErrorEvidence(),
          wallDeadlineAt,
        );
        if (capturedAfterAction !== null) {
          return this.#errorTransition(
            capturedAfterAction,
            transition + 1,
            action.marker,
            wallDeadlineAt,
          );
        }
        const afterError = await this.#terminalError(
          after.state,
          transition + 1,
          action.marker,
          wallDeadlineAt,
        );
        if (afterError !== null) return afterError;
        const postconditionVerified = await this.#bounded(
          () => handler.verifyPostcondition({
            before,
            afterState: after.state,
            afterCapabilities: after.capabilities,
            result: action,
          }),
          wallDeadlineAt,
        );
        if (!postconditionVerified) {
          const unchanged =
            after.state === beforeState &&
            sanitizedPageFingerprint(after.capabilities) ===
              sanitizedPageFingerprint(beforeCapabilities);
          if (unchanged && beforeState !== PageState.REVIEW) {
            lastMarker = action.marker;
            noProgress += 1;
            if (noProgress >= maxNoProgress) {
              return this.#stalled(
                after.state,
                transition + 1,
                lastMarker,
                "NO_PROGRESS_LIMIT",
              );
            }
            previousState = after.state;
            previousProgress = `${after.state}|${sanitizedPageFingerprint(after.capabilities)}|${action.marker}`;
            continue;
          }
          throw new HandlerConditionError("POSTCONDITION", handler.id, after.state);
        }
        lastMarker = action.marker;

        const checkpoint: PersistedCheckpoint = {
          state: after.state,
          handlerId: handler.id,
          marker: action.marker,
          fingerprint: sanitizedPageFingerprint(after.capabilities),
          transition: transition + 1,
        };
        await this.#bounded(() => this.#heartbeat(), wallDeadlineAt);
        if (this.#durability) {
          await this.#bounded(
            () => this.#durability!.checkpoint(checkpoint),
            wallDeadlineAt,
          );
        }
        const progress = `${after.state}|${checkpoint.fingerprint}|${action.marker}`;
        noProgress = progress === previousProgress ? noProgress + 1 : 0;
        if (noProgress >= maxNoProgress) {
          return this.#stalled(after.state, transition + 1, lastMarker, "NO_PROGRESS_LIMIT");
        }
        previousProgress = progress;
        if (after.state !== beforeState) stateEnteredAt = this.#now();
        previousState = after.state;
      }

      const capabilities = await this.#bounded(
        async () => adaptCapabilities(page, await this.#extractor.extract(page)),
        wallDeadlineAt,
      );
      return this.#stalled(
        recognizeAdapterState(this.#recognizer, capabilities),
        limits.maxTransitions,
        lastMarker,
        "TRANSITION_LIMIT",
      );
    } catch (error) {
      if (
        finalSubmitReturned &&
        !this.#confirmationPersisted &&
        this.#dispatcher.markOutcomeUnknown
      ) {
        await this.#bounded(
          () => this.#dispatcher.markOutcomeUnknown!(),
          Date.now() + 5_000,
        );
      }
      if (error instanceof AdapterDeadlineError) {
        return this.#stalled(
          PageState.UNKNOWN_PAGE,
          limits.maxTransitions,
          lastMarker,
          "DEADLINE_EXCEEDED",
        );
      }
      if (isBrowserTimeoutError(error)) {
        let captured = await this.#captureErrorEvidence().catch(() => null);
        if (captured === null && this.#proxyResponsivenessCheck !== undefined) {
          const proxyResponded = await this.#proxyResponsivenessCheck()
            .catch(() => false);
          if (!proxyResponded) {
            captured = { proxyErrorCode: "PROXY_HANDSHAKE_FAILED" };
          }
        }
        return this.#errorTransition(
          captured ?? { browserError: "BROWSER_TIMEOUT" },
          limits.maxTransitions,
          lastMarker,
          Date.now() + 5_000,
        );
      }
      throw error;
    }
  }

  async #observePageChange(
    input: Parameters<PageChangeObserver["observe"]>[0],
  ): Promise<void> {
    if (!this.#pageChangeObserver) return;
    await this.#pageChangeObserver.observe(input);
  }

  async #terminal(
    page: Page,
    state: PageState,
    transitions: number,
    lastMarker: string | null,
    wallDeadlineAt: number,
  ): Promise<AdapterRunResult | null> {
    if (state === PageState.NO_SLOTS) {
      return {
        outcome: RunOutcome.RETRY_SCHEDULED,
        finalState: state,
        transitions,
        lastMarker,
        reason: "NO_SLOTS",
      };
    }
    if (
      (state === PageState.CONFIRMED || state === PageState.RECEIPT) &&
      this.#bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW
    ) {
      if (!this.#confirmationPersisted) {
        if (!this.#confirmationProvider || !this.#dispatcher.commitConfirmation) {
          return {
            outcome: RunOutcome.ACTION_REQUIRED,
            finalState: state,
            transitions,
            lastMarker,
            reason: "VERIFIED_CONFIRMATION_REQUIRED",
          };
        }
        const input = await this.#bounded(
          () => this.#confirmationProvider!(page, structuredClone(this.#bookingCase)),
          wallDeadlineAt,
        );
        await this.#bounded(
          () => this.#dispatcher.commitConfirmation!(input),
          wallDeadlineAt,
        );
        this.#confirmationPersisted = true;
      }
      if (state === PageState.RECEIPT) {
        return {
          outcome: RunOutcome.CONFIRMED,
          finalState: state,
          transitions,
          lastMarker,
          reason: "CONFIRMATION_PERSISTED",
        };
      }
    }
    if (
      state === PageState.RECEIPT &&
      this.#bookingCase.appointmentIntent === AppointmentIntent.RECOVER_EXISTING
    ) {
      return {
        outcome: RunOutcome.CONFIRMED,
        finalState: state,
        transitions,
        lastMarker,
        reason: "RECOVERY_RECEIPT",
      };
    }
    return null;
  }

  #runUntilStop(
    state: PageState,
    transitions: number,
    lastMarker: string | null,
  ): AdapterRunResult | null {
    const requested = this.#runUntil;
    if (requested === null) return null;
    if (
      state === PageState.UNKNOWN_PAGE ||
      state === PageState.AMBIGUOUS_PAGE
    ) {
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        finalState: state,
        transitions,
        lastMarker,
        reason: "RUN_UNTIL_PAGE_CHANGED_STOP",
      };
    }
    const requestedState = requested === "VERIFICATION"
      ? PageState.INTERACTION_GATE
      : PageState[requested];
    if (state === requestedState) {
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        finalState: state,
        transitions,
        lastMarker,
        reason: "RUN_UNTIL_CHECKPOINT_REACHED",
      };
    }
    if (state === PageState.REVIEW) {
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        finalState: state,
        transitions,
        lastMarker,
        reason: "RUN_UNTIL_REVIEW_FALLBACK",
      };
    }
    return null;
  }

  #terminalError(
    state: PageState,
    transitions: number,
    lastMarker: string | null,
    wallDeadlineAt: number,
  ): Promise<AdapterRunResult | null> {
    if (state === PageState.BLOCKED) {
      return this.#errorTransition(
        { httpStatus: 403 },
        transitions,
        lastMarker,
        wallDeadlineAt,
      );
    }
    if (state === PageState.SITE_ERROR) {
      return this.#errorTransition(
        { httpStatus: 503 },
        transitions,
        lastMarker,
        wallDeadlineAt,
      );
    }
    return Promise.resolve(null);
  }

  #errorTransition(
    evidence: ErrorEvidence,
    transitions: number,
    lastMarker: string | null,
    wallDeadlineAt: number,
  ): Promise<AdapterRunResult> {
    return this.#durability
      ? this.#bounded(
          () => this.#durability!.transitionError(evidence),
          wallDeadlineAt,
        )
      : Promise.resolve({
          outcome: RunOutcome.VALIDATION_ERROR,
          finalState: PageState.SITE_ERROR,
          transitions,
          lastMarker,
          reason: "UNPERSISTED_ERROR_TRANSITION",
        });
  }

  async #stalled(
    state: PageState,
    transitions: number,
    lastMarker: string | null,
    reason: string,
  ): Promise<AdapterRunResult> {
    const input: AdapterTerminalTransitionInput = {
      finalState: state,
      transitions,
      lastMarker,
      reason,
    };
    if (this.#durability?.transitionFlowStalled) {
      return this.#durability.transitionFlowStalled(input);
    }
    return {
      outcome: RunOutcome.FLOW_STALLED,
      ...input,
    };
  }

  async #handleInteractionGate(
    page: Page,
    capabilities: PageCapabilities,
    transitions: number,
    lastMarker: string | null,
    wallDeadlineAt: number,
  ): Promise<AdapterRunResult | null> {
    const failure = (reason: string) =>
      this.#actionRequired({
        finalState: PageState.INTERACTION_GATE,
        transitions,
        lastMarker,
        reason,
      });
    await this.#selectEarliestSlotBeforeVerification(
      page,
      capabilities,
      wallDeadlineAt,
    );
    if (!this.#verificationAttempted && this.#verification) {
      this.#verificationAttempted = true;
      try {
        await this.#verification(page, {
          restoreAppointmentSelection: () =>
            this.#restoreAppointmentSelectionAfterVerificationReload(
              page,
              wallDeadlineAt,
            ),
        });
      } catch (error) {
        if (error instanceof VerificationWorkflowError) {
          return failure(error.code);
        }
        throw error;
      }
    }
    const afterVerification = await this.#bounded(
      () => observePostVerificationPage(
        page,
        this.#extractor,
        this.#recognizer,
      ),
      wallDeadlineAt,
    );
    const runUntilStop = this.#runUntilStop(
      afterVerification.state,
      transitions + 1,
      lastMarker,
    );
    if (runUntilStop !== null) return runUntilStop;
    if (isAllowedAfterInteraction(afterVerification.state)) {
      this.#verificationAttempted = false;
      return null;
    }
    if (
      this.#interactionProvider?.kind !== "PRODUCTION" ||
      !this.#durability?.beginInteraction ||
      !this.#durability.interactionCheckpointState ||
      !this.#durability.settleInteraction
    ) {
      return failure("LIVE_INTERACTION_PROVIDER_MISSING");
    }
    const checkpointId = this.#interactionCheckpointIdFactory().trim();
    if (checkpointId.length === 0) {
      return failure("INTERACTION_CHECKPOINT_INVALID");
    }
    const fingerprint = sanitizedPageFingerprint(capabilities);
    const runtimeNow = this.#now();
    const remainingWallMs = Math.max(1, wallDeadlineAt - Date.now());
    const deadlineAt = new Date(runtimeNow + remainingWallMs).toISOString();
    const checkpoint = await this.#bounded(
      () => this.#durability!.beginInteraction!({
        checkpointId,
        pageState: PageState.INTERACTION_GATE,
        fingerprint,
        deadlineAt,
      }),
      wallDeadlineAt,
    );
    if (
      checkpoint.runId !== this.#session.binding.runId ||
      checkpoint.pageState !== PageState.INTERACTION_GATE ||
      checkpoint.state !== "WAITING" ||
      checkpoint.fingerprint !== fingerprint ||
      checkpoint.checkpointId.trim().length === 0 ||
      checkpoint.workerId.trim().length === 0 ||
      !Number.isSafeInteger(checkpoint.leaseVersion) ||
      checkpoint.leaseVersion <= 0
    ) {
      return failure("INTERACTION_CHECKPOINT_INVALID");
    }

    let result: InteractionResult;
    try {
      result = await this.#bounded(
        () => this.#interactionProvider!.wait(checkpoint, { live: true }),
        wallDeadlineAt,
      );
    } catch {
      await this.#bounded(
        () => this.#durability!.settleInteraction!(checkpoint, "CANCELLED"),
        Date.now() + 5_000,
      );
      return failure("INTERACTION_PROVIDER_FAILED");
    }
    if (result === "CANCELLED" || result === "TIMEOUT") {
      await this.#bounded(
        () => this.#durability!.settleInteraction!(checkpoint, result),
        Date.now() + 5_000,
      );
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        finalState: PageState.INTERACTION_GATE,
        transitions,
        lastMarker,
        reason: result === "TIMEOUT" ? "INTERACTION_TIMEOUT" : "INTERACTION_CANCELLED",
      };
    }
    const persistedState = await this.#bounded(
      () => this.#durability!.interactionCheckpointState!(checkpoint),
      wallDeadlineAt,
    );
    if (persistedState !== "COMPLETED") {
      if (persistedState === "WAITING") {
        await this.#bounded(
          () => this.#durability!.settleInteraction!(checkpoint, "CANCELLED"),
          Date.now() + 5_000,
        );
      }
      return failure("INTERACTION_COMPLETION_UNVERIFIED");
    }
    await this.#bounded(() => this.#heartbeat(), wallDeadlineAt);
    const after = await this.#bounded(
      () => observePostActionPage(page, this.#extractor, this.#recognizer),
      wallDeadlineAt,
    );
    if (!isAllowedAfterInteraction(after.state)) {
      return failure("INTERACTION_GATE_NOT_CLEARED");
    }
    return null;
  }

  async #selectEarliestSlotBeforeVerification(
    page: Page,
    capabilities: PageCapabilities,
    wallDeadlineAt: number,
  ): Promise<void> {
    if (!hasCapability(capabilities, "slotList")) return;
    const radios = page.getByRole("radio");
    let hasSelectableRadio = false;
    for (let index = 0; index < await radios.count(); index += 1) {
      const radio = radios.nth(index);
      if (
        await radio.isVisible().catch(() => false) &&
        await radio.isEnabled().catch(() => false)
      ) {
        hasSelectableRadio = true;
        break;
      }
    }
    if (!hasSelectableRadio) return;
    const slot = await this.#bounded(
      () => findEarliestSlot(radios, this.#bookingCase),
      wallDeadlineAt,
    );
    const select = async (): Promise<void> => {
      if (!(await slot.isChecked())) {
        await slot.click({ delay: LIVE_BROWSER_CLICK_DELAY_MS });
      }
      if (!(await slot.isChecked())) {
        throw new Error("radio input did not commit the intended choice");
      }
    };
    if (this.#actionSequence) {
      await this.#bounded(
        () => this.#actionSequence!.performAt(page, slot, select, "check"),
        wallDeadlineAt,
      );
    } else {
      if (this.#actionDelayMs > 0) {
        await this.#bounded(
          () => this.#actionSleep
            ? this.#actionSleep(page, this.#actionDelayMs)
            : page.waitForTimeout(this.#actionDelayMs),
          wallDeadlineAt,
        );
      }
      await this.#bounded(select, wallDeadlineAt);
    }
    this.#session.rememberSelectedSlot("selected-in-this-run");
  }

  async #restoreAppointmentSelectionAfterVerificationReload(
    page: Page,
    wallDeadlineAt: number,
  ): Promise<boolean> {
    const observed = await this.#bounded(
      () => observePostActionPage(page, this.#extractor, this.#recognizer),
      wallDeadlineAt,
    );
    if (observed.state !== PageState.INTERACTION_GATE) return false;
    await this.#selectEarliestSlotBeforeVerification(
      page,
      observed.capabilities,
      wallDeadlineAt,
    );
    return true;
  }

  #actionRequired(
    input: AdapterTerminalTransitionInput,
  ): Promise<AdapterRunResult> {
    if (this.#durability?.transitionAdapterActionRequired) {
      return this.#durability.transitionAdapterActionRequired(input);
    }
    return Promise.resolve({ outcome: RunOutcome.ACTION_REQUIRED, ...input });
  }

  #now(): number {
    return this.#durability?.now() ?? Date.now();
  }

  #heartbeat(): Promise<void> {
    return this.#durability?.heartbeat() ?? Promise.resolve();
  }

  #captureErrorEvidence(): Promise<ErrorEvidence | null> {
    return this.#durability?.captureErrorEvidence() ?? Promise.resolve(null);
  }

  async #bounded<T>(
    operation: () => Promise<T>,
    wallDeadlineAt: number,
  ): Promise<T> {
    const remaining = wallDeadlineAt - Date.now();
    if (remaining <= 0) throw new AdapterDeadlineError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new AdapterDeadlineError()), remaining);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

function noSubmitDispatcher(
  dispatcher: FinalSubmitDispatcher,
): FinalSubmitDispatcher {
  return {
    binding: { ...dispatcher.binding },
    dispatch: async () => {
      throw new Error("RUN_UNTIL_FINAL_SUBMIT_FORBIDDEN");
    },
  };
}
