import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { deriveProductionSubkeys } from "../../src/app/index.js";
import type { BookingCase } from "../../src/domain/index.js";
import {
  EncryptedJsonStore,
  AuthorizationVerifier,
  applicantCaseFingerprint,
} from "../../src/security/index.js";
import { SqliteBookingCaseRepository } from "../../src/storage/index.js";

const run = promisify(execFile);

describe("prepare-live-case batch config", () => {
  it("prepares one independent case and interaction file per enabled applicant", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-prepare-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const source = join(workspace, "applicant.local.json");
    await mkdir(workspace, { recursive: true });
    await writeFile(source, JSON.stringify({
      applicants: [applicant("A"), applicant("B"), applicant("C")],
    }));
    await runPrepare(repository, workspace, local, roaming);

    const config = JSON.parse(await readFile(
      join(local, "cita-huellas-assistant", "live", "run-config.json"),
      "utf8",
    ));
    expect(config.schemaVersion).toBe(2);
    expect(config.cases).toHaveLength(3);
    const expectedFingerprints = [
      applicantCaseFingerprint(applicant("A")),
      applicantCaseFingerprint(applicant("B")),
      applicantCaseFingerprint(applicant("C")),
    ];
    expect(config.cases.map(
      ({ applicantFingerprint }: { applicantFingerprint: string }) => applicantFingerprint,
    )).toEqual(expectedFingerprints);
    expect(new Set(config.cases.map(
      ({ interactionEventUri }: { interactionEventUri: string }) => interactionEventUri,
    )).size).toBe(3);

    const bookingKey = Buffer.from(
      (await readFile(config.bookingCaseKeyPath, "utf8")).trim(),
      "base64",
    );
    const envelope = await new EncryptedJsonStore(bookingKey).read<{
      cases: Array<{ caseId: string }>;
    }>(pathToFileURL(join(local, "cita-huellas-assistant", "live", "cases.enc.json")).href);
    expect(envelope.cases).toHaveLength(3);
    expect(new Set(envelope.cases.map(({ caseId }) => caseId)).size).toBe(3);
    expect(envelope.cases.map(({ caseId }) => caseId)).toEqual(
      config.cases.map(({ caseId }: { caseId: string }) => caseId),
    );
  }, 20_000);

  it("prepares one ordered case per configured province target", async () => {
    const repositoryRoot = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-targets-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    await mkdir(workspace, { recursive: true });
    const { province: _province, ...base } = applicant("A");
    await writeFile(join(workspace, "applicant.local.json"), JSON.stringify({
      applicants: [{
        ...base,
        targets: [
          { province: "Soria", offices: ["OFICINA 1", "OFICINA 2"] },
          { province: "Burgos", offices: ["ANY"] },
        ],
      }],
    }));

    await runPrepare(repositoryRoot, workspace, local, roaming);

    const config = JSON.parse(await readFile(
      join(local, "cita-huellas-assistant", "live", "run-config.json"),
      "utf8",
    ));
    expect(config.cases).toHaveLength(2);
    expect(config.cases.map(({ targetIndex }: { targetIndex: number }) => targetIndex))
      .toEqual([0, 1]);
    expect(new Set(config.cases.map(({ caseId }: { caseId: string }) => caseId)).size)
      .toBe(2);
    expect(config.cases.every(({ caseId }: { caseId: string }) =>
      !caseId.startsWith("asturias-")
    )).toBe(true);

    const bookingKey = Buffer.from(
      (await readFile(config.bookingCaseKeyPath, "utf8")).trim(),
      "base64",
    );
    const envelope = await new EncryptedJsonStore(bookingKey).read<{
      cases: BookingCase[];
    }>(config.bookingCaseUri);
    bookingKey.fill(0);
    expect(envelope.cases.map((bookingCase) => ({
      province: bookingCase.provincePreference,
      offices: bookingCase.acceptableOffices,
    }))).toEqual([
      { province: "Soria", offices: ["OFICINA 1", "OFICINA 2"] },
      { province: "Burgos", offices: [] },
    ]);
  }, 20_000);

  it("keeps a durable disabled case available for receipt and cancellation work", async () => {
    const repositoryRoot = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-preserve-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const source = join(workspace, "applicant.local.json");
    await mkdir(workspace, { recursive: true });
    await writeFile(source, JSON.stringify({ applicants: [applicant("A")] }));
    await runPrepare(repositoryRoot, workspace, local, roaming);

    const configPath = join(
      local,
      "cita-huellas-assistant",
      "live",
      "run-config.json",
    );
    const firstConfig = JSON.parse(await readFile(configPath, "utf8"));
    const master = Buffer.from(
      (await readFile(firstConfig.bookingCaseKeyPath, "utf8")).trim(),
      "base64",
    );
    const envelope = await new EncryptedJsonStore(master).read<{
      cases: BookingCase[];
    }>(firstConfig.bookingCaseUri);
    const keys = deriveProductionSubkeys(master);
    master.fill(0);
    const repository = new SqliteBookingCaseRepository(
      join(local, "cita-huellas-assistant", "state.sqlite"),
      keys.state,
    );
    await repository.importOrLoadContract(envelope.cases[0]!);
    repository.close();
    keys.state.fill(0);
    keys.receipt.fill(0);

    await writeFile(source, JSON.stringify({
      applicants: [{ ...applicant("A"), enabled: false }],
    }));
    await runPrepare(repositoryRoot, workspace, local, roaming);

    const secondConfig = JSON.parse(await readFile(configPath, "utf8"));
    expect(secondConfig.cases).toHaveLength(1);
    expect(secondConfig.cases[0].caseId).toBe(firstConfig.cases[0].caseId);
    expect(secondConfig.caseId).toBe(firstConfig.caseId);
  }, 20_000);

  it("uses a fingerprint-bound case id when an existing applicant's details change", async () => {
    const repositoryRoot = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-fingerprint-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const source = join(workspace, "applicant.local.json");
    await mkdir(workspace, { recursive: true });
    const original = applicant("A");
    await writeFile(source, JSON.stringify({ applicants: [original] }));
    await runPrepare(repositoryRoot, workspace, local, roaming);

    const configPath = join(
      local,
      "cita-huellas-assistant",
      "live",
      "run-config.json",
    );
    const firstConfig = JSON.parse(await readFile(configPath, "utf8"));
    const master = Buffer.from(
      (await readFile(firstConfig.bookingCaseKeyPath, "utf8")).trim(),
      "base64",
    );
    const firstEnvelope = await new EncryptedJsonStore(master).read<{
      cases: BookingCase[];
    }>(firstConfig.bookingCaseUri);
    const keys = deriveProductionSubkeys(master);
    const repository = new SqliteBookingCaseRepository(
      join(local, "cita-huellas-assistant", "state.sqlite"),
      keys.state,
    );
    await repository.importOrLoadContract(firstEnvelope.cases[0]!);
    repository.close();

    const changed = {
      ...original,
      fullName: "CHANGED PERSON A",
      email: "changed-a@example.test",
    };
    await writeFile(source, JSON.stringify({ applicants: [changed] }));
    await runPrepare(repositoryRoot, workspace, local, roaming);

    const secondConfig = JSON.parse(await readFile(configPath, "utf8"));
    const changedFingerprint = applicantCaseFingerprint(changed);
    expect(secondConfig.cases).toHaveLength(1);
    expect(secondConfig.cases[0].applicantFingerprint).toBe(changedFingerprint);
    expect(secondConfig.cases[0].caseId).not.toBe(firstConfig.cases[0].caseId);
    expect(secondConfig.cases[0].caseId).toContain(
      changedFingerprint.replace(/^sha256:/, "").slice(0, 16),
    );
    const secondEnvelope = await new EncryptedJsonStore(master).read<{
      cases: BookingCase[];
    }>(secondConfig.bookingCaseUri);
    expect(secondEnvelope.cases[0]!.caseId).toBe(secondConfig.cases[0].caseId);
    master.fill(0);
    keys.state.fill(0);
    keys.receipt.fill(0);
  }, 20_000);

  it("renews only an expired durable authorization when prepare is explicitly run", async () => {
    const repositoryRoot = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-renew-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const source = join(workspace, "applicant.local.json");
    await mkdir(workspace, { recursive: true });
    await writeFile(source, JSON.stringify({ applicants: [applicant("A")] }));
    await runPrepare(repositoryRoot, workspace, local, roaming);

    const configPath = join(
      local,
      "cita-huellas-assistant",
      "live",
      "run-config.json",
    );
    const firstConfig = JSON.parse(await readFile(configPath, "utf8"));
    const master = Buffer.from(
      (await readFile(firstConfig.bookingCaseKeyPath, "utf8")).trim(),
      "base64",
    );
    const firstEnvelope = await new EncryptedJsonStore(master).read<{
      cases: BookingCase[];
    }>(firstConfig.bookingCaseUri);
    const expired = structuredClone(firstEnvelope.cases[0]!);
    expired.authorizationRecord!.issuedAt = "2020-01-01T00:00:00.000Z";
    expired.authorizationRecord!.expiresAt = "2020-01-02T00:00:00.000Z";
    const expiredAuthorizationId = expired.authorizationRecord!.authorizationId;
    const keys = deriveProductionSubkeys(master);
    const statePath = join(local, "cita-huellas-assistant", "state.sqlite");
    const repository = new SqliteBookingCaseRepository(statePath, keys.state);
    await repository.importOrLoadContract(expired);
    repository.close();

    await runPrepare(repositoryRoot, workspace, local, roaming);

    const restarted = new SqliteBookingCaseRepository(statePath, keys.state);
    const renewed = (await restarted.get(expired.caseId))!;
    restarted.close();
    expect(new AuthorizationVerifier().verify(renewed, new Date())).toEqual({ valid: true });
    expect(renewed.authorizationRecord!.authorizationId).not.toBe(expiredAuthorizationId);
    expect(renewed.revision).toBe(expired.revision + 1);
    expect(renewed.status).toBe(expired.status);

    const secondConfig = JSON.parse(await readFile(configPath, "utf8"));
    const secondEnvelope = await new EncryptedJsonStore(master).read<{
      cases: BookingCase[];
    }>(secondConfig.bookingCaseUri);
    expect(secondEnvelope.cases[0]).toEqual(renewed);
    master.fill(0);
    keys.state.fill(0);
    keys.receipt.fill(0);
  }, 20_000);
});

async function runPrepare(
  repositoryRoot: string,
  workspace: string,
  local: string,
  roaming: string,
): Promise<void> {
  await run(
    process.execPath,
    [
      resolve(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs"),
      resolve(repositoryRoot, "scripts", "prepare-live-case.ts"),
    ],
    {
      cwd: workspace,
      env: { ...process.env, LOCALAPPDATA: local, APPDATA: roaming },
    },
  );
  await expect(readFile(
    join(local, "cita-huellas", "data", "applicants.enc.json"),
    "utf8",
  )).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(
    join(roaming, "cita-huellas", "keys", "applicants.key"),
    "utf8",
  )).rejects.toMatchObject({ code: "ENOENT" });
}

function applicant(id: string) {
  return {
    id,
    enabled: true,
    fullName: `PERSON ${id}`,
    documentType: "NIE",
    documentNumber: `X000000${id}`,
    email: `${id.toLowerCase()}@example.test`,
    phone: "000000000",
    nationality: "ESPAÑA",
    province: "Asturias",
    procedure: "toma_huellas",
  };
}
