import type { RunUntilCheckpoint } from "../adapters/index.js";

export interface RunUntilBatchPolicy {
  readonly threads: number;
  readonly disableConfirmedApplicant: boolean;
  readonly reconcileApplicantStatus: boolean;
}

export function createRunUntilBatchPolicy(
  runUntil: RunUntilCheckpoint | null,
  configuredThreads: number,
): RunUntilBatchPolicy {
  if (runUntil === null) {
    return {
      threads: configuredThreads,
      disableConfirmedApplicant: true,
      reconcileApplicantStatus: true,
    };
  }
  return {
    threads: 1,
    disableConfirmedApplicant: false,
    reconcileApplicantStatus: false,
  };
}
