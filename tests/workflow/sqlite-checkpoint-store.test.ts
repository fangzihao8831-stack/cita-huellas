import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PageState } from "../../src/domain/index.js";
import { LeaseLostError, SqliteLeaseRepository } from "../../src/lease/index.js";
import { SqliteCheckpointStore } from "../../src/workflow/sqlite-checkpoint-store.js";

describe("SqliteCheckpointStore", () => {
  it("persists a sanitized checkpoint and rejects a stale worker", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "cita-checkpoint-")), "state.sqlite");
    const leases = new SqliteLeaseRepository(path);
    const oldLease = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-a",
      workerId: "worker-a",
      now: 1_000,
      ttlMs: 5_000,
    });
    const store = new SqliteCheckpointStore(path);
    await store.save(
      oldLease,
      {
        state: PageState.PROVINCE,
        handlerId: "province-handler",
        marker: "province-selected",
        fingerprint: "sha256:sanitized",
        transition: 1,
      },
      1_001,
    );
    await expect(
      store.save(
        { ...oldLease, workerId: "worker-forged" },
        {
          state: PageState.PROCEDURE,
          handlerId: "forged-worker",
          marker: "forged",
          fingerprint: "sha256:forged",
          transition: 2,
        },
        1_002,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    store.close();

    const restarted = new SqliteCheckpointStore(path);
    expect(await restarted.load(oldLease, 1_002)).toMatchObject({
      state: PageState.PROVINCE,
      transition: 1,
    });
    await expect(
      restarted.load({ ...oldLease, workerId: "worker-forged" }, 1_002),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const takeover = await leases.acquire({
      bookingCaseId: "case-1",
      runId: "run-b",
      workerId: "worker-b",
      now: 6_000,
      ttlMs: 5_000,
    });
    await expect(
      restarted.save(
        oldLease,
        {
          state: PageState.PROCEDURE,
          handlerId: "old-worker",
          marker: "stale",
          fingerprint: "sha256:stale",
          transition: 2,
        },
        6_001,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await expect(restarted.load(oldLease, 6_001)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    await expect(restarted.load(takeover, 6_001)).resolves.toBeNull();
    restarted.close();
    leases.close();
  });
});
