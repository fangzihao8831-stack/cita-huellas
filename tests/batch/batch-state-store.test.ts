import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  BatchStateStore,
  findBoundBatchApplicantCheckpoint,
  type LiveBatchCheckpoint,
} from "../../src/batch/index.js";

describe("BatchStateStore", () => {
  it("returns null only when the state file does not exist", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-batch-state-missing-"));
    const store = new BatchStateStore(
      randomBytes(32),
      pathToFileURL(join(root, "missing.enc.json")).href,
    );

    await expect(store.load()).resolves.toBeNull();
  });

  it("propagates filesystem errors other than ENOENT", async () => {
    const store = new BatchStateStore(
      randomBytes(32),
      "https://fixture.invalid/batch-state.enc.json",
    );

    await expect(store.load()).rejects.toMatchObject({
      code: "ERR_INVALID_URL_SCHEME",
    });
  });

  it("restores queue order, eligibility and route cooldown state", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-batch-state-"));
    const key = randomBytes(32);
    const store = new BatchStateStore(
      key,
      pathToFileURL(join(root, "batch-state.enc.json")).href,
      () => new Date("2026-07-25T10:00:00.000Z"),
    );
    const checkpoint = {
      applicants: [{
        id: "A", enabled: true, leased: false,
        nextEligibleAt: 123, sequence: 4, confirmationPending: true,
        targetIndex: 2,
        targetEligibleAt: [1, 2, 3],
      }],
      routes: [{
        id: "PROXY_1", fingerprint: "abc", kind: "PROXY" as const,
        state: "COOLDOWN" as const,
        cooldownUntil: "2026-07-25T10:05:00.000Z", failureCount: 1,
      }],
    };
    await store.save(checkpoint);
    await expect(store.load()).resolves.toEqual(checkpoint);
  });

  it("does not restore confirmationPending from another prepared case", () => {
    const checkpoint: LiveBatchCheckpoint = {
      applicants: [{
        id: "A",
        binding: "sha256:old-case-binding",
        enabled: true,
        leased: false,
        nextEligibleAt: 123,
        sequence: 7,
        confirmationPending: true,
      }],
      routes: [],
    };
    expect(findBoundBatchApplicantCheckpoint(
      checkpoint,
      "A",
      "sha256:new-case-binding",
    )).toBeUndefined();
    expect(findBoundBatchApplicantCheckpoint(
      checkpoint,
      "A",
      "sha256:old-case-binding",
    )).toMatchObject({ confirmationPending: true, sequence: 7 });
  });

  it("does not restore legacy unbound applicant state", () => {
    const checkpoint: LiveBatchCheckpoint = {
      applicants: [{
        id: "A",
        enabled: true,
        leased: false,
        nextEligibleAt: 123,
        sequence: 7,
        confirmationPending: true,
      }],
      routes: [],
    };
    expect(findBoundBatchApplicantCheckpoint(
      checkpoint,
      "A",
      "sha256:new-case-binding",
    )).toBeUndefined();
  });
});
