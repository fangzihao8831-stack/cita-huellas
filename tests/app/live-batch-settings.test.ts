import { describe, expect, it } from "vitest";

import {
  configuredBatchInspectionHoldMs,
} from "../../src/app/live-batch-settings.js";

describe("live batch settings", () => {
  it("does not hold the browser open unless inspection is explicitly enabled", () => {
    expect(configuredBatchInspectionHoldMs(undefined)).toBe(0);
    expect(configuredBatchInspectionHoldMs("")).toBe(0);
  });

  it("accepts only an explicit zero or an inspection hold from 1 to 10 minutes", () => {
    expect(configuredBatchInspectionHoldMs("0")).toBe(0);
    expect(configuredBatchInspectionHoldMs("1000")).toBe(1_000);
    expect(configuredBatchInspectionHoldMs("600000")).toBe(600_000);

    for (const value of ["1", "999", "600001", "1000.5", "not-a-number"]) {
      expect(
        () => configuredBatchInspectionHoldMs(value),
        value,
      ).toThrowError("CITA_LIVE_INSPECTION_HOLD_MS_INVALID");
    }
  });
});
