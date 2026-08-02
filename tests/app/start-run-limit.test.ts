import { describe, expect, it } from "vitest";

import {
  createStartCaseScope,
  limitStartCases,
  parseStartCaseLimit,
  retainStartCaseScope,
} from "../../src/app/start-case-limit.js";

describe("start case scope", () => {
  it.each([undefined, "", "   "])(
    "uses all enabled applicants for %j",
    (value) => {
      expect(parseStartCaseLimit(value)).toBeNull();
    },
  );

  it.each([
    ["1", 1],
    ["5", 5],
    ["100", 100],
  ])("parses %s as the first %i enabled cases", (value, expected) => {
    expect(parseStartCaseLimit(value)).toBe(expected);
  });

  it.each([null, 1, "0", "-1", "1.5", "abc", "101", {}, []])(
    "rejects invalid task limit %j",
    (value) => {
      expect(() => parseStartCaseLimit(value)).toThrow(/case limit/i);
    },
  );

  it("keeps all enabled cases by default and otherwise selects the stable first N", () => {
    const cases = ["A", "B", "C"] as const;
    expect(limitStartCases(cases, null)).toBe(cases);
    expect(limitStartCases(cases, 1)).toEqual(["A"]);
    expect(limitStartCases(cases, 2)).toEqual(["A", "B"]);
    expect(cases).toEqual(["A", "B", "C"]);
  });

  it("freezes the selected applicants before receipt repair and never backfills later applicants", () => {
    const allCases = [
      { applicantId: "OLD", recoveryOnly: true },
      { applicantId: "A" },
      { applicantId: "B" },
    ] as const;
    const scope = createStartCaseScope(allCases, allCases.slice(1), 1);

    expect(scope.receiptRepairCases).toBe(allCases);
    expect(scope.selectedApplicantIds).toEqual(["A"]);
    expect(retainStartCaseScope(
      [{ applicantId: "B" }],
      scope.selectedApplicantIds,
    )).toEqual([]);
  });
});
