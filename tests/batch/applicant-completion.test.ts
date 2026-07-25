import { describe, expect, it, vi } from "vitest";

import { hasCompletedAppointmentReceipt } from "../../src/batch/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ReceiptStatus,
  createBookingCase,
  recordAppointmentConfirmation,
  updateReceipt,
} from "../../src/domain/index.js";

describe("hasCompletedAppointmentReceipt", () => {
  it("requires both durable confirmation and a verified named PDF", async () => {
    const ready = createBookingCase({
      caseId: "case-A",
      documentType: "NIE",
      documentNumber: "X0000000A",
      fullName: "PERSON A",
      nationality: "ES",
      phone: "000000000",
      email: "a@example.test",
      provincePreference: "Asturias",
      procedure: "POLICIA - TOMA DE HUELLAS",
      acceptableOffices: [],
      acceptableDates: [],
      acceptableTimeRanges: [],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord: null,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      now: "2026-07-25T12:00:00.000Z",
    });
    const confirmed = recordAppointmentConfirmation(ready, {
      confirmationId: "X76DF4ES",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-25T12:01:00.000Z",
      appointmentAt: null,
      procedure: "POLICIA - TOMA DE HUELLAS",
      office: "OVIEDO",
      appointmentDate: "2026-08-01",
      appointmentTime: "09:00",
    });
    const saved = updateReceipt(confirmed, {
      status: ReceiptStatus.SAVED,
      receiptRef: "file:///output/pdf/cita-person-a-x76df4es.pdf",
      updatedAt: "2026-07-25T12:02:00.000Z",
    });
    const inspect = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        uri: saved.receipt.receiptRef,
        byteLength: 100,
        sha256: `sha256:${"a".repeat(64)}`,
      });

    await expect(hasCompletedAppointmentReceipt(confirmed, { inspect }))
      .resolves.toBe(false);
    await expect(hasCompletedAppointmentReceipt(saved, { inspect }))
      .resolves.toBe(false);
    await expect(hasCompletedAppointmentReceipt(saved, { inspect }))
      .resolves.toBe(true);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(inspect).toHaveBeenLastCalledWith({
      caseId: "case-A",
      fullName: "PERSON A",
      locator: "X76DF4ES",
      appointmentDate: "2026-08-01",
      appointmentTime: "09:00",
      office: "OVIEDO",
      procedure: "POLICIA - TOMA DE HUELLAS",
      expectedUri: saved.receipt.receiptRef,
    });
  });
});
