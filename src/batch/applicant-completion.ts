import {
  BookingCaseStatus,
  ReceiptStatus,
  type BookingCase,
} from "../domain/index.js";
import type {
  PublishedPdfEvidence,
  PublishedPdfInspectionInput,
} from "../receipt/index.js";

export interface PublishedPdfInspector {
  inspect(
    input: PublishedPdfInspectionInput,
  ): Promise<PublishedPdfEvidence | null>;
}

/**
 * A confirmed appointment is complete only after its named public PDF exists
 * and passes inspection. Confirmation alone must not disable the applicant.
 */
export async function hasCompletedAppointmentReceipt(
  bookingCase: BookingCase | null,
  pdf: PublishedPdfInspector,
): Promise<boolean> {
  if (
    bookingCase === null ||
    bookingCase.status !== BookingCaseStatus.CONFIRMED ||
    bookingCase.confirmation === null ||
    bookingCase.receipt.status !== ReceiptStatus.SAVED ||
    bookingCase.receipt.receiptRef === null
  ) return false;
  return (await pdf.inspect({
    caseId: bookingCase.caseId,
    fullName: bookingCase.fullName,
    locator: bookingCase.confirmation.confirmationId,
    ...(bookingCase.confirmation.appointmentDate === undefined
      ? {}
      : { appointmentDate: bookingCase.confirmation.appointmentDate }),
    ...(bookingCase.confirmation.appointmentTime === undefined
      ? {}
      : { appointmentTime: bookingCase.confirmation.appointmentTime }),
    ...(bookingCase.confirmation.office === undefined
      ? {}
      : { office: bookingCase.confirmation.office }),
    ...(bookingCase.confirmation.procedure === undefined
      ? {}
      : { procedure: bookingCase.confirmation.procedure }),
    expectedUri: bookingCase.receipt.receiptRef,
  })) !== null;
}
