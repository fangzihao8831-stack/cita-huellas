import { describe, expect, it } from "vitest";

import { resolveProcedureChoice } from "../../src/config/procedure-options.js";
import { applicantCaseFingerprint } from "../../src/security/applicant-case-fingerprint.js";
import type { LocalApplicant } from "../../src/security/local-applicant-source.js";

describe("applicantCaseFingerprint", () => {
  it("binds every prepared case input while allowing enabled to change", () => {
    const original = applicant();
    const fingerprint = applicantCaseFingerprint(original);

    expect(fingerprint).toBe(
      "sha256:8163842859eb20dee34d6d34aa3d3e534ad5fd27a5d97fd6d76efe8d9a1ed47c",
    );
    expect(applicantCaseFingerprint({ ...original, enabled: false })).toBe(fingerprint);
    expect(applicantCaseFingerprint({ ...original, condition_continuos: false })).toBe(fingerprint);

    for (const changed of [
      { ...original, id: "B" },
      { ...original, fullName: "PERSON CHANGED" },
      { ...original, documentType: "PASSPORT" },
      { ...original, documentNumber: "PASSPORT-FIXTURE-B" },
      { ...original, email: "changed@example.test" },
      { ...original, phone: "PHONE-FIXTURE-B" },
      { ...original, nationality: "FRANCIA" },
      { ...original, province: "Barcelona" },
      { ...original, procedure: "recogida_tie" },
    ]) {
      expect(applicantCaseFingerprint(changed)).not.toBe(fingerprint);
    }
  });

  it("uses the resolved procedure so aliases for the same prepared case match", () => {
    const coded = applicant();
    const resolved = {
      ...coded,
      procedure: resolveProcedureChoice("toma_huellas"),
    };

    expect(applicantCaseFingerprint(coded)).toBe(applicantCaseFingerprint(resolved));
  });

  it("binds condition_continuos and appointment preferences but not enabled", () => {
    const original = applicant();
    const configured = {
      ...original,
      condition_continuos: true,
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-07",
        dailyTimeRanges: [{ start: "09:00", end: "13:00" }],
      },
    };
    const fingerprint = applicantCaseFingerprint(configured);

    expect(applicantCaseFingerprint({ ...configured, enabled: false })).toBe(fingerprint);
    expect(applicantCaseFingerprint({ ...configured, condition_continuos: false })).not.toBe(fingerprint);
    expect(applicantCaseFingerprint({
      ...configured,
      appointmentWindow: { ...configured.appointmentWindow, dateTo: "2026-09-08" },
    })).not.toBe(fingerprint);
    expect(applicantCaseFingerprint({
      ...configured,
      appointmentWindow: {
        ...configured.appointmentWindow,
        dailyTimeRanges: [{ start: "10:00", end: "13:00" }],
      },
    })).not.toBe(fingerprint);
  });

  it("binds the ordered province and office targets", () => {
    const original = {
      ...applicant(),
      targets: [
        { province: "Soria", offices: ["OFICINA 1", "OFICINA 2"] },
        { province: "Burgos", offices: ["ANY"] },
      ],
    };
    const fingerprint = applicantCaseFingerprint(original);

    expect(applicantCaseFingerprint({
      ...original,
      targets: [...original.targets].reverse(),
    })).not.toBe(fingerprint);
    expect(applicantCaseFingerprint({
      ...original,
      targets: [
        { province: "Soria", offices: ["OFICINA 2"] },
        original.targets[1]!,
      ],
    })).not.toBe(fingerprint);
  });
});

function applicant(): LocalApplicant {
  return {
    id: "A",
    enabled: true,
    fullName: "PERSON A",
    documentType: "NIE",
    documentNumber: "X0000000A",
    email: "a@example.test",
    phone: "000000000",
    nationality: "ESPAÃ‘A",
    province: "Asturias",
    procedure: "toma_huellas",
  };
}
