import type { AppointmentConfirmation } from "./entities.js";
import { normalizeConfirmation } from "./entities.js";
import { AppointmentLookupStatus, BaselineAction } from "./enums.js";
import { requireIsoTimestamp } from "./validation.js";

export class BaselineIndeterminateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BaselineIndeterminateError";
  }
}

export interface BaselineObservation {
  lookupStatus: AppointmentLookupStatus;
  checkedAt: string;
  confirmation: AppointmentConfirmation | null;
}

export type BaselineDecision =
  | {
      action: BaselineAction.CREATE_NEW;
      checkedAt: string;
      confirmation: null;
    }
  | {
      action: BaselineAction.RECOVER_EXISTING;
      checkedAt: string;
      confirmation: AppointmentConfirmation;
    };

export function decideBaseline(observation: BaselineObservation): BaselineDecision {
  const checkedAt = requireIsoTimestamp(observation.checkedAt, "checkedAt");
  if (observation.lookupStatus === AppointmentLookupStatus.NOT_FOUND) {
    if (observation.confirmation !== null) {
      throw new BaselineIndeterminateError(
        "NOT_FOUND baseline contradicts the supplied confirmation",
      );
    }
    return { action: BaselineAction.CREATE_NEW, checkedAt, confirmation: null };
  }

  if (observation.lookupStatus === AppointmentLookupStatus.CONFIRMED) {
    if (observation.confirmation === null) {
      throw new BaselineIndeterminateError(
        "CONFIRMED baseline requires a verified confirmation",
      );
    }
    return {
      action: BaselineAction.RECOVER_EXISTING,
      checkedAt,
      confirmation: normalizeConfirmation(observation.confirmation),
    };
  }

  throw new BaselineIndeterminateError(
    "baseline is unknown; CREATE_NEW is not permitted without authoritative NOT_FOUND evidence",
  );
}
