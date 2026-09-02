import { describe, expect, it } from "vitest";

import {
  AppointmentPreferenceTier,
  appointmentDateIsIdeal,
  appointmentPreferenceTier,
  rankAppointmentCandidates,
} from "../../src/domain/index.js";

describe("appointment preferences", () => {
  const window = {
    dateFrom: "2026-09-01",
    dateTo: "2026-09-07",
    dailyTimeRanges: [{ start: "09:00", end: "13:00" }],
  } as const;

  it("treats a missing window as every valid date and time being ideal", () => {
    expect(appointmentDateIsIdeal("2026-09-30", undefined)).toBe(true);
    expect(appointmentPreferenceTier({ date: "2026-09-30", time: "23:59" }, undefined))
      .toBe(AppointmentPreferenceTier.IDEAL_DATE_IDEAL_TIME);
  });

  it("uses an inclusive strict calendar date window", () => {
    expect(appointmentDateIsIdeal("2026-09-01", window)).toBe(true);
    expect(appointmentDateIsIdeal("2026-09-07", window)).toBe(true);
    expect(appointmentDateIsIdeal("2026-08-31", window)).toBe(false);
    expect(appointmentDateIsIdeal("2026-09-08", window)).toBe(false);
    expect(appointmentDateIsIdeal("2026-9-1", window)).toBe(false);
    expect(appointmentDateIsIdeal("2026-02-30", window)).toBe(false);
  });

  it("classifies all four preference tiers and excludes invalid candidates", () => {
    expect(appointmentPreferenceTier({ date: "2026-09-02", time: "10:00" }, window))
      .toBe(AppointmentPreferenceTier.IDEAL_DATE_IDEAL_TIME);
    expect(appointmentPreferenceTier({ date: "2026-09-02", time: "14:00" }, window))
      .toBe(AppointmentPreferenceTier.IDEAL_DATE_OTHER_TIME);
    expect(appointmentPreferenceTier({ date: "2026-09-08", time: "10:00" }, window))
      .toBe(AppointmentPreferenceTier.OUTSIDE_DATE_IDEAL_TIME);
    expect(appointmentPreferenceTier({ date: "2026-09-08", time: "14:00" }, window))
      .toBe(AppointmentPreferenceTier.OUTSIDE_DATE_OTHER_TIME);
    expect(appointmentPreferenceTier({ date: "not-a-date", time: "10:00" }, window)).toBeNull();
    expect(appointmentPreferenceTier({ date: "2026-09-02", time: "9:00" }, window)).toBeNull();
  });

  it("ranks by tier first and chronology second without filtering ideal dates by time", () => {
    const candidates = [
      { id: "outside-other", date: "2026-09-08", time: "14:00" },
      { id: "ideal-other-late", date: "2026-09-03", time: "14:00" },
      { id: "outside-ideal", date: "2026-09-08", time: "11:00" },
      { id: "ideal-ideal-late", date: "2026-09-03", time: "10:00" },
      { id: "ideal-ideal-early", date: "2026-09-02", time: "10:00" },
      { id: "invalid", date: "2026-09-02", time: "9:00" },
    ];

    expect(rankAppointmentCandidates(candidates, window).map(({ id }) => id)).toEqual([
      "ideal-ideal-early",
      "ideal-ideal-late",
      "ideal-other-late",
      "outside-ideal",
      "outside-other",
    ]);
  });

  it("allows an empty daily range list to make every valid time ideal", () => {
    expect(appointmentPreferenceTier(
      { date: "2026-09-02", time: "23:59" },
      { ...window, dailyTimeRanges: [] },
    )).toBe(AppointmentPreferenceTier.IDEAL_DATE_IDEAL_TIME);
  });
});
