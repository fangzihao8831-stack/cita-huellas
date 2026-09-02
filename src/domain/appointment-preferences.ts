import { requireIsoDate, requireNonEmptyString } from "./validation.js";

/** A preferred time interval in the applicant's local appointment day. */
export interface AppointmentTimeRange {
  readonly start: string;
  readonly end: string;
}

/** An inclusive ideal date window with optional daily preferred times. */
export interface AppointmentWindow {
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly dailyTimeRanges: readonly AppointmentTimeRange[];
}

/** Preference tiers are ordered from most to least preferred. */
export const AppointmentPreferenceTier = {
  IDEAL_DATE_IDEAL_TIME: "IDEAL_DATE_IDEAL_TIME",
  IDEAL_DATE_OTHER_TIME: "IDEAL_DATE_OTHER_TIME",
  OUTSIDE_DATE_IDEAL_TIME: "OUTSIDE_DATE_IDEAL_TIME",
  OUTSIDE_DATE_OTHER_TIME: "OUTSIDE_DATE_OTHER_TIME",
  // Descriptive aliases kept for callers that name the dimensions directly.
  IDEAL_DATE_AND_TIME: "IDEAL_DATE_IDEAL_TIME",
  IDEAL_DATE_ANY_TIME: "IDEAL_DATE_OTHER_TIME",
  OUTSIDE_DATE_AND_TIME: "OUTSIDE_DATE_IDEAL_TIME",
  OUTSIDE_DATE_ANY_TIME: "OUTSIDE_DATE_OTHER_TIME",
} as const;

export type AppointmentPreferenceTier =
  (typeof AppointmentPreferenceTier)[keyof typeof AppointmentPreferenceTier];

export interface AppointmentPreferenceCandidate {
  readonly date?: unknown;
  readonly time?: unknown;
}

/**
 * Validate and normalize an optional appointment window before any live work
 * starts. An absent window means that no date or time preference was supplied.
 */
export function normalizeAppointmentWindow(
  value: unknown,
  field = "appointmentWindow",
): AppointmentWindow | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }

  const candidate = value as Record<string, unknown>;
  const dateFrom = requireIsoDate(candidate.dateFrom, `${field}.dateFrom`);
  const dateTo = requireIsoDate(candidate.dateTo, `${field}.dateTo`);
  if (dateFrom > dateTo) {
    throw new RangeError(`${field} date range dateFrom must not be after dateTo`);
  }

  const dailyTimeRanges = normalizeTimeRanges(
    candidate.dailyTimeRanges,
    `${field}.dailyTimeRanges`,
  );
  return { dateFrom, dateTo, dailyTimeRanges };
}

/** Alias suitable for configuration-loading call sites. */
export const validateAppointmentWindow = normalizeAppointmentWindow;

/** Return every calendar date in an inclusive appointment window. */
export function appointmentWindowDates(
  window: AppointmentWindow,
): readonly string[] {
  const normalized = normalizeAppointmentWindow(window);
  if (normalized === undefined) return [];

  const dates: string[] = [];
  let current = normalized.dateFrom;
  while (current <= normalized.dateTo) {
    dates.push(current);
    current = nextIsoDate(current);
  }
  return dates;
}

/** Whether a strict calendar date is inside the inclusive ideal date window. */
export function appointmentDateIsIdeal(
  date: unknown,
  window: AppointmentWindow | null | undefined,
): boolean {
  const normalizedDate = tryIsoDate(date);
  if (normalizedDate === null) return false;
  if (window === undefined || window === null) return true;

  const normalizedWindow = normalizeAppointmentWindow(window);
  return normalizedWindow !== undefined &&
    normalizedDate >= normalizedWindow.dateFrom &&
    normalizedDate <= normalizedWindow.dateTo;
}

/** Whether a strict 24-hour time is inside a preferred daily interval. */
export function appointmentTimeIsIdeal(
  time: unknown,
  window: AppointmentWindow | null | undefined,
): boolean {
  const normalizedTime = tryTime(time);
  if (normalizedTime === null) return false;
  if (window === undefined || window === null) return true;

  const normalizedWindow = normalizeAppointmentWindow(window);
  return normalizedWindow !== undefined && (
    normalizedWindow.dailyTimeRanges.length === 0 ||
    normalizedWindow.dailyTimeRanges.some(
      ({ start, end }) => normalizedTime >= start && normalizedTime <= end,
    )
  );
}

/**
 * Classify a candidate by date and time preference. Invalid candidates return
 * null so callers cannot accidentally select an unparseable appointment.
 */
export function appointmentPreferenceTier(
  candidate: AppointmentPreferenceCandidate | null | undefined,
  window: AppointmentWindow | null | undefined,
): AppointmentPreferenceTier | null {
  if (candidate === null || candidate === undefined || typeof candidate !== "object") {
    return null;
  }
  const date = tryIsoDate(candidate.date);
  const time = tryTime(candidate.time);
  if (date === null || time === null) return null;

  const idealDate = appointmentDateIsIdeal(date, window);
  const idealTime = appointmentTimeIsIdeal(time, window);
  if (idealDate && idealTime) return AppointmentPreferenceTier.IDEAL_DATE_IDEAL_TIME;
  if (idealDate) return AppointmentPreferenceTier.IDEAL_DATE_OTHER_TIME;
  if (idealTime) return AppointmentPreferenceTier.OUTSIDE_DATE_IDEAL_TIME;
  return AppointmentPreferenceTier.OUTSIDE_DATE_OTHER_TIME;
}

/**
 * Rank valid candidates by shared preference policy, then by earliest date and
 * time. Invalid candidates are omitted and equal timestamps retain input order.
 */
export function rankAppointmentCandidates<
  T extends AppointmentPreferenceCandidate,
>(
  candidates: readonly T[],
  window: AppointmentWindow | null | undefined,
): T[] {
  if (!Array.isArray(candidates)) {
    throw new TypeError("appointment candidates must be an array");
  }

  return candidates
    .map((candidate, index) => {
      const date = tryIsoDate(candidate?.date);
      const time = tryTime(candidate?.time);
      const tier = date === null || time === null
        ? null
        : appointmentPreferenceTier({ date, time }, window);
      return { candidate, index, date, time, tier };
    })
    .filter((entry): entry is {
      readonly candidate: T;
      readonly index: number;
      readonly date: string;
      readonly time: string;
      readonly tier: AppointmentPreferenceTier;
    } => entry.tier !== null && entry.date !== null && entry.time !== null)
    .sort((left, right) =>
      preferenceRank(left.tier) - preferenceRank(right.tier) ||
      left.date.localeCompare(right.date) ||
      left.time.localeCompare(right.time) ||
      left.index - right.index,
    )
    .map(({ candidate }) => candidate);
}

function normalizeTimeRanges(
  value: unknown,
  field: string,
): AppointmentTimeRange[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);

  return value.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError(`${field}[${index}] must be an object`);
    }
    const range = entry as Record<string, unknown>;
    const start = normalizeTime(range.start, `${field}[${index}].start`);
    const end = normalizeTime(range.end, `${field}[${index}].end`);
    if (start > end) {
      throw new RangeError(`${field}[${index}] start must not be after end`);
    }
    return { start, end };
  });
}

function normalizeTime(value: unknown, field: string): string {
  const time = requireNonEmptyString(value, field);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new TypeError(`${field} must use HH:mm (24-hour) format`);
  }
  return time;
}

function tryIsoDate(value: unknown): string | null {
  try {
    return requireIsoDate(value, "date");
  } catch {
    return null;
  }
}

function tryTime(value: unknown): string | null {
  try {
    return normalizeTime(value, "time");
  } catch {
    return null;
  }
}

function nextIsoDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const next = new Date(Date.UTC(year!, month! - 1, day!));
  next.setUTCDate(next.getUTCDate() + 1);
  return `${next.getUTCFullYear().toString().padStart(4, "0")}-${(next.getUTCMonth() + 1)
    .toString().padStart(2, "0")}-${next.getUTCDate().toString().padStart(2, "0")}`;
}

function preferenceRank(tier: AppointmentPreferenceTier): number {
  switch (tier) {
    case AppointmentPreferenceTier.IDEAL_DATE_IDEAL_TIME:
      return 1;
    case AppointmentPreferenceTier.IDEAL_DATE_OTHER_TIME:
      return 2;
    case AppointmentPreferenceTier.OUTSIDE_DATE_IDEAL_TIME:
      return 3;
    case AppointmentPreferenceTier.OUTSIDE_DATE_OTHER_TIME:
      return 4;
  }
}
