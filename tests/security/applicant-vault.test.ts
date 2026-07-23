import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { prepareEncryptedApplicantVault } from "../../src/security/applicant-vault.js";

describe("prepareEncryptedApplicantVault", () => {
  it("refuses to persist encrypted live data or its key inside the repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-workspace-"));
    const source = join(root, "applicant.local.json");
    await writeFile(source, '{"applicants":[]}');
    await expect(
      prepareEncryptedApplicantVault({
        workspaceRoot: root,
        source,
        destination: join(root, "vault.enc.json"),
        keyPath: join(root, "vault.key"),
      }),
    ).rejects.toThrow(/outside the workspace/i);
  });

  it("writes encrypted data and a separate key without returning applicant values", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-workspace-"));
    const outside = await mkdtemp(join(tmpdir(), "cita-private-"));
    const source = join(root, "applicant.local.json");
    await writeFile(
      source,
      JSON.stringify({
        applicants: [
          {
            id: "person-1",
            enabled: true,
            fullName: "PRIVATE TEST",
            documentType: "NIE",
            documentNumber: "TEST-DOCUMENT",
            email: "person@example.test",
            phone: "000000000",
            nationality: "TEST",
            province: "ASTURIAS",
            procedure: "POLICIA - TOMA DE HUELLAS",
          },
        ],
      }),
    );
    const result = await prepareEncryptedApplicantVault({
      workspaceRoot: root,
      source,
      destination: join(outside, "data", "vault.enc.json"),
      keyPath: join(outside, "keys", "vault.key"),
      keyFactory: () => randomBytes(32),
    });
    expect(result).toEqual({ applicantCount: 1, enabledCount: 1 });
    expect(JSON.stringify(result)).not.toContain("PRIVATE TEST");
  });

  it("rejects an applicant whose procedure choice is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-workspace-"));
    const outside = await mkdtemp(join(tmpdir(), "cita-private-"));
    const source = join(root, "applicant.local.json");
    await writeFile(
      source,
      JSON.stringify({
        applicants: [
          {
            id: "person-1",
            enabled: true,
            fullName: "PRIVATE TEST",
            documentType: "NIE",
            documentNumber: "TEST-DOCUMENT",
            email: "person@example.test",
            phone: "000000000",
            nationality: "TEST",
            province: "ASTURIAS",
          },
        ],
      }),
    );

    await expect(
      prepareEncryptedApplicantVault({
        workspaceRoot: root,
        source,
        destination: join(outside, "data", "vault.enc.json"),
        keyPath: join(outside, "keys", "vault.key"),
        keyFactory: () => randomBytes(32),
      }),
    ).rejects.toThrow(/invalid applicant field: procedure/i);
  });
});
