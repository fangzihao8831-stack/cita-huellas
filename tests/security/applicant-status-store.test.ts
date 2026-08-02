import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ApplicantStatusStore } from "../../src/security/applicant-status-store.js";
import { applicantCaseFingerprint } from "../../src/security/applicant-case-fingerprint.js";
import type { LocalApplicant } from "../../src/security/local-applicant-source.js";

describe("ApplicantStatusStore", () => {
  it("atomically disables the matching applicant", async () => {
    const source = await fixture([applicant("A"), applicant("B")]);
    const store = new ApplicantStatusStore(source);
    await store.disable("A", applicantCaseFingerprint(applicant("A")));
    const saved = JSON.parse(await readFile(source, "utf8"));
    expect(saved.applicants.map(({ enabled }: LocalApplicant) => enabled)).toEqual([false, true]);
  });

  it("serializes simultaneous changes", async () => {
    const source = await fixture([applicant("A"), applicant("B")]);
    const store = new ApplicantStatusStore(source);
    await Promise.all([
      store.disable("A", applicantCaseFingerprint(applicant("A"))),
      store.disable("B", applicantCaseFingerprint(applicant("B"))),
    ]);
    const saved = JSON.parse(await readFile(source, "utf8"));
    expect(saved.applicants.every(({ enabled }: LocalApplicant) => !enabled)).toBe(true);
  });

  it("stops if the applicant changed after the attempt started", async () => {
    const original = applicant("A");
    const source = await fixture([{ ...original, phone: "changed" }]);
    await expect(new ApplicantStatusStore(source).disable(
      "A",
      applicantCaseFingerprint(original),
    )).rejects.toThrow("APPLICANT_CHANGED");
  });
});

async function fixture(applicants: readonly LocalApplicant[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cita-status-"));
  const source = join(root, "applicant.local.json");
  await writeFile(source, JSON.stringify({ applicants }));
  return source;
}

function applicant(id: string): LocalApplicant {
  return {
    id,
    enabled: true,
    fullName: `PERSON ${id}`,
    documentType: "NIE",
    documentNumber: `DOC-${id}`,
    email: `${id.toLowerCase()}@example.test`,
    phone: "000000000",
    nationality: "CHINA",
    province: "SORIA",
    procedure: "toma_huellas",
  };
}
