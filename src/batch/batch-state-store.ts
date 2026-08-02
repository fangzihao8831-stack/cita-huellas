import { access } from "node:fs/promises";

import type { LiveBatchCheckpoint } from "./live-batch-coordinator.js";
import { EncryptedJsonStore } from "../security/index.js";

interface BatchStateEnvelope {
  readonly schemaVersion: 1;
  readonly checkpoint: LiveBatchCheckpoint;
  readonly updatedAt: string;
}

export type BatchApplicantCheckpoint =
  LiveBatchCheckpoint["applicants"][number];

export class BatchStateStore {
  readonly #store: EncryptedJsonStore;
  #tail: Promise<void> = Promise.resolve();

  public constructor(
    key: Buffer,
    private readonly uri: string,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.#store = new EncryptedJsonStore(key);
  }

  public async load(): Promise<LiveBatchCheckpoint | null> {
    if (!(await exists(this.uri))) return null;
    const envelope = await this.#store.read<BatchStateEnvelope>(this.uri);
    if (
      envelope.schemaVersion !== 1 ||
      !validCheckpoint(envelope.checkpoint) ||
      !Number.isFinite(Date.parse(envelope.updatedAt))
    ) throw new Error("INVALID_BATCH_STATE");
    return structuredClone(envelope.checkpoint);
  }

  public save(checkpoint: LiveBatchCheckpoint): Promise<void> {
    if (!validCheckpoint(checkpoint)) return Promise.reject(new Error("INVALID_BATCH_STATE"));
    const snapshot = structuredClone(checkpoint);
    const operation = this.#tail.then(async () => {
      const now = this.clock();
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
        throw new Error("INVALID_BATCH_STATE_CLOCK");
      }
      await this.#store.write(this.uri, {
        schemaVersion: 1,
        checkpoint: snapshot,
        updatedAt: now.toISOString(),
      } satisfies BatchStateEnvelope);
    });
    this.#tail = operation.catch(() => undefined);
    return operation;
  }
}

/**
 * Applicant state is reusable only for the exact prepared case. Legacy
 * checkpoints and checkpoints from another case remain readable for route
 * recovery, but their applicant flags are deliberately ignored.
 */
export function findBoundBatchApplicantCheckpoint(
  checkpoint: LiveBatchCheckpoint | null,
  applicantId: string,
  binding: string,
): BatchApplicantCheckpoint | undefined {
  if (
    typeof applicantId !== "string" ||
    applicantId === "" ||
    typeof binding !== "string" ||
    binding === ""
  ) throw new Error("INVALID_BATCH_APPLICANT_BINDING");
  return checkpoint?.applicants.find((applicant) =>
    applicant.id === applicantId && applicant.binding === binding
  );
}

async function exists(uri: string): Promise<boolean> {
  try {
    await access(new URL(uri));
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  return typeof value === "object" && value !== null && "code" in value;
}

function validCheckpoint(value: unknown): value is LiveBatchCheckpoint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<LiveBatchCheckpoint>;
  return Array.isArray(candidate.applicants) && Array.isArray(candidate.routes) &&
    candidate.applicants.every((applicant) =>
      typeof applicant.id === "string" && applicant.id !== "" &&
      (
        applicant.binding === undefined ||
        (typeof applicant.binding === "string" && applicant.binding !== "")
      ) &&
      typeof applicant.enabled === "boolean" &&
      typeof applicant.leased === "boolean" &&
      Number.isFinite(applicant.nextEligibleAt) &&
      Number.isSafeInteger(applicant.sequence) && applicant.sequence >= 0 &&
      (
        applicant.confirmationPending === undefined ||
        typeof applicant.confirmationPending === "boolean"
      ) &&
      (
        applicant.targetIndex === undefined ||
        (Number.isSafeInteger(applicant.targetIndex) && applicant.targetIndex >= 0)
      ) &&
      (
        applicant.targetEligibleAt === undefined ||
        (
          Array.isArray(applicant.targetEligibleAt) &&
          applicant.targetEligibleAt.length > 0 &&
          applicant.targetEligibleAt.every((value: unknown) =>
            typeof value === "number" && Number.isSafeInteger(value) && value >= 0
          )
        )
      )
    ) &&
    candidate.routes.every((route) =>
      typeof route.id === "string" && typeof route.fingerprint === "string" &&
      ["DIRECT", "PROXY"].includes(route.kind) &&
      ["AVAILABLE", "IN_USE", "COOLDOWN", "DISABLED"].includes(route.state) &&
      (route.cooldownUntil === null || Number.isFinite(Date.parse(route.cooldownUntil))) &&
      Number.isSafeInteger(route.failureCount) && route.failureCount >= 0
    );
}
