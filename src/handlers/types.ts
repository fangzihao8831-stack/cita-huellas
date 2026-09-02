import type { Page } from "playwright";

import type { BookingCase, PageState } from "../domain/index.js";
import type {
  HandlerContext,
  HandlerResult,
  PageCapabilities,
  PageHandler,
} from "../recognition/index.js";
import type {
  BrowserActionSequence,
  BrowserActionSleep,
} from "../runtime/browser-action-sequence.js";
import type { FinalSubmitDispatcher } from "../runtime/single-submit-dispatcher.js";
import type { ActionScreenshotLabel } from "../observability/page-change-monitor.js";
import type { AppointmentSelectionMetadata } from "../runtime/run-browser-context.js";
import type { RandomIndex } from "./semantic-locator.js";

interface SelectedSlotSink {
  remember(marker: string): void;
  rememberSelection?: (
    selection: AppointmentSelectionMetadata,
  ) => Promise<void> | void;
}

export interface TomaDeHuellasHandlerDependencies {
  readonly page: Page;
  readonly bookingCase: BookingCase;
  readonly runId: string;
  readonly selectedSlot: SelectedSlotSink;
  readonly finalSubmitDispatcher: FinalSubmitDispatcher;
  readonly contactPhoneProvider?: () => Promise<string>;
  readonly randomOfficeIndex?: RandomIndex;
  readonly actionSequence?: BrowserActionSequence;
  readonly actionDelayMs?: number;
  readonly actionSleep?: BrowserActionSleep;
  /** Best-effort diagnostic snapshot after a form is complete, before navigation. */
  readonly captureFilled?: (
    label: ActionScreenshotLabel,
  ) => Promise<void> | void;
  /** Bounded readiness window supplied by the adapter's per-state policy. */
  readonly controlReadinessTimeoutMs?: number;
}

export interface HandlerPostconditionContext {
  readonly before: HandlerContext;
  readonly afterState: PageState;
  readonly afterCapabilities: PageCapabilities;
  readonly result: HandlerResult;
}

export interface VerifiedPageHandler extends PageHandler {
  verifyPrecondition(context: HandlerContext): Promise<boolean>;
  verifyPostcondition(context: HandlerPostconditionContext): Promise<boolean>;
}

export class HandlerConditionError extends Error {
  public constructor(
    readonly phase: "PRECONDITION" | "POSTCONDITION",
    readonly handlerId: string,
    readonly observedState?: PageState,
  ) {
    super(
      `${phase.toLowerCase()} failed for handler ${handlerId}` +
        (observedState === undefined ? "" : `; observed state ${observedState}`),
    );
    this.name = "HandlerConditionError";
  }
}
