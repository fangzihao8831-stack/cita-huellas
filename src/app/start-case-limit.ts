export function parseStartCaseLimit(value: unknown): number | null {
  if (value === undefined || value === "") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  if (
    typeof value === "string" &&
    /^\d+$/.test(value) &&
    Number(value) >= 1 &&
    Number(value) <= 100
  ) {
    return Number(value);
  }
  throw new TypeError("start case limit is invalid");
}

export function limitStartCases<T>(
  cases: readonly T[],
  limit: number | null,
): readonly T[] {
  return limit === null ? cases : cases.slice(0, limit);
}

export interface StartCaseBinding {
  readonly applicantId: string;
}

export interface StartCaseScope<T extends StartCaseBinding> {
  readonly receiptRepairCases: readonly T[];
  readonly selectedApplicantIds: readonly string[];
}

export function createStartCaseScope<T extends StartCaseBinding>(
  allCases: readonly T[],
  enabledCases: readonly T[],
  limit: number | null,
): StartCaseScope<T> {
  return {
    receiptRepairCases: allCases,
    selectedApplicantIds: limitStartCases(enabledCases, limit).map(
      ({ applicantId }) => applicantId,
    ),
  };
}

export function retainStartCaseScope<T extends StartCaseBinding>(
  enabledCases: readonly T[],
  selectedApplicantIds: readonly string[],
): readonly T[] {
  const selected = new Set(selectedApplicantIds);
  return enabledCases.filter(({ applicantId }) => selected.has(applicantId));
}
