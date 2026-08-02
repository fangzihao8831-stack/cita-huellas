import {
  BookingCaseStatus,
  type BookingCase,
} from "../domain/index.js";

export function selectLatestConfirmedCancellationCase(
  cases: readonly BookingCase[],
): BookingCase {
  const confirmed = cases
    .filter((candidate) =>
      candidate.status === BookingCaseStatus.CONFIRMED &&
      candidate.confirmation !== null &&
      Number.isFinite(Date.parse(candidate.confirmation.confirmedAt))
    )
    .sort((left, right) => {
      const byConfirmation = Date.parse(right.confirmation!.confirmedAt) -
        Date.parse(left.confirmation!.confirmedAt);
      return byConfirmation !== 0
        ? byConfirmation
        : left.caseId.localeCompare(right.caseId);
    });
  if (confirmed.length === 0) {
    throw new Error("confirmed appointment is missing");
  }
  return structuredClone(confirmed[0]!);
}

export function selectCancellationTargetCase(
  cases: readonly BookingCase[],
): BookingCase {
  const pending = cases.filter((candidate) =>
    candidate.status === BookingCaseStatus.CANCELLATION_PENDING
  );
  if (pending.length > 0) {
    if (
      pending.some((candidate) =>
        candidate.confirmation === null ||
        !Number.isFinite(Date.parse(candidate.updatedAt))
      )
    ) {
      throw new Error("pending cancellation state is invalid");
    }
    pending.sort((left, right) => {
      const byUpdate = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
      return byUpdate !== 0
        ? byUpdate
        : left.caseId.localeCompare(right.caseId);
    });
    return structuredClone(pending[0]!);
  }
  return selectLatestConfirmedCancellationCase(cases);
}
