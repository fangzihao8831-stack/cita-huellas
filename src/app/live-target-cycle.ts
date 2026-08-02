import type { BatchAttemptResult } from "../batch/live-batch-coordinator.js";

export interface LiveTargetCursor {
  targetIndex: number;
  readonly targetCount: number;
  readonly targetEligibleAt: number[];
}

export function advanceLiveTarget(
  cursor: LiveTargetCursor,
  result: BatchAttemptResult,
  now: number,
  fallbackNextEligibleAt: number,
): BatchAttemptResult {
  if (
    !Number.isSafeInteger(cursor.targetIndex) ||
    !Number.isSafeInteger(cursor.targetCount) ||
    cursor.targetIndex < 0 ||
    cursor.targetCount <= 0 ||
    cursor.targetIndex >= cursor.targetCount ||
    cursor.targetEligibleAt.length !== cursor.targetCount ||
    cursor.targetEligibleAt.some((value) => !Number.isSafeInteger(value) || value < 0) ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(fallbackNextEligibleAt) ||
    now < 0 ||
    fallbackNextEligibleAt < now
  ) throw new Error("INVALID_TARGET_INDEX");
  if (result.outcome !== "NO_SLOTS") return result;
  cursor.targetEligibleAt[cursor.targetIndex] =
    result.nextEligibleAt ?? fallbackNextEligibleAt;

  for (let offset = 1; offset <= cursor.targetCount; offset += 1) {
    const index = (cursor.targetIndex + offset) % cursor.targetCount;
    if (cursor.targetEligibleAt[index]! <= now) {
      cursor.targetIndex = index;
      return { outcome: "NO_SLOTS", nextEligibleAt: now };
    }
  }

  let earliestIndex = 0;
  for (let index = 1; index < cursor.targetCount; index += 1) {
    if (cursor.targetEligibleAt[index]! < cursor.targetEligibleAt[earliestIndex]!) {
      earliestIndex = index;
    }
  }
  cursor.targetIndex = earliestIndex;
  return {
    outcome: "NO_SLOTS",
    nextEligibleAt: cursor.targetEligibleAt[earliestIndex]!,
  };
}
