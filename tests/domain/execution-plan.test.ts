import { describe, expect, it } from "vitest";

import {
  AppointmentLookupStatus,
  ErrorKind,
  ExecutionAction,
  LocatorResolution,
  AppointmentIntent,
  RunOutcome,
  RunStatus,
  createAppointmentRequest,
  planExecution,
} from "../../src/domain/index.js";

describe("the five mandatory final-submit count scenarios", () => {
  it("1) RECOVER_EXISTING without a locator is LIVE_INPUT_INVALID with zero navigation and submit", () => {
    const intent = createAppointmentRequest({
      operation: AppointmentIntent.RECOVER_EXISTING,
      recoveryLocator: null,
      provinceCode: "MADRID",
      procedureCode: "TOMA DE HUELLAS",
    });

    expect(planExecution({ intent })).toMatchObject({
      status: RunStatus.TERMINATED,
      outcome: RunOutcome.LIVE_INPUT_INVALID,
      errorKind: ErrorKind.VALIDATION_ERROR,
      action: ExecutionAction.ACTION_REQUIRED,
      websiteNavigationCount: 0,
      finalSubmitCount: 0,
    });
  });

  it.each([
    LocatorResolution.NOT_FOUND,
    LocatorResolution.NON_UNIQUE,
    LocatorResolution.APPLICANT_MISMATCH,
  ])(
    "2) RECOVER_EXISTING locator result %s terminates for validation/action with zero submit",
    (locatorResolution) => {
      const intent = createAppointmentRequest({
        operation: AppointmentIntent.RECOVER_EXISTING,
        recoveryLocator: "appointment-locator",
        provinceCode: "MADRID",
        procedureCode: "TOMA DE HUELLAS",
      });

      expect(planExecution({ intent, locatorResolution })).toMatchObject({
        status: RunStatus.TERMINATED,
        outcome: RunOutcome.ACTION_REQUIRED,
        errorKind: ErrorKind.VALIDATION_ERROR,
        action: ExecutionAction.ACTION_REQUIRED,
        finalSubmitCount: 0,
      });
    },
  );

  it("3) valid RECOVER_EXISTING restores confirmation and receipt with zero submit", () => {
    const intent = createAppointmentRequest({
      operation: AppointmentIntent.RECOVER_EXISTING,
      recoveryLocator: "appointment-locator",
      provinceCode: "MADRID",
      procedureCode: "TOMA DE HUELLAS",
    });

    expect(
      planExecution({ intent, locatorResolution: LocatorResolution.MATCHED }),
    ).toMatchObject({
      status: RunStatus.RUNNING,
      outcome: RunOutcome.CONFIRMED,
      errorKind: null,
      action: ExecutionAction.RECOVER_CONFIRMATION_AND_RECEIPT,
      finalSubmitCount: 0,
    });
  });

  it("4) CREATE_NEW with a matching baseline appointment terminates for action with zero submit", () => {
    const intent = createAppointmentRequest({
      operation: AppointmentIntent.CREATE_NEW,
      provinceCode: "MADRID",
      procedureCode: "TOMA DE HUELLAS",
    });

    expect(
      planExecution({
        intent,
        baselineLookupStatus: AppointmentLookupStatus.CONFIRMED,
      }),
    ).toMatchObject({
      status: RunStatus.TERMINATED,
      outcome: RunOutcome.ACTION_REQUIRED,
      errorKind: ErrorKind.VALIDATION_ERROR,
      action: ExecutionAction.ACTION_REQUIRED,
      finalSubmitCount: 0,
    });
  });

  it("5) only CREATE_NEW with authoritative baseline NOT_FOUND permits exactly one submit", () => {
    const intent = createAppointmentRequest({
        operation: AppointmentIntent.CREATE_NEW,
      provinceCode: "MADRID",
      procedureCode: "TOMA DE HUELLAS",
    });

    expect(
      planExecution({
        intent,
        baselineLookupStatus: AppointmentLookupStatus.NOT_FOUND,
      }),
    ).toMatchObject({
      status: RunStatus.RUNNING,
      outcome: null,
      errorKind: null,
      action: ExecutionAction.SUBMIT_NEW_APPOINTMENT,
      finalSubmitCount: 1,
    });
  });

  it("does not submit when CREATE_NEW baseline evidence is absent or unknown", () => {
    const intent = createAppointmentRequest({
      operation: AppointmentIntent.CREATE_NEW,
      provinceCode: "MADRID",
      procedureCode: "TOMA DE HUELLAS",
    });

    for (const baselineLookupStatus of [undefined, AppointmentLookupStatus.UNKNOWN]) {
      const plan = planExecution({ intent, baselineLookupStatus });
      expect(plan.finalSubmitCount).toBe(0);
      expect(plan.action).toBe(ExecutionAction.ACTION_REQUIRED);
    }
  });
});
