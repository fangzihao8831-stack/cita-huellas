import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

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
  ReceiptConfigurationError,
  ReceiptLeaseConflictError,
  ReceiptLeaseLostError,
  ReceiptRecoveryTask,
  SqliteReceiptTaskStore,
  renderHtmlReceiptToPdf,
  type ReceiptArtifactEnvelope,
} from "../../src/receipt/index.js";
import {
  applicantReference,
  intentFingerprint,
} from "../../src/security/authorization-verifier.js";
import { EncryptedJsonStore } from "../../src/security/encrypted-json-store.js";
import { SqliteBookingCaseRepository } from "../../src/storage/index.js";
import { SqliteDiscordOutbox } from "../../src/notifications/index.js";

const PDF = await renderHtmlReceiptToPdf(Buffer.from(
  "<!doctype html><html><body>Receipt PRIVATE-LOCATOR</body></html>",
));
const WRONG_APPOINTMENT_PDF = await renderHtmlReceiptToPdf(Buffer.from(
  "<!doctype html><html><body>Receipt OTHER-LOCATOR</body></html>",
));
const LOCATOR_ERROR_PDF = await renderHtmlReceiptToPdf(Buffer.from(
  "<!doctype html><html><body><h1>Session expired</h1><p>Request PRIVATE-LOCATOR failed</p></body></html>",
));

async function paths() {
  const base = await mkdtemp(join(tmpdir(), "cita-receipt-durable-"));
  const workspace = join(base, "workspace");
  const vault = join(base, "external-vault");
  await mkdir(workspace, { recursive: true });
  await mkdir(vault, { recursive: true });
  return {
    workspace,
    vault,
    database: join(vault, "receipt-tasks.sqlite"),
    destination: join(vault, "receipt.enc.json"),
  };
}

function input(status: ReceiptStatus = ReceiptStatus.PENDING) {
  return {
    caseId: "PRIVATE-CASE",
    locator: "PRIVATE-LOCATOR",
    receiptStatus: status,
  } as const;
}

function idFactory(prefix: string) {
  let sequence = 0;
  return () => `${prefix}-${++sequence}`;
}

async function seedConfirmedBookingCase(input: {
  readonly database: string;
  readonly encryptionKey: Buffer;
  readonly caseId: string;
  readonly locator: string;
  readonly now: number;
  readonly submitted?: boolean;
}) {
  const cases = new SqliteBookingCaseRepository(input.database, input.encryptionKey);
  const leases = new SqliteLeaseRepository(input.database);
  const initial = createBookingCase({
    caseId: input.caseId,
    documentType: "NIE",
    documentNumber: "TEST-DOCUMENT",
    fullName: "TEST PERSON",
    nationality: "ES",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "TOMA DE HUELLAS",
    acceptableOffices: [],
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: new Date(input.now).toISOString(),
  });
  if (input.submitted === true) {
    initial.authorizationRecord = createAuthorizationRecord({
      schemaVersion: "1",
      authorizationId: "seed-authorization",
      bookingCaseId: input.caseId,
      applicantRef: applicantReference(initial),
      operation: AppointmentIntent.CREATE_NEW,
      intentFingerprint: intentFingerprint(initial),
      allowWebsiteNavigation: true,
      allowFinalSubmit: true,
      issuedAt: new Date(input.now - 1_000).toISOString(),
      expiresAt: new Date(input.now + 60_000).toISOString(),
      revokedAt: null,
    });
  }
  await cases.importOrLoadContract(initial);
  const lease = await leases.acquire({
    bookingCaseId: initial.caseId,
    runId: "seed-case-run",
    workerId: "seed-case-worker",
    now: input.now,
    ttlMs: 60_000,
  });
  const submissionBase = input.submitted === true
    ? await cases.reserveFinalSubmit(
        initial.caseId,
        lease,
        new Date(input.now + 1).toISOString(),
        input.now + 1,
      )
    : initial;
  const recorded = recordAppointmentConfirmation(submissionBase, {
    confirmationId: input.locator,
    source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
    confirmedAt: new Date(input.now + 2).toISOString(),
    appointmentAt: null,
  });
  const stored = await cases.save(
    recorded,
    submissionBase.revision,
    lease,
    input.now + 2,
  );
  await leases.release(lease, input.now + 3);
  return { cases, leases, bookingCase: stored };
}

describe("SqliteReceiptTaskStore", () => {
  it("allows one receipt worker and fences the former worker after TTL takeover", async () => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    const task = await store.ensureTask({
      ...input(),
      destination: pathToFileURL(location.destination).href,
      now: 1_000,
    });
    const former = await store.acquire({
      taskId: task.taskId,
      taskRunId: "receipt-run-a",
      workerId: "receipt-worker-a",
      now: 1_000,
      ttlMs: 100,
    });

    await expect(
      store.acquire({
        taskId: task.taskId,
        taskRunId: "receipt-run-b",
        workerId: "receipt-worker-b",
        now: 1_099,
        ttlMs: 100,
      }),
    ).rejects.toBeInstanceOf(ReceiptLeaseConflictError);

    const takeover = await store.acquire({
      taskId: task.taskId,
      taskRunId: "receipt-run-b",
      workerId: "receipt-worker-b",
      now: 1_100,
      ttlMs: 100,
    });
    expect(takeover).toMatchObject({
      taskRunId: "receipt-run-b",
      workerId: "receipt-worker-b",
      leaseVersion: former.leaseVersion + 1,
    });
    await expect(
      store.markRetryRequired(former, 1_101),
    ).rejects.toBeInstanceOf(ReceiptLeaseLostError);
    await expect(store.markRetryRequired(takeover, 1_101)).resolves.toBeUndefined();
    store.close();
  });

  it("persists task state and monotonically increasing lease versions across restart", async () => {
    const location = await paths();
    const key = randomBytes(32);
    const first = new SqliteReceiptTaskStore(location.database, key);
    const task = await first.ensureTask({
      ...input(),
      destination: pathToFileURL(location.destination).href,
      now: 1_000,
    });
    const lease = await first.acquire({
      taskId: task.taskId,
      taskRunId: "receipt-run-a",
      workerId: "receipt-worker-a",
      now: 1_000,
      ttlMs: 100,
    });
    await first.markRetryRequired(lease, 1_001);
    first.close();

    const restarted = new SqliteReceiptTaskStore(location.database, key);
    expect(await restarted.getTask(task.taskId)).toMatchObject({
      taskId: task.taskId,
      status: ReceiptStatus.RETRY_REQUIRED,
    });
    const takeover = await restarted.acquire({
      taskId: task.taskId,
      taskRunId: "receipt-run-b",
      workerId: "receipt-worker-b",
      now: 1_100,
      ttlMs: 100,
    });
    expect(takeover.leaseVersion).toBe(2);
    restarted.close();
  });

  it("uses the active receipt-task fence to persist the matching confirmed case receipt without a booking lease", async () => {
    const location = await paths();
    const receiptKey = randomBytes(32);
    const stateKey = randomBytes(32);
    const caseId = "PRIVATE-CASE";
    const locator = "PRIVATE-LOCATOR";
    const seeded = await seedConfirmedBookingCase({
      database: location.database,
      encryptionKey: stateKey,
      caseId,
      locator,
      now: 1_000,
    });
    const store = new SqliteReceiptTaskStore(location.database, receiptKey, {
      bookingStateEncryptionKey: stateKey,
    });
    const task = await store.ensureTask({
      caseId,
      locator,
      receiptStatus: ReceiptStatus.PENDING,
      destination: pathToFileURL(location.destination).href,
      now: 1_003,
    });
    const receiptLease = await store.acquire({
      taskId: task.taskId,
      taskRunId: "receipt-run-1",
      workerId: "receipt-worker-1",
      now: 1_003,
      ttlMs: 60_000,
    });

    await store.persistBookingCaseReceipt({
      fence: receiptLease,
      status: ReceiptStatus.SAVED,
      receiptRef: pathToFileURL(location.destination).href,
      updatedAt: new Date(1_004).toISOString(),
      now: 1_004,
    });

    await expect(seeded.cases.get(caseId)).resolves.toMatchObject({
      status: BookingCaseStatus.CONFIRMED,
      receipt: {
        status: ReceiptStatus.SAVED,
        receiptRef: pathToFileURL(location.destination).href,
      },
      submission: seeded.bookingCase.submission,
      revision: seeded.bookingCase.revision + 1,
    });
    store.close();
    seeded.cases.close();
    seeded.leases.close();
  });

  it("requires a booking-state key and leaves the booking case unchanged for a stale receipt fence", async () => {
    const location = await paths();
    const receiptKey = randomBytes(32);
    const stateKey = randomBytes(32);
    const caseId = "PRIVATE-CASE";
    const locator = "PRIVATE-LOCATOR";
    const seeded = await seedConfirmedBookingCase({
      database: location.database,
      encryptionKey: stateKey,
      caseId,
      locator,
      now: 1_000,
    });
    const withoutStateKey = new SqliteReceiptTaskStore(location.database, receiptKey);
    const task = await withoutStateKey.ensureTask({
      caseId,
      locator,
      receiptStatus: ReceiptStatus.PENDING,
      destination: pathToFileURL(location.destination).href,
      now: 1_003,
    });
    const receiptLease = await withoutStateKey.acquire({
      taskId: task.taskId,
      taskRunId: "receipt-run-1",
      workerId: "receipt-worker-1",
      now: 1_003,
      ttlMs: 10,
    });

    await expect(withoutStateKey.persistBookingCaseReceipt({
      fence: receiptLease,
      status: ReceiptStatus.RETRY_REQUIRED,
      receiptRef: null,
      updatedAt: new Date(1_004).toISOString(),
      now: 1_004,
    })).rejects.toMatchObject({ name: "ReceiptBookingStateKeyUnavailableError" });
    withoutStateKey.close();

    const store = new SqliteReceiptTaskStore(location.database, receiptKey, {
      bookingStateEncryptionKey: stateKey,
    });
    await expect(store.persistBookingCaseReceipt({
      fence: receiptLease,
      status: ReceiptStatus.RETRY_REQUIRED,
      receiptRef: null,
      updatedAt: new Date(1_014).toISOString(),
      now: 1_014,
    })).rejects.toBeInstanceOf(ReceiptLeaseLostError);
    await expect(seeded.cases.get(caseId)).resolves.toMatchObject({
      receipt: { status: ReceiptStatus.PENDING, receiptRef: null },
      revision: seeded.bookingCase.revision,
    });
    store.close();
    seeded.cases.close();
    seeded.leases.close();
  });

  it("atomically queues only a newly submitted confirmation after verified PDF receipt persistence", async () => {
    const location = await paths();
    const receiptKey = randomBytes(32);
    const stateKey = randomBytes(32);
    const caseId = "PRIVATE-CASE";
    const locator = "PRIVATE-LOCATOR";
    const publicPdf = join(
      location.workspace,
      "output",
      "pdf",
      "cita-test-private-locator.pdf",
    );
    await mkdir(join(location.workspace, "output", "pdf"), { recursive: true });
    await writeFile(publicPdf, PDF);
    const seeded = await seedConfirmedBookingCase({
      database: location.database,
      encryptionKey: stateKey,
      caseId,
      locator,
      now: 1_000,
      submitted: true,
    });
    const store = new SqliteReceiptTaskStore(location.database, receiptKey, {
      bookingStateEncryptionKey: stateKey,
    });
    const task = await store.ensureTask({
      caseId,
      locator,
      receiptStatus: ReceiptStatus.PENDING,
      destination: pathToFileURL(location.destination).href,
      now: 1_003,
    });
    const receiptLease = await store.acquire({
      taskId: task.taskId,
      taskRunId: "receipt-run-1",
      workerId: "receipt-worker-1",
      now: 1_003,
      ttlMs: 60_000,
    });
    const sourceReceipt = Buffer.from(
      "<html><body>verified source receipt</body></html>",
      "utf8",
    );
    await store.recordExistingVerifiedArtifact(receiptLease, 1_004, {
      sha256: `sha256:${createHash("sha256").update(sourceReceipt).digest("hex")}`,
      byteLength: sourceReceipt.length,
    });
    await store.persistBookingCaseReceipt({
      fence: receiptLease,
      status: ReceiptStatus.SAVED,
      receiptRef: pathToFileURL(publicPdf).href,
      updatedAt: new Date(1_005).toISOString(),
      now: 1_005,
    });

    const outbox = new SqliteDiscordOutbox(location.database, receiptKey, {
      workspaceRoot: location.workspace,
      workerIdFactory: () => "discord-worker",
    });
    const claim = outbox.claimDue(1_006);
    expect(claim?.notification).toMatchObject({
      receiptTaskId: task.taskId,
      fullName: "TEST PERSON",
      locator,
      pdfUri: pathToFileURL(publicPdf).href,
      pdfByteLength: PDF.length,
      pdfSha256: `sha256:${createHash("sha256").update(PDF).digest("hex")}`,
    });
    outbox.close();
    store.close();
    seeded.cases.close();
    seeded.leases.close();
  });
});

describe("ReceiptRecoveryTask", () => {
  it("publishes a real PDF reference and rebuilds it from the encrypted archive without downloading again", async () => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    const encryptedStore = new EncryptedJsonStore(randomBytes(32));
    const downloader = vi.fn(async () => PDF);
    const publicPdf = join(location.workspace, "output", "pdf", "cita-person-locator.pdf");
    let publishFails = true;
    const updateConfirmationStatus = vi.fn(async () => undefined);
    const recovery = new ReceiptRecoveryTask({
      store,
      downloader,
      encryptedStore,
      destinationFor: () => pathToFileURL(location.destination).href,
      publishVerifiedReceipt: async ({ bytes, mediaType }) => {
        expect(mediaType).toBe("application/pdf");
        if (publishFails) throw new Error("fixture export failure");
        await mkdir(join(location.workspace, "output", "pdf"), { recursive: true });
        await writeFile(publicPdf, bytes);
        return pathToFileURL(publicPdf).href;
      },
      workspaceRoot: location.workspace,
      updateConfirmationStatus,
      taskRunIdFactory: idFactory("receipt-run"),
      workerIdFactory: idFactory("receipt-worker"),
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });

    await expect(recovery.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.RETRY_REQUIRED,
    });
    publishFails = false;
    await expect(recovery.run(input(ReceiptStatus.RETRY_REQUIRED))).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
    });
    expect(downloader).toHaveBeenCalledTimes(1);
    expect(await readFile(publicPdf)).toEqual(PDF);
    expect(updateConfirmationStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: ReceiptStatus.SAVED,
        receiptRef: pathToFileURL(publicPdf).href,
      }),
    );
    store.close();
  });

  it("rejects an error page before archiving it and retries a fresh download", async () => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    const downloader = vi.fn(async () => Buffer.from(
      "<html><body>TEST PERSON: Error al descargar el justificante de cita previa PRIVATE-LOCATOR</body></html>",
    ));
    const publishVerifiedReceipt = vi.fn(async () => "file:///unexpected.pdf");
    const recovery = new ReceiptRecoveryTask({
      store,
      downloader,
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(location.destination).href,
      expectedReceiptFor: async () => ({
        locator: "PRIVATE-LOCATOR",
        fullName: "TEST PERSON",
        appointmentDate: "2026-08-01",
        appointmentTime: "09:00",
        office: "OVIEDO",
        procedure: "TOMA DE HUELLAS",
      }),
      publishVerifiedReceipt,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: idFactory("error-receipt-run"),
      workerIdFactory: idFactory("error-receipt-worker"),
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
    });

    await expect(recovery.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.RETRY_REQUIRED,
    });
    await expect(recovery.run(input(ReceiptStatus.RETRY_REQUIRED))).resolves
      .toMatchObject({ status: ReceiptStatus.RETRY_REQUIRED });
    expect(downloader).toHaveBeenCalledTimes(2);
    expect(publishVerifiedReceipt).not.toHaveBeenCalled();
    store.close();
  });

  it("uses its receipt-task fence to persist the encrypted BookingCase receipt", async () => {
    const location = await paths();
    const receiptKey = randomBytes(32);
    const stateKey = randomBytes(32);
    const caseId = "PRIVATE-CASE";
    const locator = "PRIVATE-LOCATOR";
    const seeded = await seedConfirmedBookingCase({
      database: location.database,
      encryptionKey: stateKey,
      caseId,
      locator,
      now: 1_000,
    });
    const store = new SqliteReceiptTaskStore(location.database, receiptKey, {
      bookingStateEncryptionKey: stateKey,
    });
    const recovery = new ReceiptRecoveryTask({
      store,
      downloader: async () => PDF,
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async (update) => {
        await store.persistBookingCaseReceipt({
          fence: update.fence,
          status: update.status,
          receiptRef: update.receiptRef,
          updatedAt: update.updatedAt,
          now: Date.parse(update.updatedAt),
        });
      },
      taskRunIdFactory: () => "receipt-run-1",
      workerIdFactory: () => "receipt-worker-1",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });

    await expect(recovery.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
    });
    await expect(seeded.cases.get(caseId)).resolves.toMatchObject({
      receipt: {
        status: ReceiptStatus.SAVED,
        receiptRef: pathToFileURL(location.destination).href,
      },
    });

    store.close();
    seeded.cases.close();
    seeded.leases.close();
  });

  it("stages encrypted bytes, reads/decrypts/verifies them, atomically publishes, then performs a fenced status update", async () => {
    const location = await paths();
    const databaseKey = randomBytes(32);
    const artifactKey = randomBytes(32);
    const store = new SqliteReceiptTaskStore(location.database, databaseKey);
    const encryptedStore = new EncryptedJsonStore(artifactKey);
    const updateConfirmationStatus = vi.fn(async () => undefined);
    const task = new ReceiptRecoveryTask({
      store,
      downloader: async () => PDF,
      encryptedStore,
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus,
      taskRunIdFactory: () => "receipt-run-1",
      workerIdFactory: () => "receipt-worker-1",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });

    await expect(task.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
      alreadyComplete: false,
    });
    const decrypted = await encryptedStore.read<ReceiptArtifactEnvelope>(
      pathToFileURL(location.destination).href,
    );
    expect(Buffer.from(decrypted.content, "base64")).toEqual(PDF);
    expect(decrypted.byteLength).toBe(PDF.length);
    expect(decrypted.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(updateConfirmationStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        caseId: input().caseId,
        status: ReceiptStatus.SAVED,
        fence: expect.objectContaining({
          taskRunId: "receipt-run-1",
          workerId: "receipt-worker-1",
          leaseVersion: 1,
        }),
      }),
    );
    store.close();
  });

  it("binds a browser-backed downloader to the encrypted task case and locator", async () => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    const downloaderFor = vi.fn(async () => PDF);
    const task = new ReceiptRecoveryTask({
      store,
      downloader: async () => {
        throw new Error("legacy downloader must not be used");
      },
      downloaderFor,
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-bound",
      workerIdFactory: () => "receipt-worker-bound",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });

    await expect(task.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
    });
    expect(downloaderFor).toHaveBeenCalledWith({
      caseId: input().caseId,
      locator: input().locator,
    });
    store.close();
  });

  it("permits only one concurrent worker for the same durable receipt task", async () => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    let releaseDownload!: (value: Buffer) => void;
    const downloader = vi.fn(
      async () => await new Promise<Buffer>((resolve) => { releaseDownload = resolve; }),
    );
    const task = new ReceiptRecoveryTask({
      store,
      downloader,
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: idFactory("receipt-run"),
      workerIdFactory: idFactory("receipt-worker"),
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });

    const first = task.run(input());
    await vi.waitFor(() => expect(downloader).toHaveBeenCalledOnce());
    await expect(task.run(input())).rejects.toBeInstanceOf(ReceiptLeaseConflictError);
    releaseDownload(PDF);
    await expect(first).resolves.toMatchObject({ status: ReceiptStatus.SAVED });
    expect(downloader).toHaveBeenCalledOnce();
    store.close();
  });

  it("prevents a former worker from publishing after takeover", async () => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    let now = 1_000;
    let releaseFormer!: (value: Buffer) => void;
    let downloads = 0;
    const downloader = vi.fn(async () => {
      downloads += 1;
      if (downloads === 1) {
        return await new Promise<Buffer>((resolve) => { releaseFormer = resolve; });
      }
      return PDF;
    });
    const task = new ReceiptRecoveryTask({
      store,
      downloader,
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: idFactory("receipt-run"),
      workerIdFactory: idFactory("receipt-worker"),
      clock: () => new Date(now),
      leaseTtlMs: 100,
    });

    const former = task.run(input());
    await vi.waitFor(() => expect(downloader).toHaveBeenCalledOnce());
    now = 1_100;
    await expect(task.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
    });
    releaseFormer(PDF);
    await expect(former).rejects.toBeInstanceOf(ReceiptLeaseLostError);
    expect(downloader).toHaveBeenCalledTimes(2);
    store.close();
  });

  it("rejects a receipt destination inside the workspace without downloading or exposing its values", async () => {
    const location = await paths();
    const downloader = vi.fn(async () => PDF);
    const secretDestination = join(location.workspace, "private", "receipt.enc.json");
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    const task = new ReceiptRecoveryTask({
      store,
      downloader,
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(secretDestination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-1",
      workerIdFactory: () => "receipt-worker-1",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });

    const rejection = await task.run(input()).catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(ReceiptConfigurationError);
    expect(String(rejection)).not.toContain(input().caseId);
    expect(String(rejection)).not.toContain(input().locator);
    expect(String(rejection)).not.toContain(secretDestination);
    expect(downloader).not.toHaveBeenCalled();
    store.close();
  });

  it("keeps RETRY_REQUIRED when staged ciphertext cannot be read back and never publishes it", async () => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    const realEncryptedStore = new EncryptedJsonStore(randomBytes(32));
    const corruptingStore = {
      write: (uri: string, value: unknown) => realEncryptedStore.write(uri, value),
      read: async () => ({
        schemaVersion: 1,
        mediaType: "application/pdf",
        contentEncoding: "base64",
        content: Buffer.from("not the receipt").toString("base64"),
        byteLength: 1,
        sha256: `sha256:${"0".repeat(64)}`,
      }),
    };
    const task = new ReceiptRecoveryTask({
      store,
      downloader: async () => PDF,
      encryptedStore: corruptingStore,
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-1",
      workerIdFactory: () => "receipt-worker-1",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });

    await expect(task.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.RETRY_REQUIRED,
    });
    await expect(readFile(location.destination)).rejects.toThrow();
    const snapshots = await store.listTasks();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.status).toBe(ReceiptStatus.RETRY_REQUIRED);
    store.close();
  });

  it("detects a damaged or wrong-key artifact after restart, keeps RETRY_REQUIRED, and does not redownload", async () => {
    const location = await paths();
    const databaseKey = randomBytes(32);
    const artifactKey = randomBytes(32);
    const firstStore = new SqliteReceiptTaskStore(location.database, databaseKey);
    const first = new ReceiptRecoveryTask({
      store: firstStore,
      downloader: async () => PDF,
      encryptedStore: new EncryptedJsonStore(artifactKey),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-1",
      workerIdFactory: () => "receipt-worker-1",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });
    await first.run(input());
    firstStore.close();

    const restartedStore = new SqliteReceiptTaskStore(location.database, databaseKey);
    const downloader = vi.fn(async () => PDF);
    const restarted = new ReceiptRecoveryTask({
      store: restartedStore,
      downloader,
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-2",
      workerIdFactory: () => "receipt-worker-2",
      clock: () => new Date("2026-07-20T10:01:01.000Z"),
      leaseTtlMs: 60_000,
    });
    await expect(restarted.run(input(ReceiptStatus.SAVED))).resolves.toMatchObject({
      status: ReceiptStatus.RETRY_REQUIRED,
    });
    expect(downloader).not.toHaveBeenCalled();
    expect((await restartedStore.listTasks())[0]?.status).toBe(ReceiptStatus.RETRY_REQUIRED);
    restartedStore.close();
  });

  it("detects ciphertext damage after restart and does not trust the prior SAVED flag", async () => {
    const location = await paths();
    const databaseKey = randomBytes(32);
    const artifactKey = randomBytes(32);
    const firstStore = new SqliteReceiptTaskStore(location.database, databaseKey);
    const first = new ReceiptRecoveryTask({
      store: firstStore,
      downloader: async () => PDF,
      encryptedStore: new EncryptedJsonStore(artifactKey),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-1",
      workerIdFactory: () => "receipt-worker-1",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });
    await first.run(input());
    firstStore.close();
    await writeFile(location.destination, "damaged ciphertext", "utf8");

    const restartedStore = new SqliteReceiptTaskStore(location.database, databaseKey);
    const downloader = vi.fn(async () => PDF);
    const restarted = new ReceiptRecoveryTask({
      store: restartedStore,
      downloader,
      encryptedStore: new EncryptedJsonStore(artifactKey),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-2",
      workerIdFactory: () => "receipt-worker-2",
      clock: () => new Date("2026-07-20T10:01:01.000Z"),
      leaseTtlMs: 60_000,
    });
    await expect(restarted.run(input(ReceiptStatus.SAVED))).resolves.toMatchObject({
      status: ReceiptStatus.RETRY_REQUIRED,
    });
    expect(downloader).not.toHaveBeenCalled();
    expect((await restartedStore.listTasks())[0]?.status).toBe(ReceiptStatus.RETRY_REQUIRED);
    restartedStore.close();
  });

  it("continues after restart and treats a verified saved artifact idempotently", async () => {
    const location = await paths();
    const databaseKey = randomBytes(32);
    const artifactKey = randomBytes(32);
    const firstStore = new SqliteReceiptTaskStore(location.database, databaseKey);
    const first = new ReceiptRecoveryTask({
      store: firstStore,
      downloader: async () => { throw new Error("temporary"); },
      encryptedStore: new EncryptedJsonStore(artifactKey),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-1",
      workerIdFactory: () => "receipt-worker-1",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });
    await expect(first.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.RETRY_REQUIRED,
    });
    firstStore.close();

    const restartedStore = new SqliteReceiptTaskStore(location.database, databaseKey);
    const downloader = vi.fn(async () => PDF);
    const options = {
      store: restartedStore,
      downloader,
      encryptedStore: new EncryptedJsonStore(artifactKey),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: idFactory("receipt-run-restart"),
      workerIdFactory: idFactory("receipt-worker-restart"),
      clock: () => new Date("2026-07-20T10:02:00.000Z"),
      leaseTtlMs: 60_000,
    } as const;
    const restarted = new ReceiptRecoveryTask(options);
    await expect(restarted.run(input(ReceiptStatus.RETRY_REQUIRED))).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
      alreadyComplete: false,
    });
    expect(downloader).toHaveBeenCalledOnce();

    const idempotentDownloader = vi.fn(async () => PDF);
    const idempotent = new ReceiptRecoveryTask({
      ...options,
      downloader: idempotentDownloader,
    });
    await expect(idempotent.run(input(ReceiptStatus.SAVED))).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
      alreadyComplete: true,
    });
    expect(idempotentDownloader).not.toHaveBeenCalled();
    restartedStore.close();
  });

  it("keeps using a verified legacy archive path after the destination naming changes", async () => {
    const location = await paths();
    const databaseKey = randomBytes(32);
    const artifactKey = randomBytes(32);
    const legacyDestination = location.destination;
    const replacementDestination = join(
      location.vault,
      "case-and-locator.receipt.enc.json",
    );
    const store = new SqliteReceiptTaskStore(location.database, databaseKey);
    const encryptedStore = new EncryptedJsonStore(artifactKey);
    const downloader = vi.fn(async () => PDF);
    const common = {
      store,
      downloader,
      encryptedStore,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: idFactory("receipt-run-migration"),
      workerIdFactory: idFactory("receipt-worker-migration"),
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    } as const;
    await new ReceiptRecoveryTask({
      ...common,
      destinationFor: () => pathToFileURL(legacyDestination).href,
    }).run(input());

    await expect(new ReceiptRecoveryTask({
      ...common,
      destinationFor: () => pathToFileURL(replacementDestination).href,
    }).run(input(ReceiptStatus.SAVED))).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
      alreadyComplete: true,
    });
    expect(downloader).toHaveBeenCalledTimes(1);
    await expect(readFile(legacyDestination)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(replacementDestination)).rejects.toThrow();
    store.close();
  });

  it("adopts a verified artifact left by a crash between atomic publish and metadata commit", async () => {
    const location = await paths();
    const databaseKey = randomBytes(32);
    const artifactKey = randomBytes(32);
    const store = new SqliteReceiptTaskStore(location.database, databaseKey);
    const durable = await store.ensureTask({
      ...input(),
      destination: pathToFileURL(location.destination).href,
      now: 1_000,
    });
    const encryptedStore = new EncryptedJsonStore(artifactKey);
    const hash = `sha256:${createHash("sha256").update(PDF).digest("hex")}`;
    await encryptedStore.write(pathToFileURL(location.destination).href, {
      schemaVersion: 1,
      taskId: durable.taskId,
      mediaType: "application/pdf",
      contentEncoding: "base64",
      content: PDF.toString("base64"),
      byteLength: PDF.length,
      sha256: hash,
    } satisfies ReceiptArtifactEnvelope);
    store.close();

    const restartedStore = new SqliteReceiptTaskStore(location.database, databaseKey);
    const downloader = vi.fn(async () => PDF);
    const restarted = new ReceiptRecoveryTask({
      store: restartedStore,
      downloader,
      encryptedStore,
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus: async () => undefined,
      taskRunIdFactory: () => "receipt-run-restart",
      workerIdFactory: () => "receipt-worker-restart",
      clock: () => new Date("2026-07-20T10:02:00.000Z"),
      leaseTtlMs: 60_000,
    });
    await expect(restarted.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.SAVED,
      alreadyComplete: true,
    });
    expect(downloader).not.toHaveBeenCalled();
    expect((await restartedStore.listTasks())[0]).toMatchObject({
      status: ReceiptStatus.SAVED,
      artifactSha256: hash,
      artifactByteLength: PDF.length,
    });
    restartedStore.close();
  });

  it("keeps invalid receipt formats in RETRY_REQUIRED and emits no sensitive exception", async () => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    const updateConfirmationStatus = vi.fn(async () => undefined);
    const task = new ReceiptRecoveryTask({
      store,
      downloader: async () => Buffer.from("not a supported receipt"),
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(location.destination).href,
      workspaceRoot: location.workspace,
      updateConfirmationStatus,
      taskRunIdFactory: () => "receipt-run-1",
      workerIdFactory: () => "receipt-worker-1",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });
    const result = await task.run(input());
    expect(result.status).toBe(ReceiptStatus.RETRY_REQUIRED);
    expect(JSON.stringify(result)).not.toContain(input().caseId);
    expect(JSON.stringify(result)).not.toContain(input().locator);
    expect(updateConfirmationStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: ReceiptStatus.RETRY_REQUIRED }),
    );
    store.close();
  });

  it.each([
    ["another appointment", WRONG_APPOINTMENT_PDF],
    ["a locator-bearing error page", LOCATOR_ERROR_PDF],
  ])("does not archive or save %s", async (_label, invalidPdf) => {
    const location = await paths();
    const store = new SqliteReceiptTaskStore(location.database, randomBytes(32));
    const updateConfirmationStatus = vi.fn(async () => undefined);
    const publishVerifiedReceipt = vi.fn(async () => "file:///unexpected.pdf");
    const task = new ReceiptRecoveryTask({
      store,
      downloader: async () => invalidPdf,
      encryptedStore: new EncryptedJsonStore(randomBytes(32)),
      destinationFor: () => pathToFileURL(location.destination).href,
      publishVerifiedReceipt,
      workspaceRoot: location.workspace,
      updateConfirmationStatus,
      taskRunIdFactory: () => "receipt-run-wrong",
      workerIdFactory: () => "receipt-worker-wrong",
      clock: () => new Date("2026-07-20T10:00:00.000Z"),
      leaseTtlMs: 60_000,
    });

    await expect(task.run(input())).resolves.toMatchObject({
      status: ReceiptStatus.RETRY_REQUIRED,
    });
    await expect(readFile(location.destination)).rejects.toThrow();
    expect(updateConfirmationStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: ReceiptStatus.SAVED }),
    );
    expect(publishVerifiedReceipt).not.toHaveBeenCalled();
    store.close();
  });
});
