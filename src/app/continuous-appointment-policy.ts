import {
  appointmentDateIsIdeal,
  appointmentPreferenceTier,
  appointmentTimeIsIdeal,
  type AppointmentPreferenceTier,
  type AppointmentWindow,
} from "../domain/index.js";
import {
  latestAppointment,
  type AppointmentStatusRecord,
} from "../booking/appointment-status-store.js";
import type { DurableConfirmation } from "../orchestration/types.js";

export interface AuthoritativePreferenceClassification {
  readonly date: string;
  readonly time: string;
  readonly preferenceTier: AppointmentPreferenceTier;
  readonly idealDate: boolean;
  readonly idealTime: boolean;
}

export interface ConfirmationContinuationDecision {
  readonly continueAfterConfirmation: boolean;
  readonly authoritativePreference: AuthoritativePreferenceClassification;
  /** Flat aliases make the authoritative facts available to batch reporters. */
  readonly authoritativePreferenceTier: AppointmentPreferenceTier;
  readonly authoritativeIdealDate: boolean;
  readonly authoritativeIdealTime: boolean;
}

export type ConfirmationClassification =
  | ConfirmationContinuationDecision
  | {
      readonly kind: "ACTION_REQUIRED";
      readonly reason:
        | "CONFIRMATION_DATE_MISSING"
        | "CONFIRMATION_DATE_INVALID"
        | "CONFIRMATION_TIME_MISSING"
        | "CONFIRMATION_TIME_INVALID";
    };

export interface ConfirmationContinuationOptions {
  /** Disabled source applicants may recover a receipt, but never continue. */
  readonly enabled?: boolean;
  readonly condition_continuos?: boolean;
  readonly appointmentWindow?: AppointmentWindow;
}

/** Classifies a confirmed appointment using only authoritative date/time facts. */
export function classifyConfirmationContinuation(
  confirmation: Pick<DurableConfirmation, "date" | "time"> | null | undefined,
  options: ConfirmationContinuationOptions = {},
): ConfirmationClassification {
  const date = confirmation?.date;
  if (typeof date !== "string" || date.trim() === "") {
    return { kind: "ACTION_REQUIRED", reason: "CONFIRMATION_DATE_MISSING" };
  }
  const normalizedDate = date.trim();
  if (!isStrictIsoDate(normalizedDate)) {
    return { kind: "ACTION_REQUIRED", reason: "CONFIRMATION_DATE_INVALID" };
  }
  const time = confirmation?.time;
  if (typeof time !== "string" || time.trim() === "") {
    return { kind: "ACTION_REQUIRED", reason: "CONFIRMATION_TIME_MISSING" };
  }
  const normalizedTime = time.trim();
  const preferenceTier = appointmentPreferenceTier(
    { date: normalizedDate, time: normalizedTime },
    options.appointmentWindow,
  );
  if (preferenceTier === null) {
    return { kind: "ACTION_REQUIRED", reason: "CONFIRMATION_TIME_INVALID" };
  }
  const idealDate = appointmentDateIsIdeal(normalizedDate, options.appointmentWindow);
  const idealTime = appointmentTimeIsIdeal(normalizedTime, options.appointmentWindow);
  return {
    continueAfterConfirmation:
      options.enabled !== false &&
      options.condition_continuos === true &&
      !idealDate,
    authoritativePreference: {
      date: normalizedDate,
      time: normalizedTime,
      preferenceTier,
      idealDate,
      idealTime,
    },
    authoritativePreferenceTier: preferenceTier,
    authoritativeIdealDate: idealDate,
    authoritativeIdealTime: idealTime,
  };
}

export interface RestartAppointmentApplicant {
  readonly enabled: boolean;
  readonly condition_continuos?: boolean;
  readonly appointmentWindow?: AppointmentWindow;
}

export type RestartAppointmentDecision =
  | { readonly kind: "SKIP" }
  | { readonly kind: "CREATE_NEW" }
  | {
      readonly kind: "RECOVER_EXISTING";
      readonly locator: string;
      readonly confirmationPending: boolean;
    }
  | {
      readonly kind: "RECONCILE_UNKNOWN";
      readonly province: string | null;
    };

/**
 * Pure restart routing policy. Delivery recovery and unknown-result
 * reconciliation always precede a new submit; only an enabled continuous
 * applicant with no ideal-date history may create a new attempt.
 */
export function decideRestartAppointment(
  applicant: RestartAppointmentApplicant,
  status: AppointmentStatusRecord | null,
): RestartAppointmentDecision {
  const history = status?.appointments ?? [];
  const pending = history.find(({ pdf }) => pdf.status !== "SAVED");
  if (pending !== undefined) {
    return {
      kind: "RECOVER_EXISTING",
      locator: pending.confirmation.locator,
      confirmationPending: false,
    };
  }

  // A confirmation was durable, but the applicant-disable side effect failed.
  // Never let a restart interpret that state as permission for CREATE_NEW.
  if (status?.latestAttempt.outcome === "APPLICANT_DISABLE_FAILED") {
    const latest = latestAppointment(status);
    if (latest !== null) {
      return {
        kind: "RECOVER_EXISTING",
        locator: latest.confirmation.locator,
        confirmationPending: false,
      };
    }
    return {
      kind: "RECONCILE_UNKNOWN",
      province: status.latestAttempt.province,
    };
  }

  const unknown = status?.appointmentState === "RESULT_UNKNOWN" ||
    status?.appointment.state === "RESULT_UNKNOWN";
  if (unknown) {
    return {
      kind: "RECONCILE_UNKNOWN",
      province: status?.latestAttempt.province ?? null,
    };
  }

  if (history.length > 0) {
    const hasIdealDate = history.some(({ confirmation }) =>
      appointmentDateIsIdeal(confirmation.date, applicant.appointmentWindow)
    );
    if (applicant.enabled && applicant.condition_continuos === true && !hasIdealDate) {
      return { kind: "CREATE_NEW" };
    }
    const latest = latestAppointment(status!);
    if (latest === null) throw new Error("CONFIRMED_APPOINTMENT_HISTORY_MISSING");
    if (!applicant.enabled) return { kind: "SKIP" };
    return {
      kind: "RECOVER_EXISTING",
      locator: latest.confirmation.locator,
      confirmationPending: true,
    };
  }

  return applicant.enabled ? { kind: "CREATE_NEW" } : { kind: "SKIP" };
}

function isStrictIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day;
}
