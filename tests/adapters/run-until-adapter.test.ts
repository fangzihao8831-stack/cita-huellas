import { describe, expect, it, vi } from "vitest";

import { TomaDeHuellasAdapter } from "../../src/adapters/toma-de-huellas-adapter.js";
import type { RunUntilCheckpoint } from "../../src/adapters/run-until-policy.js";
import {
  AppointmentIntent,
  PageState,
  RunOutcome,
  type BookingCase,
} from "../../src/domain/index.js";
import {
  emptyCapabilities,
  markCapability,
  type CapabilityName,
  type PageCapabilities,
} from "../../src/recognition/index.js";
import type {
  FinalSubmitCommand,
  FinalSubmitDispatcher,
} from "../../src/runtime/index.js";

function capabilities(): PageCapabilities {
  return markCapability(
    markCapability(emptyCapabilities(), "actionMenu", "test:action-menu"),
    "slotList",
    "test:slot-list",
  );
}

function fixture(
  requested: RunUntilCheckpoint | undefined,
  observedState: PageState,
  bodyText = "",
  hiddenBodyText = bodyText,
  classify?: () => Promise<PageState>,
) {
  const caseId = "case-run-until";
  const runId = "run-run-until";
  const dispatch = vi.fn();
  const dispatchFinal = async <T>(
    command: FinalSubmitCommand<T>,
  ): Promise<T> => {
      dispatch(command);
      throw new Error("final submit was not expected");
  };
  const dispatcher: FinalSubmitDispatcher = {
    binding: { caseId, runId },
    dispatch: dispatchFinal,
  };
  const page = {
    url: vi.fn(() => "https://sede.administracionespublicas.gob.es/icpplus/acCitar"),
    locator: vi.fn(() => ({
      innerText: vi.fn(async () => bodyText),
      textContent: vi.fn(async () => hiddenBodyText),
    })),
    evaluate: vi.fn(async () => bodyText),
  };
  const adapter = new TomaDeHuellasAdapter({
    session: {
      binding: { caseId, runId },
      assertBinding: vi.fn(),
      page: vi.fn(async () => page),
      rememberSelectedSlot: vi.fn(),
    } as never,
    bookingCase: {
      caseId,
      procedure: "POLICÍA – TOMA DE HUELLAS",
      appointmentIntent: AppointmentIntent.CREATE_NEW,
    } as BookingCase,
    finalSubmitDispatcher: dispatcher,
    ...(requested === undefined ? {} : { runUntil: requested }),
    extractor: {
      extract: vi.fn(async () => capabilities()),
    } as never,
    recognizer: {
      recognize: vi.fn(() => observedState),
    } as never,
    ...(classify === undefined
      ? {}
      : {
          pageChangeObserver: {
            classify: vi.fn(classify),
            observe: vi.fn(async () => undefined),
          } as never,
        }),
  });
  return { adapter, dispatch };
}

function transitionFixture(input: {
  readonly runUntil: RunUntilCheckpoint;
  readonly before: PageState;
  readonly after: PageState;
  readonly capability: CapabilityName;
  readonly verification?: () => Promise<void>;
}) {
  const caseId = "case-transition";
  const runId = "run-transition";
  const dispatch = vi.fn();
  const page = fakePage();
  let observations = 0;
  const adapter = new TomaDeHuellasAdapter({
    session: {
      binding: { caseId, runId },
      assertBinding: vi.fn(),
      page: vi.fn(async () => page),
      rememberSelectedSlot: vi.fn(),
    } as never,
    bookingCase: {
      caseId,
      procedure: "POLICÍA – TOMA DE HUELLAS",
      appointmentIntent: AppointmentIntent.CREATE_NEW,
    } as BookingCase,
    finalSubmitDispatcher: {
      binding: { caseId, runId },
      dispatch: async <T>(command: FinalSubmitCommand<T>): Promise<T> => {
        dispatch(command);
        throw new Error("final submit was not expected");
      },
    },
    runUntil: input.runUntil,
    extractor: {
      extract: vi.fn(async () => {
        observations += 1;
        return observations === 1
          ? markCapability(
              emptyCapabilities(),
              input.capability,
              "test:known-state",
            )
          : emptyCapabilities();
      }),
    } as never,
    recognizer: {
      recognize: vi.fn(() =>
        observations === 1 ? input.before : input.after),
    } as never,
    ...(input.verification === undefined
      ? {}
      : { verification: input.verification }),
  });
  return { adapter, dispatch };
}

function fakePage() {
  const locator = {
    count: vi.fn(async () => 1),
    nth: vi.fn(() => locator),
    isVisible: vi.fn(async () => true),
    isEnabled: vi.fn(async () => true),
    waitFor: vi.fn(async () => undefined),
    boundingBox: vi.fn(async () => ({
      x: 100,
      y: 100,
      width: 100,
      height: 30,
    })),
    click: vi.fn(async () => undefined),
    allTextContents: vi.fn(async () => []),
    getAttribute: vi.fn(async () => null),
    innerText: vi.fn(async () => ""),
    textContent: vi.fn(async () => ""),
  };
  const emptyLocator = {
    ...locator,
    count: vi.fn(async () => 0),
  };
  return {
    getByRole: vi.fn((role: string) =>
      role === "radio" ? emptyLocator : locator),
    getByLabel: vi.fn(() => locator),
    locator: vi.fn((selector: string) =>
      selector === "legend" ? emptyLocator : emptyLocator),
    waitForLoadState: vi.fn(async () => undefined),
    waitForTimeout: vi.fn(async () => undefined),
    viewportSize: vi.fn(() => ({ width: 1280, height: 720 })),
    evaluate: vi.fn(async () => 1),
    mouse: {
      move: vi.fn(async () => undefined),
      wheel: vi.fn(async () => undefined),
    },
  };
}

describe("adapter run-until stop points", () => {
  it("classifies a no-slots response with a Cod. Oper. marker as an NIE shadow ban", async () => {
    const { adapter } = fixture(
      undefined,
      PageState.NO_SLOTS,
      "En este momento no hay citas disponibles. En breve, la Oficina pondrá a su disposición nuevas citas. Cod. Oper.: CD3BE8ED3E06585203A73CEC68A50819mol1 27/08/2026 11:32:49",
    );

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.NIE_SHADOW_BANNED,
      finalState: PageState.NIE_SHADOW_BANNED,
      reason: "NIE_SHADOW_BANNED",
      shadowBanEvidence: {
        operationCode: "CD3BE8ED3E06585203A73CEC68A50819mol1",
        occurredAt: "27/08/2026 11:32:49",
      },
    });
  });

  it("does not classify a Cod. Oper. marker that exists only in hidden page text as an NIE shadow ban", async () => {
    const hiddenMarker = "En este momento no hay citas disponibles. En breve, la Oficina pondrá a su disposición nuevas citas. Cod. Oper.: CD3BE8ED3E06585203A73CEC68A50819mol1 27/08/2026 11:32:49";
    const { adapter } = fixture(
      undefined,
      PageState.NO_SLOTS,
      "En este momento no hay citas disponibles.",
      hiddenMarker,
    );

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.RETRY_SCHEDULED,
      finalState: PageState.NO_SLOTS,
      reason: "NO_SLOTS",
    });
  });

  it("stops when the live site reports that the applicant already has the maximum active appointments", async () => {
    const { adapter, dispatch } = fixture(
      undefined,
      PageState.OPTIONS,
      "Lo sentimos, pero has superado el máximo de citas en vigor para este trámite en la provincia seleccionada. Tendrás que anular previamente alguna cita para poder solicitar una nueva.",
    );

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: PageState.OPTIONS,
      reason: "EXISTING_APPOINTMENT_DETECTED",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("ignores an existing-appointment message that is only present in hidden page text", async () => {
    const hiddenNotice = "Has superado el máximo de citas en vigor para este trámite. Tendrás que anular previamente alguna cita.";
    const { adapter } = fixture(
      undefined,
      PageState.UNKNOWN_PAGE,
      "Página pública normal",
      hiddenNotice,
    );

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.VALIDATION_ERROR,
      reason: "PAGE_NOT_DECISIVE",
    });
  });

  it.each([
    ["OPTIONS", PageState.OPTIONS],
    ["SLOT", PageState.SLOT],
    ["VERIFICATION", PageState.INTERACTION_GATE],
    ["REVIEW", PageState.REVIEW],
  ] as const)("stops at %s without dispatching final submit", async (
    runUntil,
    state,
  ) => {
    const { adapter, dispatch } = fixture(runUntil, state);

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: state,
      reason: "RUN_UNTIL_CHECKPOINT_REACHED",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("uses REVIEW as the mandatory fallback when the requested point was skipped", async () => {
    const { adapter, dispatch } = fixture("OPTIONS", PageState.REVIEW);

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: PageState.REVIEW,
      reason: "RUN_UNTIL_REVIEW_FALLBACK",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([PageState.UNKNOWN_PAGE, PageState.AMBIGUOUS_PAGE])(
    "fails closed at changed page state %s without final submit",
    async (state) => {
      const { adapter, dispatch } = fixture("SLOT", state);

      const result = await adapter.run({ maxTransitions: 5 });

      expect(result).toMatchObject({
        outcome: RunOutcome.ACTION_REQUIRED,
        finalState: state,
        reason: "RUN_UNTIL_PAGE_CHANGED_STOP",
      });
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("does not let a diagnostic observer override the recognized business state", async () => {
    const { adapter, dispatch } = fixture(
      "REVIEW",
      PageState.REVIEW,
      "",
      "",
      async () => PageState.SITE_ERROR,
    );

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: PageState.REVIEW,
      reason: "RUN_UNTIL_CHECKPOINT_REACHED",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("fails closed when a known handler action lands on a changed page", async () => {
    const { adapter, dispatch } = transitionFixture({
      runUntil: "REVIEW",
      before: PageState.INFORMATION,
      after: PageState.UNKNOWN_PAGE,
      capability: "informationPage",
    });

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: PageState.UNKNOWN_PAGE,
      reason: "RUN_UNTIL_PAGE_CHANGED_STOP",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("fails closed when verification lands on a changed page", async () => {
    const verification = vi.fn(async () => undefined);
    const { adapter, dispatch } = transitionFixture({
      runUntil: "REVIEW",
      before: PageState.INTERACTION_GATE,
      after: PageState.AMBIGUOUS_PAGE,
      capability: "interactionGate",
      verification,
    });

    const result = await adapter.run({ maxTransitions: 5 });

    expect(verification).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: PageState.AMBIGUOUS_PAGE,
      reason: "RUN_UNTIL_PAGE_CHANGED_STOP",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps normal mode behavior unchanged when no stop point is selected", async () => {
    const { adapter } = fixture(undefined, PageState.UNKNOWN_PAGE);

    const result = await adapter.run({ maxTransitions: 5 });

    expect(result).toMatchObject({
      outcome: RunOutcome.VALIDATION_ERROR,
      finalState: PageState.UNKNOWN_PAGE,
      reason: "PAGE_NOT_DECISIVE",
    });
  });
});
