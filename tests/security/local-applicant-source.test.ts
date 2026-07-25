import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readLocalApplicants } from "../../src/security/local-applicant-source.js";

describe("readLocalApplicants", () => {
  it("reads and validates applicants directly from local JSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-applicants-"));
    const source = join(root, "applicant.local.json");
    await writeFile(source, JSON.stringify({
      applicants: [applicant("A")],
    }));

    await expect(readLocalApplicants(source)).resolves.toEqual({
      applicants: [applicant("A")],
    });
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
