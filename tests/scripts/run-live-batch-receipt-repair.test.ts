import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  deriveProductionSubkeys,
} from "../../src/app/index.js";
import { resolveProcedureChoice } from "../../src/config/procedure-options.js";
import { resolveOpaqueReceiptDestination } from "../../src/app/default-live-site.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
  createAuthorizationRecord,
  createBookingCase,
  recordAppointmentConfirmation,
} from "../../src/domain/index.js";
import { SqliteLeaseRepository } from "../../src/lease/index.js";
import {
  ReceiptRecoveryTask,
  SqliteReceiptTaskStore,
  VerifiedPdfExporter,
  renderHtmlReceiptToPdf,
} from "../../src/receipt/index.js";
import {
  EncryptedJsonStore,
  applicantCaseFingerprint,
  applicantReference,
  intentFingerprint,
  type LocalApplicant,
} from "../../src/security/index.js";
import { SqliteBookingCaseRepository } from "../../src/storage/index.js";

const run = promisify(execFile);

describe("run-live-batch receipt repair", () => {
  it.each([
    { initiallyEnabled: false, schemaVersion: 2, label: "disabled applicant" },
    { initiallyEnabled: true, schemaVersion: 2, label: "confirmed enabled applicant" },
    { initiallyEnabled: false, schemaVersion: 1, label: "legacy disabled applicant" },
    {
      initiallyEnabled: true,
      schemaVersion: 2,
      label: "deleted applicant",
      afterSetup: "DELETE" as const,
    },
    {
      initiallyEnabled: true,
      schemaVersion: 2,
      label: "same-id replacement",
      afterSetup: "REPLACE" as const,
    },
  ])("restores $label PDF without disabling the wrong applicant", async ({
    initiallyEnabled,
    schemaVersion,
    afterSetup,
  }) => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-receipt-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const liveDirectory = join(local, "cita-huellas-assistant", "live");
    const keyDirectory = join(roaming, "cita-huellas-assistant", "keys");
    const stateDatabase = join(
      local,
      "cita-huellas-assistant",
      "state.sqlite",
    );
    await mkdir(workspace, { recursive: true });
    await mkdir(liveDirectory, { recursive: true });
    await mkdir(keyDirectory, { recursive: true });

    const applicant: LocalApplicant = {
      id: "A",
      enabled: initiallyEnabled,
      fullName: "TEST PERSON",
      documentType: "NIE",
      documentNumber: "X0000000A",
      email: "person@example.test",
      phone: "000000000",
      nationality: "China",
      province: "Asturias",
      procedure: "toma_huellas",
    };
    await writeFile(
      join(workspace, "applicant.local.json"),
      JSON.stringify({ applicants: [applicant] }),
    );

    const now = Date.now();
    const caseId = "asturias-A-receipt-test";
    const locator = "X76DF4ES";
    const masterKey = randomBytes(32);
    const bookingCaseKeyPath = join(keyDirectory, "booking-case.key");
    await writeFile(bookingCaseKeyPath, masterKey.toString("base64"));
    const keys = deriveProductionSubkeys(masterKey);
    const cases = new SqliteBookingCaseRepository(stateDatabase, keys.state);
    const leases = new SqliteLeaseRepository(stateDatabase);
    const initial = createBookingCase({
      caseId,
      documentType: applicant.documentType,
      documentNumber: applicant.documentNumber,
      fullName: applicant.fullName,
      nationality: applicant.nationality,
      phone: applicant.phone,
      email: applicant.email,
      provincePreference: applicant.province,
      procedure: resolveProcedureChoice(applicant.procedure),
      acceptableOffices: [],
      acceptableDates: [],
      acceptableTimeRanges: [],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord: null,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      now: new Date(now).toISOString(),
    });
    initial.authorizationRecord = createAuthorizationRecord({
      schemaVersion: "1",
      authorizationId: "receipt-repair-authorization",
      bookingCaseId: caseId,
      applicantRef: applicantReference(initial),
      operation: AppointmentIntent.CREATE_NEW,
      intentFingerprint: intentFingerprint(initial),
      allowWebsiteNavigation: true,
      allowFinalSubmit: true,
      issuedAt: new Date(now - 1_000).toISOString(),
      expiresAt: new Date(now + 30 * 24 * 60 * 60_000).toISOString(),
      revokedAt: null,
    });
    await cases.importOrLoadContract(initial);
    const lease = await leases.acquire({
      bookingCaseId: caseId,
      runId: "seed-run",
      workerId: "seed-worker",
      now: now + 1,
      ttlMs: 60_000,
    });
    const submitted = await cases.reserveFinalSubmit(
      caseId,
      lease,
      new Date(now + 2).toISOString(),
      now + 2,
    );
    const confirmed = recordAppointmentConfirmation(submitted, {
      confirmationId: locator,
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: new Date(now + 3).toISOString(),
      appointmentAt: null,
    });
    await cases.save(confirmed, submitted.revision, lease, now + 3);
    await leases.release(lease, now + 4);

    const outputDirectory = join(workspace, "output", "pdf");
    const exporter = new VerifiedPdfExporter(outputDirectory);
    const receiptStore = new SqliteReceiptTaskStore(
      stateDatabase,
      keys.receipt,
      { bookingStateEncryptionKey: keys.state },
    );
    const encryptedReceiptStore = new EncryptedJsonStore(keys.receipt);
    const sourcePdf = await renderHtmlReceiptToPdf(Buffer.from(
      `<!doctype html><html><body>Justificante ${applicant.fullName} ${locator}</body></html>`,
    ));
    const recovery = new ReceiptRecoveryTask({
      store: receiptStore,
      downloader: async () => sourcePdf,
      encryptedStore: encryptedReceiptStore,
      destinationFor: (storedCaseId, storedLocator) =>
        resolveOpaqueReceiptDestination(
          join(local, "cita-huellas-assistant", "receipts"),
          storedCaseId,
          storedLocator,
        ),
      expectedReceiptFor: async () => ({
        locator,
        fullName: applicant.fullName,
      }),
      publishVerifiedReceipt: (receipt) => exporter.publishWithEvidence({
        ...receipt,
        fullName: applicant.fullName,
      }),
      workspaceRoot: workspace,
      updateConfirmationStatus: (update) =>
        receiptStore.persistBookingCaseReceipt({
          fence: update.fence,
          status: update.status,
          receiptRef: update.receiptRef,
          publishedPdfSha256: update.publishedPdfSha256,
          publishedPdfByteLength: update.publishedPdfByteLength,
          updatedAt: update.updatedAt,
          now: Date.parse(update.updatedAt),
        }),
      taskRunIdFactory: () => "receipt-seed-run",
      workerIdFactory: () => "receipt-seed-worker",
      clock: () => new Date(now + 5),
    });
    await expect(recovery.run({
      caseId,
      locator,
      receiptStatus: ReceiptStatus.PENDING,
    })).resolves.toMatchObject({ status: ReceiptStatus.SAVED });
    receiptStore.close();

    const stored = await cases.get(caseId);
    expect(stored?.receipt.receiptRef).not.toBeNull();
    const publicPdfPath = join(
      outputDirectory,
      "cita-test-person-x76df4es.pdf",
    );
    await rm(publicPdfPath);

    const bookingCasePath = join(liveDirectory, "cases.enc.json");
    await new EncryptedJsonStore(masterKey).write(
      pathToFileURL(bookingCasePath).href,
      { cases: [stored] },
    );
    const interactionEventUri = pathToFileURL(
      join(liveDirectory, "interaction-events", "case-a.json"),
    ).href;
    await writeFile(
      join(liveDirectory, "run-config.json"),
      JSON.stringify(schemaVersion === 1
        ? {
            schemaVersion: 1,
            caseId,
            bookingCaseUri: pathToFileURL(bookingCasePath).href,
            bookingCaseKeyPath,
            interactionEventUri,
            interactionHmacKeyPath: join(keyDirectory, "interaction-hmac.key"),
          }
        : {
            schemaVersion: 2,
            caseId,
            cases: [{
              applicantId: applicant.id,
              applicantFingerprint: applicantCaseFingerprint(applicant),
              caseId,
              interactionEventUri,
            }],
            bookingCaseUri: pathToFileURL(bookingCasePath).href,
            bookingCaseKeyPath,
            interactionEventUri,
            interactionHmacKeyPath: join(keyDirectory, "interaction-hmac.key"),
          }),
    );
    cases.close();
    leases.close();
    keys.state.fill(0);
    keys.receipt.fill(0);
    masterKey.fill(0);

    const replacement: LocalApplicant = {
      ...applicant,
      enabled: true,
      fullName: "REPLACEMENT PERSON",
      documentNumber: "X0000000B",
      email: "replacement@example.test",
    };
    if (afterSetup === "DELETE") {
      await writeFile(
        join(workspace, "applicant.local.json"),
        JSON.stringify({ applicants: [] }),
      );
    } else if (afterSetup === "REPLACE") {
      await writeFile(
        join(workspace, "applicant.local.json"),
        JSON.stringify({ applicants: [replacement] }),
      );
      await writeFile(join(workspace, "network.local.json"), JSON.stringify({
        networkMode: "proxy-only",
        proxyFile: "proxies.local.txt",
        threads: 1,
        routeCooldownSeconds: 300,
        cycleDelaySeconds: 300,
      }));
      await writeFile(join(workspace, "proxies.local.txt"), "");
    }

    const execution = run(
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
        },
      },
    );
    if (afterSetup === "REPLACE") {
      await expect(execution).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          "\"phase\":\"BATCH_FAILED\",\"reason\":\"LIVE_NETWORK_ROUTE_REQUIRED\"",
        ),
      });
    } else {
      const result = await execution;
      expect(JSON.parse(result.stdout.trim())).toMatchObject({
        phase: "BATCH_COMPLETE",
        remainingCount: 0,
      });
    }
    const repaired = await readFile(publicPdfPath);
    expect(repaired.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    await expect(new VerifiedPdfExporter(outputDirectory).inspect({
      caseId,
      fullName: applicant.fullName,
      locator,
      expectedUri: pathToFileURL(publicPdfPath).href,
    })).resolves.toMatchObject({
      uri: pathToFileURL(publicPdfPath).href,
    });
    const verificationMasterKey = Buffer.from(
      (await readFile(bookingCaseKeyPath, "utf8")).trim(),
      "base64",
    );
    const verificationKeys = deriveProductionSubkeys(verificationMasterKey);
    const verificationCases = new SqliteBookingCaseRepository(
      stateDatabase,
      verificationKeys.state,
    );
    try {
      await expect(verificationCases.get(caseId)).resolves.toMatchObject({
        status: BookingCaseStatus.CONFIRMED,
        submission: {
          count: 1,
          dispatchedByRunId: "seed-run",
        },
        confirmation: {
          confirmationId: locator,
        },
      });
    } finally {
      verificationCases.close();
      verificationKeys.state.fill(0);
      verificationKeys.receipt.fill(0);
      verificationMasterKey.fill(0);
    }
    const updatedApplicants = JSON.parse(
      await readFile(join(workspace, "applicant.local.json"), "utf8"),
    ) as { applicants: LocalApplicant[] };
    if (afterSetup === "DELETE") {
      expect(updatedApplicants.applicants).toEqual([]);
    } else if (afterSetup === "REPLACE") {
      expect(updatedApplicants.applicants).toEqual([replacement]);
    } else {
      expect(updatedApplicants.applicants[0]?.enabled).toBe(false);
    }
  }, 30_000);
});
