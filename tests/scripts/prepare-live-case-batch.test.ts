import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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
  prepareEncryptedApplicantVault,
} from "../../src/security/index.js";
import { SqliteBookingCaseRepository } from "../../src/storage/index.js";

const run = promisify(execFile);

describe("prepare-live-case batch config", () => {
  it("prepares one independent case and interaction file per enabled applicant", async () => {
    const workspace = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-prepare-"));
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const source = join(root, "applicants.json");
    await writeFile(source, JSON.stringify({
      applicants: [applicant("A"), applicant("B"), applicant("C")],
    }));
    await prepareEncryptedApplicantVault({
      workspaceRoot: workspace,
      source,
      destination: join(local, "cita-huellas", "data", "applicants.enc.json"),
      keyPath: join(roaming, "cita-huellas", "keys", "applicants.key"),
      keyFactory: () => randomBytes(32),
    });

    await run(
      process.execPath,
      [
        resolve(workspace, "node_modules", "tsx", "dist", "cli.mjs"),
        resolve(workspace, "scripts", "prepare-live-case.ts"),
      ],
      {
        cwd: workspace,
        env: { ...process.env, LOCALAPPDATA: local, APPDATA: roaming },
      },
    );

    const config = JSON.parse(await readFile(
      join(local, "cita-huellas-assistant", "live", "run-config.json"),
      "utf8",
    ));
    expect(config.schemaVersion).toBe(2);
    expect(config.cases).toHaveLength(3);
    expect(config.cases.map(
      ({ applicantFingerprint }: { applicantFingerprint: string }) => applicantFingerprint,
    )).toEqual([
      applicantCaseFingerprint(applicant("A")),
      applicantCaseFingerprint(applicant("B")),
      applicantCaseFingerprint(applicant("C")),
    ]);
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
  }, 20_000);

  it("keeps a durable disabled case available for receipt and cancellation work", async () => {
    const workspace = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-preserve-"));
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const source = join(root, "applicants.json");
    await writeFile(source, JSON.stringify({ applicants: [applicant("A")] }));
    const vaultOptions = {
      workspaceRoot: workspace,
      source,
      destination: join(local, "cita-huellas", "data", "applicants.enc.json"),
      keyPath: join(roaming, "cita-huellas", "keys", "applicants.key"),
      keyFactory: () => randomBytes(32),
    };
    await prepareEncryptedApplicantVault(vaultOptions);
    await runPrepare(workspace, local, roaming);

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
    await prepareEncryptedApplicantVault(vaultOptions);
    await runPrepare(workspace, local, roaming);

    const secondConfig = JSON.parse(await readFile(configPath, "utf8"));
    expect(secondConfig.cases).toHaveLength(1);
    expect(secondConfig.cases[0].caseId).toBe(firstConfig.cases[0].caseId);
    expect(secondConfig.caseId).toBe(firstConfig.caseId);
  }, 20_000);

  it("renews only an expired durable authorization when prepare is explicitly run", async () => {
    const workspace = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-renew-"));
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const source = join(root, "applicants.json");
    await writeFile(source, JSON.stringify({ applicants: [applicant("A")] }));
    await prepareEncryptedApplicantVault({
      workspaceRoot: workspace,
      source,
      destination: join(local, "cita-huellas", "data", "applicants.enc.json"),
      keyPath: join(roaming, "cita-huellas", "keys", "applicants.key"),
      keyFactory: () => randomBytes(32),
    });
    await runPrepare(workspace, local, roaming);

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

    await runPrepare(workspace, local, roaming);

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
  workspace: string,
  local: string,
  roaming: string,
): Promise<void> {
  await run(
    process.execPath,
    [
      resolve(workspace, "node_modules", "tsx", "dist", "cli.mjs"),
      resolve(workspace, "scripts", "prepare-live-case.ts"),
    ],
    {
      cwd: workspace,
      env: { ...process.env, LOCALAPPDATA: local, APPDATA: roaming },
    },
  );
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
