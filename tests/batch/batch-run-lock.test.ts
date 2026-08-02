import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  BatchAlreadyRunningError,
  acquireBatchRunLock,
} from "../../src/batch/batch-run-lock.js";

describe("batch run lock", () => {
  it("allows only one batch process and releases idempotently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-batch-lock-"));
    const path = join(directory, "batch.lock");
    const first = await acquireBatchRunLock(path, {
      pid: 123,
      tokenFactory: () => "first",
      processAlive: (pid) => pid === 123,
    });
    await expect(acquireBatchRunLock(path, {
      pid: 456,
      tokenFactory: () => "second",
      processAlive: (pid) => pid === 123,
    })).rejects.toBeInstanceOf(BatchAlreadyRunningError);

    await first.release();
    await first.release();
    const second = await acquireBatchRunLock(path, {
      pid: 456,
      tokenFactory: () => "second",
      processAlive: () => false,
    });
    await second.release();
  });

  it("reclaims a stale lock", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-batch-lock-"));
    const path = join(directory, "batch.lock");
    await seedLock(path, 999_999, "stale");
    const lock = await acquireBatchRunLock(path, {
      pid: 789,
      tokenFactory: () => "replacement",
      processAlive: () => false,
    });
    await lock.release();
  });

  it("atomically lets only one process replace a stale lock", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-batch-lock-"));
    const path = join(directory, "batch.lock");
    await seedLock(path, 999_999, "stale");

    const acquired = await Promise.allSettled([
      acquireBatchRunLock(path, {
        pid: 101,
        tokenFactory: () => "first",
        processAlive: (pid) => pid === 101 || pid === 202,
      }),
      acquireBatchRunLock(path, {
        pid: 202,
        tokenFactory: () => "second",
        processAlive: (pid) => pid === 101 || pid === 202,
      }),
    ]);

    expect(acquired.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(acquired.filter(({ status }) => status === "rejected")).toHaveLength(1);
    for (const result of acquired) {
      if (result.status === "fulfilled") await result.value.release();
      else expect(result.reason).toBeInstanceOf(BatchAlreadyRunningError);
    }
  });
});

async function seedLock(path: string, pid: number, token: string): Promise<void> {
  await writeFile(path, JSON.stringify({
    pid,
    token,
    startedAt: "2026-07-20T10:00:00.000Z",
  }));
}
