import { describe, expect, it } from "vitest";

import {
  assertLiveApplicantBindings,
  enabledLiveCaseConfigs,
  type LiveCaseConfig,
} from "../../src/app/live-batch-cases.js";
import {
  applicantCaseFingerprint,
  type LocalApplicant,
} from "../../src/security/index.js";

describe("live batch target cases", () => {
  it("returns every target for one applicant in target order", () => {
    const applicant = targetedApplicant();
    const cases = [prepared(applicant, 1), prepared(applicant, 0)];

    expect(enabledLiveCaseConfigs(cases, [applicant]).map(({ caseId }) => caseId))
      .toEqual(["case-0", "case-1"]);
    expect(() => assertLiveApplicantBindings(cases, [applicant])).not.toThrow();
  });

  it("rejects a missing or duplicate target case", () => {
    const applicant = targetedApplicant();
    expect(() => assertLiveApplicantBindings(
      [prepared(applicant, 0)],
      [applicant],
    )).toThrow("RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE");
    expect(() => assertLiveApplicantBindings(
      [prepared(applicant, 0), prepared(applicant, 0)],
      [applicant],
    )).toThrow("DUPLICATE_BATCH_APPLICANT_TARGET");
  });
});

function targetedApplicant(): LocalApplicant {
  return {
    id: "A",
    enabled: true,
    fullName: "PERSON A",
    documentType: "NIE",
    documentNumber: "X0000000A",
    email: "a@example.test",
    phone: "000000000",
    nationality: "China",
    province: "Soria",
    procedure: "toma_huellas",
    targets: [
      { province: "Soria", offices: ["OFICINA 1"] },
      { province: "Burgos", offices: ["ANY"] },
    ],
  };
}

function prepared(
  applicant: LocalApplicant,
  targetIndex: number,
): LiveCaseConfig {
  return {
    applicantId: applicant.id,
    applicantFingerprint: applicantCaseFingerprint(applicant),
    targetIndex,
    caseId: `case-${targetIndex}`,
    interactionEventUri: `file:///interaction-${targetIndex}.json`,
  };
}
