export function configuredBatchInspectionHoldMs(
  value: string | undefined,
): number {
  if (value === undefined || value.trim() === "") return 0;
  const milliseconds = Number(value);
  if (milliseconds === 0) return 0;
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 1_000 ||
    milliseconds > 600_000
  ) {
    throw new Error("CITA_LIVE_INSPECTION_HOLD_MS_INVALID");
  }
  return milliseconds;
}
