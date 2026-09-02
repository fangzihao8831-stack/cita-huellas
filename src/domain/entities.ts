import type { AuthorizationRecord } from "./authorization.js";
import {
  normalizeAppointmentWindow,
  type AppointmentTimeRange,
  type AppointmentWindow,
} from "./appointment-preferences.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
} from "./enums.js";
import {
  requireIsoDate,
  requireIsoTimestamp,
  requireNonEmptyString,
} from "./validation.js";

/** Normalized preferences used by page planning; BookingCase remains the live-input aggregate. */
export interface AppointmentRequest {
  operation: AppointmentIntent;
  recoveryLocator: string | null;
  provinceCode: string;
  procedureCode: string;
  officeCode: string | null;
  earliestDate: string | null;
  latestDate: string | null;
}

export interface CreateAppointmentRequestInput {
  operation?: AppointmentIntent;
  recoveryLocator?: string | null;
  provinceCode: string;
  procedureCode: string;
  officeCode?: string | null;
  earliestDate?: string | null;
  latestDate?: string | null;
}

type AcceptableTimeRange = AppointmentTimeRange;

export interface AppointmentConfirmation {
  confirmationId: string;
  source: ConfirmationSource;
  confirmedAt: string;
  appointmentAt: string | null;
  /** Exact observed fields retained separately; appointmentAt must not invent a timezone. */
  procedure?: string;
  office?: string;
  appointmentDate?: string;
  appointmentTime?: string;
}

interface AppointmentReceipt {
  status: ReceiptStatus;
  receiptRef: string | null;
  updatedAt: string;
}

interface SubmissionFence {
  count: 0 | 1;
  dispatchedAt: string | null;
  dispatchedByRunId: string | null;
}

export interface BookingCase {
  caseId: string;
  documentType: string;
  documentNumber: string;
  fullName: string;
  nationality: string;
  phone: string;
  email: string;
  provincePreference: string;
  procedure: string;
  acceptableOffices: string[];
  acceptableDates: string[];
  acceptableTimeRanges: AcceptableTimeRange[];
  /** Requested spelling is retained for compatibility with local applicant JSON. */
  condition_continuos: boolean;
  appointmentWindow?: AppointmentWindow;
  appointmentIntent: AppointmentIntent;
  existingAppointmentLocator: string | null;
  authorizationRecord: AuthorizationRecord | null;
  status: BookingCaseStatus;
  nextRunAt: string | null;
  confirmation: AppointmentConfirmation | null;
  receipt: AppointmentReceipt;
  submission: SubmissionFence;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBookingCaseInput {
  caseId: string;
  documentType: string;
  documentNumber: string;
  fullName: string;
  nationality: string;
  phone: string;
  email: string;
  provincePreference: string;
  procedure: string;
  acceptableOffices: readonly string[];
  acceptableDates: readonly string[];
  acceptableTimeRanges: readonly AcceptableTimeRange[];
  /** Defaults to false when omitted by legacy callers. */
  condition_continuos?: boolean;
  appointmentWindow?: AppointmentWindow;
  appointmentIntent: AppointmentIntent;
  existingAppointmentLocator: string | null;
  authorizationRecord: AuthorizationRecord | null;
  status: BookingCaseStatus;
  nextRunAt: string | null;
  now: string;
}

export interface ReceiptUpdate {
  status: ReceiptStatus;
  receiptRef: string | null;
  updatedAt: string;
}

class FinalSubmitAlreadyDispatchedError extends Error {
  public constructor() {
    super("final submit has already been dispatched for this booking case");
    this.name = "FinalSubmitAlreadyDispatchedError";
  }
}

export function createAppointmentRequest(
  input: CreateAppointmentRequestInput,
): AppointmentRequest {
  if (input === null || typeof input !== "object") {
    throw new TypeError("AppointmentRequest input must be an object");
  }

  const earliestDate =
    input.earliestDate === undefined || input.earliestDate === null
      ? null
      : requireIsoDate(input.earliestDate, "earliestDate");
  const latestDate =
    input.latestDate === undefined || input.latestDate === null
      ? null
      : requireIsoDate(input.latestDate, "latestDate");

  if (earliestDate !== null && latestDate !== null && earliestDate > latestDate) {
    throw new RangeError("date range earliestDate must not be after latestDate");
  }

  const operation = input.operation ?? AppointmentIntent.CREATE_NEW;
  if (!Object.values(AppointmentIntent).includes(operation)) {
    throw new TypeError("operation is invalid");
  }

  return {
    operation,
    recoveryLocator:
      input.recoveryLocator === undefined || input.recoveryLocator === null
        ? null
        : requireNonEmptyString(input.recoveryLocator, "recoveryLocator"),
    provinceCode: requireNonEmptyString(input.provinceCode, "provinceCode"),
    procedureCode: requireNonEmptyString(input.procedureCode, "procedureCode"),
    officeCode:
      input.officeCode === undefined || input.officeCode === null
        ? null
        : requireNonEmptyString(input.officeCode, "officeCode"),
    earliestDate,
    latestDate,
  };
}

export function createBookingCase(input: CreateBookingCaseInput): BookingCase {
  if (input === null || typeof input !== "object") {
    throw new TypeError("BookingCase input must be an object");
  }
  if (!Object.values(AppointmentIntent).includes(input.appointmentIntent)) {
    throw new TypeError("appointmentIntent is invalid");
  }
  if (!Object.values(BookingCaseStatus).includes(input.status)) {
    throw new TypeError("status is invalid");
  }
  const now = requireIsoTimestamp(input.now, "now");
  const caseId = requireNonEmptyString(input.caseId, "caseId");
  const acceptableOffices = normalizeStrings(
    input.acceptableOffices,
    "acceptableOffices",
  );
  const acceptableDates = normalizeDates(input.acceptableDates);
  const acceptableTimeRanges = normalizeTimeRanges(input.acceptableTimeRanges);
  const conditionContinuos = normalizeConditionContinuos(input.condition_continuos);
  const appointmentWindow = normalizeAppointmentWindow(input.appointmentWindow);

  return {
    caseId,
    documentType: requireNonEmptyString(input.documentType, "documentType"),
    documentNumber: requireNonEmptyString(input.documentNumber, "documentNumber"),
    fullName: requireNonEmptyString(input.fullName, "fullName"),
    nationality: requireNonEmptyString(input.nationality, "nationality"),
    phone: requireNonEmptyString(input.phone, "phone"),
    email: requireNonEmptyString(input.email, "email"),
    provincePreference: requireNonEmptyString(
      input.provincePreference,
      "provincePreference",
    ),
    procedure: requireNonEmptyString(input.procedure, "procedure"),
    acceptableOffices,
    acceptableDates,
    acceptableTimeRanges,
    condition_continuos: conditionContinuos,
    ...(appointmentWindow === undefined ? {} : { appointmentWindow }),
    appointmentIntent: input.appointmentIntent,
    existingAppointmentLocator:
      input.existingAppointmentLocator === null
        ? null
        : requireNonEmptyString(
            input.existingAppointmentLocator,
            "existingAppointmentLocator",
          ),
    authorizationRecord:
      input.authorizationRecord === null
        ? null
        : structuredClone(input.authorizationRecord),
    status: input.status,
    nextRunAt:
      input.nextRunAt === null
        ? null
        : requireIsoTimestamp(input.nextRunAt, "nextRunAt"),
    confirmation: null,
    receipt: {
      status: ReceiptStatus.NOT_REQUESTED,
      receiptRef: null,
      updatedAt: now,
    },
    submission: {
      count: 0,
      dispatchedAt: null,
      dispatchedByRunId: null,
    },
    revision: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function reserveFinalSubmission(
  bookingCase: BookingCase,
  runId: string,
  at: string,
): BookingCase {
  if (bookingCase.submission.count !== 0) {
    throw new FinalSubmitAlreadyDispatchedError();
  }
  if (bookingCase.appointmentIntent !== AppointmentIntent.CREATE_NEW) {
    throw new Error("RECOVER_EXISTING cannot dispatch final submit");
  }
  if (bookingCase.authorizationRecord?.allowFinalSubmit !== true) {
    throw new Error("final submit is not authorized");
  }
  const dispatchedAt = requireIsoTimestamp(at, "submitDispatchedAt");
  return {
    ...structuredClone(bookingCase),
    status: BookingCaseStatus.IN_PROGRESS,
    submission: {
      count: 1,
      dispatchedAt,
      dispatchedByRunId: requireNonEmptyString(runId, "runId"),
    },
    updatedAt: dispatchedAt,
  };
}

export function markBookingCaseCommitUnknown(
  bookingCase: BookingCase,
  at: string,
): BookingCase {
  if (bookingCase.submission.count !== 1) {
    throw new Error("UNKNOWN_COMMIT_RESULT requires a dispatched final submit");
  }
  const updatedAt = requireIsoTimestamp(at, "at");
  return {
    ...structuredClone(bookingCase),
    status: BookingCaseStatus.RECONCILIATION_REQUIRED,
    updatedAt,
  };
}

export function recordAppointmentConfirmation(
  bookingCase: BookingCase,
  confirmation: AppointmentConfirmation,
): BookingCase {
  const normalized = normalizeConfirmation(confirmation);
  return {
    ...structuredClone(bookingCase),
    status: BookingCaseStatus.CONFIRMED,
    confirmation: normalized,
    receipt: {
      status: ReceiptStatus.PENDING,
      receiptRef: null,
      updatedAt: normalized.confirmedAt,
    },
    updatedAt: normalized.confirmedAt,
  };
}

export function recordAppointmentCancellationPending(
  bookingCase: BookingCase,
  preparedAt: string,
): BookingCase {
  if (
    bookingCase.status !== BookingCaseStatus.CONFIRMED ||
    bookingCase.confirmation === null
  ) {
    throw new Error("cancellation requires a confirmed appointment");
  }
  const updatedAt = requireIsoTimestamp(preparedAt, "preparedAt");
  return {
    ...structuredClone(bookingCase),
    status: BookingCaseStatus.CANCELLATION_PENDING,
    updatedAt,
  };
}

export function recordAppointmentCancellation(
  bookingCase: BookingCase,
  cancelledAt: string,
): BookingCase {
  if (
    bookingCase.status !== BookingCaseStatus.CANCELLATION_PENDING ||
    bookingCase.confirmation === null
  ) {
    throw new Error("cancellation requires a pending cancellation");
  }
  const updatedAt = requireIsoTimestamp(cancelledAt, "cancelledAt");
  return {
    ...structuredClone(bookingCase),
    status: BookingCaseStatus.CANCELLED,
    updatedAt,
  };
}

export function updateReceipt(
  bookingCase: BookingCase,
  update: ReceiptUpdate,
): BookingCase {
  if (bookingCase.confirmation === null) {
    throw new Error("receipt updates require a confirmed appointment");
  }
  if (!Object.values(ReceiptStatus).includes(update.status)) {
    throw new TypeError("receipt status is invalid");
  }
  if (update.status === ReceiptStatus.NOT_REQUESTED) {
    throw new Error("a confirmed appointment cannot return to NOT_REQUESTED receipt status");
  }
  const updatedAt = requireIsoTimestamp(update.updatedAt, "updatedAt");
  const receiptRef =
    update.receiptRef === null
      ? null
      : requireNonEmptyString(update.receiptRef, "receiptRef");
  if (
    (update.status === ReceiptStatus.AVAILABLE ||
      update.status === ReceiptStatus.SAVED) &&
    receiptRef === null
  ) {
    throw new Error(`${update.status} receipt requires receiptRef`);
  }

  return {
    ...structuredClone(bookingCase),
    status: BookingCaseStatus.CONFIRMED,
    receipt: { status: update.status, receiptRef, updatedAt },
    updatedAt,
  };
}

export function normalizeConfirmation(
  confirmation: AppointmentConfirmation,
): AppointmentConfirmation {
  if (!Object.values(ConfirmationSource).includes(confirmation.source)) {
    throw new TypeError("confirmation source is invalid");
  }
  const normalized: AppointmentConfirmation = {
    confirmationId: requireNonEmptyString(
      confirmation.confirmationId,
      "confirmationId",
    ),
    source: confirmation.source,
    confirmedAt: requireIsoTimestamp(confirmation.confirmedAt, "confirmedAt"),
    appointmentAt:
      confirmation.appointmentAt === null
        ? null
        : requireIsoTimestamp(confirmation.appointmentAt, "appointmentAt"),
  };
  if (confirmation.procedure !== undefined) {
    normalized.procedure = requireNonEmptyString(
      confirmation.procedure,
      "procedure",
    );
  }
  if (confirmation.office !== undefined) {
    normalized.office = requireNonEmptyString(confirmation.office, "office");
  }
  if (confirmation.appointmentDate !== undefined) {
    normalized.appointmentDate = requireIsoDate(
      confirmation.appointmentDate,
      "appointmentDate",
    );
  }
  if (confirmation.appointmentTime !== undefined) {
    normalized.appointmentTime = normalizeTime(
      confirmation.appointmentTime,
      "appointmentTime",
    );
  }
  return normalized;
}

function normalizeStrings(values: readonly string[], field: string): string[] {
  if (!Array.isArray(values)) {
    throw new TypeError(`${field} must be an array`);
  }
  return values.map((value, index) =>
    requireNonEmptyString(value, `${field}[${index}]`),
  );
}

function normalizeDates(values: readonly string[]): string[] {
  if (!Array.isArray(values)) {
    throw new TypeError("acceptableDates must be an array");
  }
  return values.map((value, index) =>
    requireIsoDate(value, `acceptableDates[${index}]`),
  );
}

function normalizeTimeRanges(
  values: readonly AcceptableTimeRange[],
): AcceptableTimeRange[] {
  if (!Array.isArray(values)) {
    throw new TypeError("acceptableTimeRanges must be an array");
  }
  return values.map((range, index) => {
    if (range === null || typeof range !== "object") {
      throw new TypeError(`acceptableTimeRanges[${index}] must be an object`);
    }
    const start = normalizeTime(range.start, `acceptableTimeRanges[${index}].start`);
    const end = normalizeTime(range.end, `acceptableTimeRanges[${index}].end`);
    if (start > end) {
      throw new RangeError(`acceptableTimeRanges[${index}] start must not be after end`);
    }
    return { start, end };
  });
}

function normalizeConditionContinuos(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new TypeError("condition_continuos must be a boolean");
  }
  return value;
}

function normalizeTime(value: unknown, field: string): string {
  const time = requireNonEmptyString(value, field);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new TypeError(`${field} must use HH:mm (24-hour) format`);
  }
  return time;
}
