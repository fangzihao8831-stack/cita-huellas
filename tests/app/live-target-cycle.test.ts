import { describe, expect, it } from "vitest";

import { advanceLiveTarget } from "../../src/app/live-target-cycle.js";

describe("advanceLiveTarget", () => {
  it("moves immediately to the next target only after NO_SLOTS", () => {
    const applicant = {
      targetIndex: 0,
      targetCount: 2,
      targetEligibleAt: [0, 0],
    };

    expect(advanceLiveTarget(
      applicant,
      { outcome: "NO_SLOTS", nextEligibleAt: 999_999 },
      123,
      500,
    )).toEqual({ outcome: "NO_SLOTS", nextEligibleAt: 123 });
    expect(applicant.targetIndex).toBe(1);

    expect(advanceLiveTarget(
      applicant,
      { outcome: "NO_SLOTS", nextEligibleAt: 1_000 },
      124,
      500,
    )).toEqual({ outcome: "NO_SLOTS", nextEligibleAt: 1_000 });
    expect(applicant.targetIndex).toBe(1);
    expect(applicant.targetEligibleAt).toEqual([999_999, 1_000]);
  });

  it("keeps every target's retry time and selects the earliest due target", () => {
    const applicant = {
      targetIndex: 1,
      targetCount: 3,
      targetEligibleAt: [50_000, 0, 10_000],
    };

    expect(advanceLiveTarget(
      applicant,
      { outcome: "NO_SLOTS", nextEligibleAt: 30_000 },
      1_000,
      5_000,
    )).toEqual({ outcome: "NO_SLOTS", nextEligibleAt: 10_000 });
    expect(applicant.targetIndex).toBe(2);
    expect(applicant.targetEligibleAt).toEqual([50_000, 30_000, 10_000]);
  });

  it("keeps the same target after network or page failures", () => {
    const applicant = {
      targetIndex: 1,
      targetCount: 3,
      targetEligibleAt: [0, 0, 0],
    };
    const result = { outcome: "TARGET_TIMEOUT" as const };

    expect(advanceLiveTarget(applicant, result, 123, 500)).toBe(result);
    expect(applicant.targetIndex).toBe(1);
  });
});
