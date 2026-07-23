import type { AppointmentRequest } from "./entities.js";
import {
  AppointmentLookupStatus,
  AppointmentIntent,
  ErrorKind,
  ExecutionAction,
  LocatorResolution,
  RunOutcome,
  RunStatus,
} from "./enums.js";

export interface ExecutionPlanInput {
  intent: AppointmentRequest;
  locatorResolution?: LocatorResolution | undefined;
  baselineLookupStatus?: AppointmentLookupStatus | undefined;
}

export interface ExecutionPlan {
  status: RunStatus;
  outcome: RunOutcome | null;
  errorKind: ErrorKind | null;
  action: ExecutionAction;
  websiteNavigationCount: 0 | 1;
  finalSubmitCount: 0 | 1;
}

const actionRequiredPlan = (
  outcome: RunOutcome,
  websiteNavigationCount: 0 | 1,
): ExecutionPlan => ({
  status: RunStatus.TERMINATED,
  outcome,
  errorKind: ErrorKind.VALIDATION_ERROR,
  action: ExecutionAction.ACTION_REQUIRED,
  websiteNavigationCount,
  finalSubmitCount: 0,
});

export function planExecution(input: ExecutionPlanInput): ExecutionPlan {
  if (input.intent.operation === AppointmentIntent.RECOVER_EXISTING) {
    if (input.intent.recoveryLocator === null) {
      return actionRequiredPlan(RunOutcome.LIVE_INPUT_INVALID, 0);
    }
    if (input.locatorResolution !== LocatorResolution.MATCHED) {
      return actionRequiredPlan(RunOutcome.ACTION_REQUIRED, 1);
    }
    return {
      status: RunStatus.RUNNING,
      outcome: RunOutcome.CONFIRMED,
      errorKind: null,
      action: ExecutionAction.RECOVER_CONFIRMATION_AND_RECEIPT,
      websiteNavigationCount: 1,
      finalSubmitCount: 0,
    };
  }

  if (input.baselineLookupStatus !== AppointmentLookupStatus.NOT_FOUND) {
    return actionRequiredPlan(RunOutcome.ACTION_REQUIRED, 1);
  }

  return {
    status: RunStatus.RUNNING,
    outcome: null,
    errorKind: null,
    action: ExecutionAction.SUBMIT_NEW_APPOINTMENT,
    websiteNavigationCount: 1,
    finalSubmitCount: 1,
  };
}
