export const RUN_UNTIL_CHECKPOINTS = [
  "OPTIONS",
  "SLOT",
  "VERIFICATION",
  "VERIFICATION_FILLED",
  "REVIEW",
] as const;

export type RunUntilCheckpoint = (typeof RUN_UNTIL_CHECKPOINTS)[number];

/**
 * Empty input selects the unchanged complete workflow. Any non-empty value
 * must be explicit so a typo cannot weaken the final-submit stop.
 */
export function parseRunUntilCheckpoint(
  value: unknown,
): RunUntilCheckpoint | null {
  if (value === undefined || value === "") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  if (
    typeof value === "string" &&
    RUN_UNTIL_CHECKPOINTS.includes(value as RunUntilCheckpoint)
  ) {
    return value as RunUntilCheckpoint;
  }
  throw new TypeError("run-until checkpoint is invalid");
}
