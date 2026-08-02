import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  createDefaultLiveSiteDependencies,
  resolveOpaqueReceiptDestination,
} from "../../src/app/default-live-site.js";
import { LiveAppointmentNavigator } from "../../src/browser/index.js";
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
  SqliteReceiptTaskStore,
  renderHtmlReceiptToPdf,
} from "../../src/receipt/index.js";
import {
  applicantReference,
  intentFingerprint,
} from "../../src/security/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../../src/storage/index.js";

describe("default live receipt archive naming", () => {
  it("uses both case and locator so a replacement appointment cannot overwrite the old archive", () => {
    const first = resolveOpaqueReceiptDestination(
      "C:\\private\\receipts",
      "case-1",
      "LOCATOR-1",
    );
    const second = resolveOpaqueReceiptDestination(
      "C:\\private\\receipts",
      "case-1",
      "LOCATOR-2",
    );
    expect(first).not.toBe(second);
    expect(fileURLToPath(first)).toMatch(/\.receipt\.enc\.json$/);
    expect(fileURLToPath(second)).toMatch(/\.receipt\.enc\.json$/);
    expect(first).not.toContain("case-1");
    expect(first).not.toContain("LOCATOR-1");
  });

  it.each([
    {
      secondFetch: "SUCCEEDS",
      firstRunStatus: ReceiptStatus.SAVED,
    },
    {
      secondFetch: "FAILS",
      firstRunStatus: ReceiptStatus.RETRY_REQUIRED,
    },
  ] as const)("bounds active-session receipt retries when the second fetch $secondFetch", async ({
    secondFetch,
    firstRunStatus,
  }) => {
    const root = await mkdtemp(join(tmpdir(), "cita-active-receipt-"));
    const workspaceRoot = join(root, "workspace");
    await mkdir(workspaceRoot, { recursive: true });
    const database = join(root, "state.sqlite");
    const stateKey = randomBytes(32);
    const receiptKey = randomBytes(32);
    const cases = new SqliteBookingCaseRepository(database, stateKey);
    const runs = new SqliteBookingRunRepository(database, stateKey);
    const leases = new SqliteLeaseRepository(database);
    const receipts = new SqliteReceiptTaskStore(database, receiptKey, {
      bookingStateEncryptionKey: stateKey,
    });
    const caseId = "case-active-receipt";
    const runId = "run-active-receipt";
    const locator = "LOCATOR-ACTIVE";
    const initial = createBookingCase({
      caseId,
      documentType: "NIE",
      documentNumber: "X0000000A",
      fullName: "ACTIVE RECEIPT PERSON",
      nationality: "China",
      phone: "000000000",
      email: "active@example.test",
      provincePreference: "Asturias",
      procedure: "POLICÍA – TOMA DE HUELLAS",
      acceptableOffices: [],
      acceptableDates: [],
      acceptableTimeRanges: [],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord: null,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      now: "2026-07-30T10:00:00.000Z",
    });
    initial.authorizationRecord = createAuthorizationRecord({
      schemaVersion: "1",
      authorizationId: "active-receipt-authorization",
      bookingCaseId: caseId,
      applicantRef: applicantReference(initial),
      operation: AppointmentIntent.CREATE_NEW,
      intentFingerprint: intentFingerprint(initial),
      allowWebsiteNavigation: true,
      allowFinalSubmit: true,
      issuedAt: "2026-07-30T09:00:00.000Z",
      expiresAt: "2026-08-30T09:00:00.000Z",
      revokedAt: null,
    });
    await cases.importOrLoadContract(initial);
    const submissionLease = await leases.acquire({
      bookingCaseId: caseId,
      runId,
      workerId: "worker-active-receipt",
      now: Date.parse("2026-07-30T10:00:01.000Z"),
      ttlMs: 60_000,
    });
    const submitted = await cases.reserveFinalSubmit(
      caseId,
      submissionLease,
      "2026-07-30T10:00:02.000Z",
      Date.parse("2026-07-30T10:00:02.000Z"),
    );
    const confirmed = recordAppointmentConfirmation(submitted, {
      confirmationId: locator,
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-30T10:00:03.000Z",
      appointmentAt: null,
    });
    await cases.save(
      confirmed,
      submitted.revision,
      submissionLease,
      Date.parse("2026-07-30T10:00:03.000Z"),
    );
    await leases.release(
      submissionLease,
      Date.parse("2026-07-30T10:00:04.000Z"),
    );
    const sourcePdf = await renderHtmlReceiptToPdf(Buffer.from(
      `<!doctype html><html><body>Justificante ACTIVE RECEIPT PERSON ${locator}</body></html>`,
    ));
    const fetchReceipt = vi.spyOn(
      LiveAppointmentNavigator.prototype,
      "fetchReceipt",
    )
      .mockRejectedValueOnce(new Error("first print failed"));
    if (secondFetch === "SUCCEEDS") {
      fetchReceipt.mockResolvedValueOnce(sourcePdf);
    } else {
      fetchReceipt.mockRejectedValueOnce(new Error("second print failed"));
    }
    let clockMs = Date.parse("2026-07-30T10:00:05.000Z");
    const site = createDefaultLiveSiteDependencies({
      publicEntryUrl: "https://example.test/entry",
      workspaceRoot,
      receiptDirectory: join(root, "private-receipts"),
      publicReceiptDirectory: join(workspaceRoot, "output", "pdf"),
      clock: () => new Date(clockMs++),
      cases,
      runs,
      receipts,
      receiptEncryptionKey: receiptKey,
    });
    const session = {
      binding: { caseId, runId },
      page: vi.fn(async () => ({}) as never),
      close: vi.fn(async () => undefined),
    };
    const fence = {
      bookingCaseId: caseId,
      runId,
      workerId: "worker-active-receipt",
      leaseVersion: 1,
    };

    try {
      const input = await site.receiptInputFor({
        bookingCaseId: caseId,
        fence,
        runId,
        session,
      });

      await expect(site.receiptRecoveryTask.run(input)).resolves.toMatchObject({
        status: firstRunStatus,
      });
      expect(fetchReceipt).toHaveBeenCalledTimes(2);
      expect(fetchReceipt.mock.calls[0]?.[0].session).toBe(session);
      expect(fetchReceipt.mock.calls[1]?.[0].session).toBe(session);
      if (secondFetch === "FAILS") {
        fetchReceipt.mockResolvedValueOnce(sourcePdf);
        await expect(site.receiptRecoveryTask.run(input)).resolves.toMatchObject({
          status: ReceiptStatus.SAVED,
        });
        expect(fetchReceipt).toHaveBeenCalledTimes(3);
        expect(fetchReceipt.mock.calls[2]?.[0].session).toBe(session);
      }
      await expect(cases.get(caseId)).resolves.toMatchObject({
        receipt: {
          status: ReceiptStatus.SAVED,
          receiptRef: expect.any(String),
        },
      });
    } finally {
      fetchReceipt.mockRestore();
      receipts.close();
      runs.close();
      cases.close();
      leases.close();
      stateKey.fill(0);
      receiptKey.fill(0);
    }
  }, 20_000);
});
