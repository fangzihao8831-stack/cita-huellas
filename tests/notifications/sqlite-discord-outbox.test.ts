import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
  type BookingCase,
} from "../../src/domain/index.js";
import {
  SqliteDiscordOutbox,
  enqueueDiscordBookingNotificationInTransaction,
  ensureDiscordNotificationOutboxSchema,
} from "../../src/notifications/sqlite-discord-outbox.js";

const NOW = Date.parse("2026-07-25T10:00:00.000Z");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF", "ascii");
const PDF_SHA256 =
  "sha256:0af15ace7fe6cdd62f98d19cb4d2b96f7010343f294676460b1af02cd6b212c5";
const REGENERATED_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF",
  "ascii",
);
const REGENERATED_PDF_SHA256 =
  `sha256:${createHash("sha256").update(REGENERATED_PDF).digest("hex")}`;

describe("SqliteDiscordOutbox", () => {
  let directory: string;
  let workspace: string;
  let database: string;
  let key: Buffer;
  let pdfPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "discord-outbox-"));
    workspace = join(directory, "workspace");
    database = join(directory, "state.sqlite");
    key = randomBytes(32);
    pdfPath = join(workspace, "output", "pdf", "cita-test-confirmation.pdf");
    await mkdir(join(workspace, "output", "pdf"), { recursive: true });
    await writeFile(pdfPath, PDF);
  });

  afterEach(async () => {
    key.fill(0);
    await rm(directory, { recursive: true, force: true });
  });

  it("queues, claims and completes exactly one verified new booking notification", async () => {
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
      workerIdFactory: () => "worker-1",
    });
    const notificationId = enqueue(confirmedCase());
    expect(notificationId).toMatch(/^[a-f0-9]{64}$/);
    enqueue(confirmedCase());
    expect(store.counts()).toEqual({
      PENDING: 1,
      SENDING: 0,
      SENT: 0,
      PERMANENT_FAILURE: 0,
    });

    const claim = store.claimDue(NOW + 1);
    expect(claim).not.toBeNull();
    expect(claim).toMatchObject({
      workerId: "worker-1",
      leaseVersion: 1,
      attempts: 1,
      notification: {
        notificationId,
        receiptTaskId: "receipt:opaque-task",
        fullName: "Test Person",
        procedure: "TOMA DE HUELLAS",
        office: "Office A",
        appointmentDate: "2026-08-04",
        appointmentTime: "09:30",
        locator: "LOCATOR-1",
        pdfUri: pathToFileURL(pdfPath).href,
        pdfByteLength: PDF.length,
      },
    });
    const attachment = await store.readVerifiedPdf(claim!.notification);
    expect(attachment.fileName).toBe("cita-test-confirmation.pdf");
    expect(Buffer.from(attachment.bytes)).toEqual(PDF);

    store.markSent(claim!, NOW + 2, "discord-message-1");
    expect(store.counts()).toEqual({
      PENDING: 0,
      SENDING: 0,
      SENT: 1,
      PERMANENT_FAILURE: 0,
    });
    enqueue(confirmedCase());
    expect(store.counts().SENT).toBe(1);
    store.close();
  });

  it("does not queue recovered, unsubmitted, pending receipt or locator mismatch cases", () => {
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
    });
    expect(
      enqueue(confirmedCase(ConfirmationSource.RECOVERED_EXISTING)),
    ).toBeNull();
    expect(
      enqueue({
        ...confirmedCase(),
        appointmentIntent: AppointmentIntent.RECOVER_EXISTING,
      }),
    ).toBeNull();
    expect(
      enqueue({
        ...confirmedCase(),
        receipt: {
          status: ReceiptStatus.RETRY_REQUIRED,
          receiptRef: null,
          updatedAt: new Date(NOW).toISOString(),
        },
      }),
    ).toBeNull();
    expect(
      enqueue(confirmedCase(), { receiptLocator: "OTHER-LOCATOR" }),
    ).toBeNull();
    expect(store.counts().PENDING).toBe(0);
    store.close();
  });

  it("retries a failed delivery and rejects a stale worker ack", () => {
    let worker = 0;
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
      claimTtlMs: 1_000,
      workerIdFactory: () => `worker-${++worker}`,
    });
    enqueue(confirmedCase());
    const first = store.claimDue(NOW)!;
    expect(store.claimDue(NOW + 999)).toBeNull();
    const takeover = store.claimDue(NOW + 1_000)!;
    expect(takeover.workerId).toBe("worker-2");
    expect(takeover.leaseVersion).toBe(2);
    expect(() => store.markSent(first, NOW + 1_001)).toThrow(/lease/i);

    store.releaseForRetry(
      takeover,
      NOW + 1_001,
      5_000,
      "DISCORD_WEBHOOK_NETWORK_ERROR",
    );
    expect(store.claimDue(NOW + 6_000)).toBeNull();
    expect(store.claimDue(NOW + 6_001)?.attempts).toBe(3);
    store.close();
  });

  it("does not steal an active delivery lease when receipt persistence repeats", () => {
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
      workerIdFactory: () => "worker-1",
    });
    enqueue(confirmedCase());
    const claim = store.claimDue(NOW + 1)!;

    enqueue(confirmedCase());

    expect(store.counts()).toEqual({
      PENDING: 0,
      SENDING: 1,
      SENT: 0,
      PERMANENT_FAILURE: 0,
    });
    expect(() => store.markSent(claim, NOW + 2)).not.toThrow();
    expect(store.counts().SENT).toBe(1);
    store.close();
  });

  it("invalidates a stale active claim when a regenerated PDF has new metadata", async () => {
    let worker = 0;
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
      workerIdFactory: () => `worker-${++worker}`,
    });
    enqueue(confirmedCase());
    const stale = store.claimDue(NOW + 1)!;
    await writeFile(pdfPath, REGENERATED_PDF);

    enqueue(confirmedCase(), {
      artifactSha256: REGENERATED_PDF_SHA256,
      artifactByteLength: REGENERATED_PDF.length,
    });

    expect(store.counts()).toMatchObject({ PENDING: 1, SENDING: 0 });
    expect(() => store.markSent(stale, NOW + 2)).toThrow(/lease/i);
    const replacement = store.claimDue(NOW + 2)!;
    expect(replacement.notification.pdfSha256).toBe(REGENERATED_PDF_SHA256);
    expect(replacement.notification.pdfByteLength).toBe(REGENERATED_PDF.length);
    expect(Buffer.from(
      (await store.readVerifiedPdf(replacement.notification)).bytes,
    )).toEqual(REGENERATED_PDF);
    store.close();
  });

  it("retains pending encrypted state across restart", () => {
    const first = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
    });
    enqueue(confirmedCase());
    first.close();

    const replacementKey = Buffer.from(key);
    const second = new SqliteDiscordOutbox(database, replacementKey, {
      workspaceRoot: workspace,
      workerIdFactory: () => "replacement",
    });
    expect(second.claimDue(NOW + 1)?.notification.locator).toBe("LOCATOR-1");
    second.close();
    replacementKey.fill(0);
  });

  it("stores personal details and receipt paths only in encrypted payloads", async () => {
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
    });
    enqueue(confirmedCase());
    const raw = (await readFile(database)).toString("utf8");
    expect(raw).not.toContain("Test Person");
    expect(raw).not.toContain("LOCATOR-1");
    expect(raw).not.toContain(pdfPath);
    expect(raw).not.toContain("SECRET-NIE");
    store.close();
  });

  it("refuses missing, outside, corrupted or replaced PDF attachments", async () => {
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
      workerIdFactory: () => "worker",
    });
    enqueue(confirmedCase());
    const notification = store.claimDue(NOW + 1)!.notification;

    await writeFile(pdfPath, Buffer.from("not a pdf"));
    await expect(store.readVerifiedPdf(notification)).rejects.toThrow(
      /verification/i,
    );

    const outsidePath = join(directory, "outside.pdf");
    await writeFile(outsidePath, PDF);
    await expect(
      store.readVerifiedPdf({
        ...notification,
        pdfUri: pathToFileURL(outsidePath).href,
      }),
    ).rejects.toThrow(/outside/i);
    store.close();
  });

  it("keeps permanent delivery failures for operator inspection", () => {
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
      workerIdFactory: () => "worker",
    });
    enqueue(confirmedCase());
    const claim = store.claimDue(NOW + 1)!;
    store.markPermanentFailure(
      claim,
      NOW + 2,
      "DISCORD_WEBHOOK_HTTP_ERROR",
    );
    expect(store.counts()).toEqual({
      PENDING: 0,
      SENDING: 0,
      SENT: 0,
      PERMANENT_FAILURE: 1,
    });
    store.close();
  });

  it("does not let a damaged due row block a later valid notification", () => {
    const store = new SqliteDiscordOutbox(database, key, {
      workspaceRoot: workspace,
      workerIdFactory: () => "worker",
    });
    enqueue(confirmedCase(), { receiptTaskId: "receipt:damaged" });
    const connection = new DatabaseSync(database);
    connection
      .prepare(
        "UPDATE discord_notification_outbox SET payload = ? WHERE receipt_task_id = ?",
      )
      .run("{}", "receipt:damaged");
    connection.close();
    enqueue(confirmedCase(), { receiptTaskId: "receipt:valid" });

    expect(store.claimDue(NOW + 1)?.notification.receiptTaskId)
      .toBe("receipt:valid");
    store.close();
  });

  function enqueue(
    bookingCase: BookingCase,
    overrides: Partial<{
      receiptLocator: string;
      receiptRef: string;
      artifactSha256: string;
      artifactByteLength: number;
      receiptTaskId: string;
    }> = {},
  ): string | null {
    const databaseConnection = new DatabaseSync(database);
    ensureDiscordNotificationOutboxSchema(databaseConnection);
    databaseConnection.exec("BEGIN IMMEDIATE");
    try {
      const result = enqueueDiscordBookingNotificationInTransaction({
        database: databaseConnection,
        encryptionKey: key,
        bookingCase,
        receiptTaskId: overrides.receiptTaskId ?? "receipt:opaque-task",
        receiptLocator: overrides.receiptLocator ?? "LOCATOR-1",
        receiptRef: overrides.receiptRef ?? pathToFileURL(pdfPath).href,
        artifactSha256: overrides.artifactSha256 ?? PDF_SHA256,
        artifactByteLength: overrides.artifactByteLength ?? PDF.length,
        now: NOW,
      });
      databaseConnection.exec("COMMIT");
      return result;
    } catch (error) {
      if (databaseConnection.isTransaction) databaseConnection.exec("ROLLBACK");
      throw error;
    } finally {
      databaseConnection.close();
    }
  }

  function confirmedCase(
    source = ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
  ): BookingCase {
    return {
      caseId: "case-1",
      documentType: "NIE",
      documentNumber: "SECRET-NIE",
      fullName: "Test Person",
      nationality: "ES",
      phone: "SECRET-PHONE",
      email: "secret@example.test",
      provincePreference: "Asturias",
      procedure: "TOMA DE HUELLAS",
      acceptableOffices: ["Office A"],
      acceptableDates: [],
      acceptableTimeRanges: [],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord: null,
      status: BookingCaseStatus.CONFIRMED,
      nextRunAt: null,
      confirmation: {
        confirmationId: "LOCATOR-1",
        source,
        confirmedAt: "2026-07-25T09:30:00.000Z",
        appointmentAt: null,
        procedure: "TOMA DE HUELLAS",
        office: "Office A",
        appointmentDate: "2026-08-04",
        appointmentTime: "09:30",
      },
      receipt: {
        status: ReceiptStatus.SAVED,
        receiptRef: pathToFileURL(pdfPath).href,
        updatedAt: "2026-07-25T09:31:00.000Z",
      },
      submission: {
        count: 1,
        dispatchedAt: "2026-07-25T09:29:00.000Z",
        dispatchedByRunId: "run-1",
      },
      revision: 2,
      createdAt: "2026-07-25T09:00:00.000Z",
      updatedAt: "2026-07-25T09:31:00.000Z",
    };
  }
});
