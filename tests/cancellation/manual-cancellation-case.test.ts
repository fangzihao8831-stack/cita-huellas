import { describe, expect, it } from "vitest";

import {
  PreparedCancellationCaseError,
  selectCancellationTargetCase,
  selectLatestConfirmedCancellationCase,
  selectPreparedCancellationCase,
} from "../../src/cancellation/index.js";
import {
  BookingCaseStatus,
  type BookingCase,
} from "../../src/domain/index.js";

const cases = [
  { caseId: "case-a" },
  { caseId: "case-b" },
] as never;

describe("manual cancellation case selection", () => {
  it("selects only the explicitly requested prepared case", () => {
    expect(selectPreparedCancellationCase(cases, "case-b")).toMatchObject({
      caseId: "case-b",
    });
  });

  it("does not guess a case when the explicit id is absent or unknown", () => {
    expect(() => selectPreparedCancellationCase(cases, "")).toThrow(
      PreparedCancellationCaseError,
    );
    expect(() => selectPreparedCancellationCase(cases, "case-missing")).toThrow(
      PreparedCancellationCaseError,
    );
  });
});

describe("latest confirmed cancellation case selection", () => {
  it("selects the most recently confirmed appointment", () => {
    const selected = selectLatestConfirmedCancellationCase([
      confirmedCase("older", "2030-01-01T00:00:00.000Z"),
      { ...confirmedCase("cancelled", "2030-03-01T00:00:00.000Z"), status: BookingCaseStatus.CANCELLED },
      {
        ...confirmedCase("pending", "2030-04-01T00:00:00.000Z"),
        status: BookingCaseStatus.CANCELLATION_PENDING,
      },
      confirmedCase("latest", "2030-02-01T00:00:00.000Z"),
    ]);

    expect(selected.caseId).toBe("latest");
    expect(selected.confirmation?.confirmationId).toBe("LOC-latest");
  });

  it("fails when no confirmed appointment exists", () => {
    expect(() => selectLatestConfirmedCancellationCase([])).toThrow(
      /confirmed appointment/i,
    );
  });

  it("prioritizes an interrupted pending cancellation over older confirmed appointments", () => {
    const pending = {
      ...confirmedCase("pending", "2030-02-01T00:00:00.000Z"),
      status: BookingCaseStatus.CANCELLATION_PENDING,
      updatedAt: "2030-02-02T00:00:00.000Z",
    };

    expect(selectCancellationTargetCase([
      confirmedCase("older", "2030-01-01T00:00:00.000Z"),
      pending,
    ])).toMatchObject({
      caseId: "pending",
      status: BookingCaseStatus.CANCELLATION_PENDING,
    });
  });
});

function confirmedCase(caseId: string, confirmedAt: string): BookingCase {
  return {
    caseId,
    status: BookingCaseStatus.CONFIRMED,
    confirmation: {
      confirmationId: `LOC-${caseId}`,
      confirmedAt,
    },
  } as BookingCase;
}
