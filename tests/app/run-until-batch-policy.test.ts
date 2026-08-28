import { describe, expect, it } from "vitest";

import { createRunUntilBatchPolicy } from "../../src/app/run-until-batch-policy.js";

describe("start batch run-until policy", () => {
  it("keeps the complete workflow settings unchanged", () => {
    expect(createRunUntilBatchPolicy(null, 4)).toEqual({
      threads: 4,
      disableConfirmedApplicant: true,
    });
  });

  it.each(["OPTIONS", "SLOT", "VERIFICATION", "VERIFICATION_FILLED", "REVIEW"] as const)(
    "uses one browser and forbids confirmed-applicant disabling when stopping at %s",
    (runUntil) => {
      expect(createRunUntilBatchPolicy(runUntil, 4)).toEqual({
        threads: 1,
        disableConfirmedApplicant: false,
      });
    },
  );
});
