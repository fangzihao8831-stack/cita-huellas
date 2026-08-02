import type { BookingCase } from "../domain/index.js";
import { EncryptedJsonStore } from "../security/index.js";

export type PreparedCancellationCaseErrorCode =
  | "CANCELLATION_CASE_ID_REQUIRED"
  | "CANCELLATION_CASE_NOT_FOUND";

export class PreparedCancellationCaseError extends Error {
  public constructor(readonly code: PreparedCancellationCaseErrorCode) {
    super(code);
    this.name = "PreparedCancellationCaseError";
  }
}

/**
 * A manually confirmed appointment has no durable confirmation record yet.
 * Its cancellation must therefore bind to an explicitly chosen prepared case,
 * never a default case from a multi-applicant run configuration.
 */
export function selectPreparedCancellationCase(
  cases: readonly BookingCase[],
  requestedCaseId: string | undefined,
): BookingCase {
  const caseId = requestedCaseId?.trim() ?? "";
  if (caseId.length === 0) {
    throw new PreparedCancellationCaseError("CANCELLATION_CASE_ID_REQUIRED");
  }
  const matches = cases.filter((candidate) => candidate.caseId === caseId);
  if (matches.length !== 1) {
    throw new PreparedCancellationCaseError("CANCELLATION_CASE_NOT_FOUND");
  }
  return structuredClone(matches[0]!);
}

export async function loadPreparedCancellationCase(
  bookingCaseUri: string,
  encryptionKey: Buffer,
  requestedCaseId: string | undefined,
): Promise<BookingCase> {
  const envelope = await new EncryptedJsonStore(encryptionKey).read<{
    readonly cases: readonly BookingCase[];
  }>(bookingCaseUri);
  return selectPreparedCancellationCase(envelope.cases, requestedCaseId);
}
