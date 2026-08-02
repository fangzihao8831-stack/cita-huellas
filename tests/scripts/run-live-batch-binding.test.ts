import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { deriveProductionSubkeys } from "../../src/app/index.js";
import {
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
  type BookingCase,
} from "../../src/domain/index.js";
import {
  EncryptedJsonStore,
  applicantCaseFingerprint,
  type LocalApplicant,
} from "../../src/security/index.js";
import { SqliteBookingCaseRepository } from "../../src/storage/index.js";

const run = promisify(execFile);

describe("run-live-batch applicant binding", () => {
  it("automatically prepares the current applicant when run-config does not exist", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-binding-new-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    await prepareNoRouteWorkspace(workspace, CURRENT_APPLICANT);

    const configPath = liveConfigPath(local);
    await expect(readFile(configPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    await expectNoRouteFailure(runBatch(repository, workspace, local, roaming));

    await expectCurrentBinding(configPath, CURRENT_APPLICANT);
  }, 20_000);

  it("rebuilds a stale config from the current applicant before running", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-binding-stale-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    await prepareNoRouteWorkspace(workspace, CURRENT_APPLICANT);

    const configPath = liveConfigPath(local);
    await mkdir(resolve(configPath, ".."), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 2,
      caseId: "stale-case",
      cases: [{
        applicantId: CURRENT_APPLICANT.id,
        applicantFingerprint: `sha256:${"0".repeat(64)}`,
        caseId: "stale-case",
        interactionEventUri: "file:///stale-interaction",
      }],
      bookingCaseUri: "file:///stale-cases",
      bookingCaseKeyPath: join(root, "missing-stale.key"),
      interactionEventUri: "file:///stale-interaction",
      interactionHmacKeyPath: join(root, "missing-stale-hmac.key"),
    }));

    await expectNoRouteFailure(runBatch(repository, workspace, local, roaming));

    const config = await expectCurrentBinding(configPath, CURRENT_APPLICANT);
    expect(config.caseId).not.toBe("stale-case");
    expect(config.bookingCaseUri).not.toBe("file:///stale-cases");
  }, 20_000);

  it("queues one multi-target applicant once instead of treating targets as applicants", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-binding-targets-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const targeted: LocalApplicant = {
      ...CURRENT_APPLICANT,
      targets: [
        { province: "Soria", offices: ["OFICINA 1"] },
        { province: "Burgos", offices: ["ANY"] },
      ],
    };
    await prepareNoRouteWorkspace(workspace, targeted);

    await expectNoRouteFailure(runBatch(repository, workspace, local, roaming));

    const config = JSON.parse(await readFile(liveConfigPath(local), "utf8"));
    expect(config.cases).toHaveLength(2);
    expect(config.cases.map(({ targetIndex }: { targetIndex: number }) => targetIndex))
      .toEqual([0, 1]);
  }, 20_000);

  it("drops a deleted applicant and adds the replacement on the next start", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-binding-replace-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    await prepareNoRouteWorkspace(workspace, CURRENT_APPLICANT);

    await expectNoRouteFailure(runBatch(repository, workspace, local, roaming));
    await expectCurrentBinding(liveConfigPath(local), CURRENT_APPLICANT);

    await writeFile(
      join(workspace, "applicant.local.json"),
      JSON.stringify({ applicants: [REPLACEMENT_APPLICANT] }),
    );
    await expectNoRouteFailure(runBatch(repository, workspace, local, roaming));

    const config = await expectCurrentBinding(
      liveConfigPath(local),
      REPLACEMENT_APPLICANT,
    );
    expect(config.caseId).not.toContain(CURRENT_APPLICANT.id);
  }, 20_000);

  it("prepares only the frozen first N enabled applicants", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-binding-limit-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    await mkdir(workspace, { recursive: true });
    await writeFile(
      join(workspace, "applicant.local.json"),
      JSON.stringify({
        applicants: [
          CURRENT_APPLICANT,
          {
            ...REPLACEMENT_APPLICANT,
            email: "not-an-email",
          },
        ],
      }),
    );
    await writeFile(join(workspace, "network.local.json"), JSON.stringify({
      networkMode: "proxy-only",
      proxyFile: "proxies.local.txt",
      threads: 1,
      routeCooldownSeconds: 60,
      cycleDelaySeconds: 1,
    }));
    await writeFile(join(workspace, "proxies.local.txt"), "");

    await expectNoRouteFailure(runBatch(
      repository,
      workspace,
      local,
      roaming,
      { CITA_CASE_LIMIT: "1" },
    ));

    await expectCurrentBinding(liveConfigPath(local), CURRENT_APPLICANT);
  }, 20_000);

  it("does not auto-repair or consult an already-confirmed case during default start", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-no-confirmed-repair-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    await prepareNoRouteWorkspace(workspace, CURRENT_APPLICANT);
    await expectNoRouteFailure(runBatch(repository, workspace, local, roaming));

    const config = JSON.parse(
      await readFile(liveConfigPath(local), "utf8"),
    );
    const bookingKey = Buffer.from(
      (await readFile(config.bookingCaseKeyPath, "utf8")).trim(),
      "base64",
    );
    const envelope = await new EncryptedJsonStore(bookingKey).read<{
      readonly cases: readonly BookingCase[];
    }>(config.bookingCaseUri);
    const confirmed = structuredClone(envelope.cases[0]!);
    confirmed.status = BookingCaseStatus.CONFIRMED;
    confirmed.submission = {
      count: 1,
      dispatchedAt: "2026-07-30T10:00:00.000Z",
      dispatchedByRunId: "run-already-confirmed",
    };
    confirmed.confirmation = {
      confirmationId: "CONFIRMED-WITHOUT-RECEIPT",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-30T10:00:01.000Z",
      appointmentAt: null,
    };
    confirmed.receipt = {
      status: ReceiptStatus.RETRY_REQUIRED,
      receiptRef: null,
      updatedAt: "2026-07-30T10:00:02.000Z",
    };
    const keys = deriveProductionSubkeys(bookingKey);
    const state = new SqliteBookingCaseRepository(
      join(local, "cita-huellas-assistant", "state.sqlite"),
      keys.state,
    );
    try {
      await state.importOrLoadContract(confirmed);
    } finally {
      state.close();
      keys.state.fill(0);
      keys.receipt.fill(0);
      bookingKey.fill(0);
    }

    await expectNoRouteFailure(runBatch(repository, workspace, local, roaming));
  }, 20_000);
});

const CURRENT_APPLICANT: LocalApplicant = {
  id: "A",
  enabled: true,
  fullName: "CURRENT PERSON",
  documentType: "NIE",
  documentNumber: "X0000000A",
  email: "current@example.test",
  phone: "000000000",
  nationality: "China",
  province: "Asturias",
  procedure: "toma_huellas",
};

const REPLACEMENT_APPLICANT: LocalApplicant = {
  ...CURRENT_APPLICANT,
  id: "B",
  fullName: "REPLACEMENT PERSON",
  documentNumber: "X0000000B",
  email: "replacement@example.test",
  province: "Madrid",
};

async function prepareNoRouteWorkspace(
  workspace: string,
  applicant: LocalApplicant,
): Promise<void> {
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(workspace, "applicant.local.json"),
    JSON.stringify({ applicants: [applicant] }),
  );
  await writeFile(join(workspace, "network.local.json"), JSON.stringify({
    networkMode: "proxy-only",
    proxyFile: "proxies.local.txt",
    threads: 1,
    routeCooldownSeconds: 60,
    cycleDelaySeconds: 1,
  }));
  await writeFile(join(workspace, "proxies.local.txt"), "");
}

async function runBatch(
  repository: string,
  workspace: string,
  local: string,
  roaming: string,
  environment: Readonly<Record<string, string>> = {},
) {
  return run(
    process.execPath,
    [
      resolve(repository, "node_modules", "tsx", "dist", "cli.mjs"),
      resolve(repository, "scripts", "run-live-batch.ts"),
    ],
    {
      cwd: workspace,
      env: {
        ...process.env,
        LOCALAPPDATA: local,
        APPDATA: roaming,
        DISCORD_NOTIFICATIONS_ENABLED: "0",
        ...environment,
      },
    },
  );
}

function liveConfigPath(local: string): string {
  return join(
    local,
    "cita-huellas-assistant",
    "live",
    "run-config.json",
  );
}

async function expectNoRouteFailure(
  execution: ReturnType<typeof runBatch>,
): Promise<void> {
  await expect(execution).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining(
      "\"phase\":\"BATCH_FAILED\",\"reason\":\"LIVE_NETWORK_ROUTE_REQUIRED\"",
    ),
  });
}

async function expectCurrentBinding(
  configPath: string,
  applicant: LocalApplicant,
): Promise<{
  readonly caseId: string;
  readonly bookingCaseUri: string;
}> {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const fingerprint = applicantCaseFingerprint(applicant);
  expect(config.schemaVersion).toBe(2);
  expect(config.cases).toHaveLength(1);
  expect(config.cases[0]).toMatchObject({
    applicantId: applicant.id,
    applicantFingerprint: fingerprint,
  });
  expect(config.caseId).toBe(config.cases[0].caseId);

  const key = Buffer.from(
    (await readFile(config.bookingCaseKeyPath, "utf8")).trim(),
    "base64",
  );
  try {
    const envelope = await new EncryptedJsonStore(key).read<{
      readonly cases: readonly BookingCase[];
    }>(config.bookingCaseUri);
    expect(envelope.cases).toHaveLength(1);
    expect(envelope.cases[0]).toMatchObject({
      caseId: config.cases[0].caseId,
      fullName: applicant.fullName,
      documentNumber: applicant.documentNumber,
      email: applicant.email,
      phone: applicant.phone,
      nationality: applicant.nationality,
      provincePreference: applicant.province,
    });
  } finally {
    key.fill(0);
  }
  return config;
}
