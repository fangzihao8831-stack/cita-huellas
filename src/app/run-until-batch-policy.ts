import type { RunUntilCheckpoint } from "../adapters/run-until-policy.js";

export interface RunUntilBatchPolicy {
  readonly threads: number;
  readonly disableConfirmedApplicant: boolean;
}

export function createRunUntilBatchPolicy(
  runUntil: RunUntilCheckpoint | null,
  configuredThreads: number,
): RunUntilBatchPolicy {
  if (runUntil === null) {
    return {
      threads: configuredThreads,
      disableConfirmedApplicant: true,
    };
  }
  return {
    threads: 1,
    disableConfirmedApplicant: false,
  };
}
