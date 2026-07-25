import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { ApplicantStatusStore, EncryptedJsonStore } from "../../src/security/index.js";

describe("ApplicantStatusStore", () => {
  it("serializes simultaneous confirmations and synchronizes the encrypted vault", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "cita-status-workspace-"));
    const privateRoot = await mkdtemp(join(tmpdir(), "cita-status-private-"));
    const source = join(workspace, "applicant.local.json");
    const destination = join(privateRoot, "applicants.enc.json");
    const keyPath = join(privateRoot, "applicants.key");
    const key = randomBytes(32);
    await writeFile(keyPath, key.toString("base64"));
    await writeFile(source, JSON.stringify({ applicants: [applicant("A"), applicant("B")] }));
    const store = new ApplicantStatusStore({
      workspaceRoot: workspace,
      source,
      encryptedDestination: destination,
      keyPath,
    });
    await Promise.all([store.disable("A"), store.disable("B")]);
    const local = JSON.parse(await readFile(source, "utf8"));
    expect(local.applicants.map(({ enabled }: { enabled: boolean }) => enabled))
      .toEqual([false, false]);
    const encrypted = await new EncryptedJsonStore(key).read<{
      applicants: Array<{ enabled: boolean }>;
    }>(pathToFileURL(destination).href);
    expect(encrypted.applicants.map(({ enabled }) => enabled)).toEqual([false, false]);
  });

  it("reconciles an interrupted encrypted-first disable transaction on startup", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "cita-status-fault-workspace-"));
    const privateRoot = await mkdtemp(join(tmpdir(), "cita-status-fault-private-"));
    const source = join(workspace, "applicant.local.json");
    const destination = join(privateRoot, "applicants.enc.json");
    const keyPath = join(privateRoot, "applicants.key");
    const key = randomBytes(32);
    await writeFile(keyPath, key.toString("base64"));
    await writeFile(source, JSON.stringify({ applicants: [applicant("A")] }));
    const options = {
      workspaceRoot: workspace,
      source,
      encryptedDestination: destination,
      keyPath,
    };
    await new ApplicantStatusStore(options).reconcile();

    let injected = false;
    const interrupted = new ApplicantStatusStore({
      ...options,
      transactionHook: (phase) => {
        if (phase === "VAULT_WRITTEN" && !injected) {
          injected = true;
          throw new Error("INJECTED_PROCESS_STOP");
        }
      },
    });
    await expect(interrupted.disable("A")).rejects.toThrow("INJECTED_PROCESS_STOP");
    expect(JSON.parse(await readFile(source, "utf8")).applicants[0].enabled).toBe(true);
    expect((await readVault(destination, key)).applicants[0]!.enabled).toBe(false);

    await new ApplicantStatusStore(options).reconcile();

    expect(JSON.parse(await readFile(source, "utf8")).applicants[0].enabled).toBe(false);
    expect((await readVault(destination, key)).applicants[0]!.enabled).toBe(false);
  });

  it("repairs a legacy plaintext-first split when no transaction journal exists", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "cita-status-legacy-workspace-"));
    const privateRoot = await mkdtemp(join(tmpdir(), "cita-status-legacy-private-"));
    const source = join(workspace, "applicant.local.json");
    const destination = join(privateRoot, "applicants.enc.json");
    const keyPath = join(privateRoot, "applicants.key");
    const key = randomBytes(32);
    await writeFile(keyPath, key.toString("base64"));
    await writeFile(source, JSON.stringify({ applicants: [applicant("A")] }));
    const options = {
      workspaceRoot: workspace,
      source,
      encryptedDestination: destination,
      keyPath,
    };
    await new ApplicantStatusStore(options).reconcile();
    await writeFile(source, JSON.stringify({
      applicants: [{ ...applicant("A"), enabled: false }],
    }));

    await new ApplicantStatusStore(options).reconcile();

    expect((await readVault(destination, key)).applicants[0]!.enabled).toBe(false);
  });
});

async function readVault(destination: string, key: Buffer) {
  return new EncryptedJsonStore(key).read<{
    applicants: Array<{ enabled: boolean }>;
  }>(pathToFileURL(destination).href);
}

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
