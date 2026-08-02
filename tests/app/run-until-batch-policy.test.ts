import { describe, expect, it } from "vitest";

import { createRunUntilBatchPolicy } from "../../src/app/index.js";

describe("start batch run-until policy", () => {
  it("keeps the complete workflow settings unchanged", () => {
    expect(createRunUntilBatchPolicy(null, 4)).toEqual({
      threads: 4,
      disableConfirmedApplicant: true,
      reconcileApplicantStatus: true,
    });
  });

  it.each(["OPTIONS", "SLOT", "VERIFICATION", "REVIEW"] as const)(
    "uses one browser and forbids confirmed-applicant disabling when stopping at %s",
    (runUntil) => {
      expect(createRunUntilBatchPolicy(runUntil, 4)).toEqual({
        threads: 1,
        disableConfirmedApplicant: false,
        reconcileApplicantStatus: false,
      });
    },
  );
});
