import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  applicantTargets,
  readLocalApplicants,
} from "../../src/security/local-applicant-source.js";

describe("readLocalApplicants", () => {
  it("reads and validates applicants directly from local JSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-applicants-"));
    const source = join(root, "applicant.local.json");
    await writeFile(source, JSON.stringify({
      applicants: [applicant("A")],
    }));

    await expect(readLocalApplicants(source)).resolves.toEqual({
      applicants: [{ ...applicant("A"), randomize: false, condition_continuos: false }],
    });
  });

  it("defaults randomize to false and accepts an explicit boolean", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-applicants-randomize-"));
    const source = join(root, "applicant.local.json");
    await writeFile(source, JSON.stringify({ applicants: [applicant("A")] }));
    await expect(readLocalApplicants(source)).resolves.toMatchObject({
      applicants: [{ randomize: false }],
    });
    await writeFile(source, JSON.stringify({
      applicants: [{ ...applicant("A"), randomize: true }],
    }));
    await expect(readLocalApplicants(source)).resolves.toMatchObject({
      applicants: [{ randomize: true }],
    });
    await writeFile(source, JSON.stringify({
      applicants: [{ ...applicant("A"), randomize: "yes" }],
    }));
    await expect(readLocalApplicants(source)).rejects.toThrow(
      /invalid applicant field: randomize/i,
    );
  });

  it("rejects an applicant with a missing required field", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-applicants-invalid-"));
    const source = join(root, "applicant.local.json");
    const { procedure: _procedure, ...invalid } = applicant("A");
    await writeFile(source, JSON.stringify({
      applicants: [invalid],
    }));

    await expect(readLocalApplicants(source)).rejects.toThrow(
      /invalid applicant field: procedure/i,
    );
  });

  it("normalizes continuous preference defaults and an appointment window", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-applicant-preferences-"));
    const source = join(root, "applicant.local.json");
    await writeFile(source, JSON.stringify({
      applicants: [{
        ...applicant("A"),
        condition_continuos: true,
        appointmentWindow: {
          dateFrom: "2026-09-01",
          dateTo: "2026-09-07",
          dailyTimeRanges: [{ start: "09:00", end: "13:00" }],
        },
      }],
    }));

    await expect(readLocalApplicants(source)).resolves.toMatchObject({
      applicants: [{
        condition_continuos: true,
        appointmentWindow: {
          dateFrom: "2026-09-01",
          dateTo: "2026-09-07",
          dailyTimeRanges: [{ start: "09:00", end: "13:00" }],
        },
      }],
    });
  });

  it.each([
    [{ condition_continuos: "yes" }, "condition_continuos"],
    [{ appointmentWindow: { dateFrom: "2026-9-01", dateTo: "2026-09-07" } }, "dateFrom"],
    [{ appointmentWindow: { dateFrom: "2026-09-08", dateTo: "2026-09-07" } }, "date range"],
    [{ appointmentWindow: {
      dateFrom: "2026-09-01", dateTo: "2026-09-07",
      dailyTimeRanges: [{ start: "13:00", end: "09:00" }],
    } }, "dailyTimeRanges"],
  ])("rejects malformed appointment preferences %#", async (extra, message) => {
    const root = await mkdtemp(join(tmpdir(), "cita-invalid-preferences-"));
    const source = join(root, "applicant.local.json");
    await writeFile(source, JSON.stringify({ applicants: [{ ...applicant("A"), ...extra }] }));
    await expect(readLocalApplicants(source)).rejects.toThrow(new RegExp(message, "i"));
  });

  it("rejects duplicate applicant IDs", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-applicants-duplicate-"));
    const source = join(root, "applicant.local.json");
    await writeFile(source, JSON.stringify({
      applicants: [
        applicant("A"),
        { ...applicant("B"), id: "A" },
      ],
    }));

    await expect(readLocalApplicants(source)).rejects.toThrow(
      /applicant ids must be unique/i,
    );
  });

  it("keeps the legacy province as one target that accepts any office", () => {
    expect(applicantTargets(applicant("A"))).toEqual([{
      province: "ASTURIAS",
      acceptableOffices: [],
    }]);
  });

  it("reads ordered province targets without inventing office names", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-applicant-targets-"));
    const source = join(root, "applicant.local.json");
    const { province: _province, ...withoutLegacyProvince } = applicant("A");
    const configured = {
      ...withoutLegacyProvince,
      targets: [
        { province: "Soria", offices: ["OFICINA 1", "OFICINA 2"] },
        { province: "Burgos", offices: ["ANY"] },
        { province: "Segovia", offices: [] },
      ],
    };
    await writeFile(source, JSON.stringify({ applicants: [configured] }));

    const vault = await readLocalApplicants(source);

    expect(applicantTargets(vault.applicants[0]!)).toEqual([
      { province: "Soria", acceptableOffices: ["OFICINA 1", "OFICINA 2"] },
      { province: "Burgos", acceptableOffices: [] },
      { province: "Segovia", acceptableOffices: [] },
    ]);
  });

  it("rejects empty targets and ANY mixed with named offices", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-invalid-targets-"));
    const source = join(root, "applicant.local.json");
    await writeFile(source, JSON.stringify({
      applicants: [{ ...applicant("A"), targets: [] }],
    }));
    await expect(readLocalApplicants(source)).rejects.toThrow(
      /invalid applicant field: targets/i,
    );

    await writeFile(source, JSON.stringify({
      applicants: [{
        ...applicant("A"),
        targets: [{ province: "Soria", offices: ["ANY", "OFICINA 1"] }],
      }],
    }));
    await expect(readLocalApplicants(source)).rejects.toThrow(
      /invalid applicant target offices/i,
    );
  });
});

function applicant(id: string) {
  return {
    id,
    enabled: true,
    fullName: `PERSON ${id}`,
    documentType: "NIE",
    documentNumber: `DOC-${id}`,
    email: `${id.toLowerCase()}@example.test`,
    phone: "000000000",
    nationality: "TEST",
    province: "ASTURIAS",
    procedure: "POLICIA - TOMA DE HUELLAS",
  };
}
