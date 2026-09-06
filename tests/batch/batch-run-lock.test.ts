import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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

  it("does not let a stale contender remove a replacement installed after its read", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-batch-lock-race-"));
    const path = join(directory, "batch.lock");
    const bRead = join(directory, "b-read");
    const gate = join(directory, "release-b");
    const aAcquired = join(directory, "a-acquired");
    const aRelease = join(directory, "release-a");
    const aResult = join(directory, "a-result");
    const bResult = join(directory, "b-result");
    const stalePid = confirmedExitedPid();
    await seedLock(path, stalePid, "stale");

    const module = pathToFileURL(
      join(process.cwd(), "src", "batch", "batch-run-lock.ts"),
    ).href;
    const script = staleReplacementRaceScript(module, aAcquired, stalePid);
    const b = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script,
        path, bRead, gate, aRelease, bResult, "b"],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );
    const bOutcome = readChildResult(b);
    void bOutcome.catch(() => undefined);
    let a: ReturnType<typeof spawn> | undefined;
    let aOutcome!: Promise<ChildLockResult>;
    try {
      await waitForFile(bRead);
      a = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", script,
          path, bRead, gate, aRelease, aResult, "a"],
        { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
      );
      aOutcome = readChildResult(a);
      void aOutcome.catch(() => undefined);
      await waitForFile(aAcquired);
      await writeFile(gate, "go", { flag: "wx" });
      await waitForFile(bResult);

      const bOutcomeResult = await bOutcome;
      expect(bOutcomeResult).toMatchObject({ status: "rejected", message: "BATCH_ALREADY_RUNNING" });
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ token: "a" });
      expect(a?.pid).toBeTypeOf("number");
      expect(JSON.parse(await readFile(path, "utf8")).pid).toBe(a?.pid);

      await writeFile(aRelease, "go", { flag: "wx" });
      const outcomes = [await aOutcome, bOutcomeResult];
      expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      expect(outcomes.filter(({ status }) => status === "rejected")).toHaveLength(1);
      expect(outcomes.find(({ status }) => status === "rejected"))
        .toMatchObject({ message: "BATCH_ALREADY_RUNNING" });
    } finally {
      const bExit = waitForChildExit(b);
      if (b.exitCode === null && b.signalCode === null) b.kill("SIGKILL");
      await bExit.catch(() => undefined);
      if (a !== undefined) {
        const aExit = waitForChildExit(a);
        if (a.exitCode === null && a.signalCode === null) a.kill("SIGKILL");
        await aExit.catch(() => undefined);
      }
    }
  }, 15_000);

  it("releases the batch claim after its child owner is forcibly terminated", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-batch-lock-claim-crash-"));
    const resourceKey = join(directory, "batch.lock.claim");
    const held = join(directory, "claim-held");
    const acquired = join(directory, "claim-reacquired");
    const module = pathToFileURL(
      join(process.cwd(), "src", "browser", "persistence", "persistent-profile-lease.ts"),
    ).href;
    const script = claimCrashRecoveryScript(module);
    const holder = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script,
        resourceKey, held, "holder"],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );
    const holderExit = waitForChildExit(holder);
    let waiter: ReturnType<typeof spawn> | undefined;
    let waiterOutcome!: Promise<ChildLockResult>;
    try {
      await waitForFile(held);
      expect(holder.kill("SIGKILL")).toBe(true);
      await holderExit;

      waiter = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", script,
          resourceKey, acquired, "waiter"],
        { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
      );
      waiterOutcome = readChildResult(waiter);
      void waiterOutcome.catch(() => undefined);
      await waitForFile(acquired);
      await expect(waiterOutcome).resolves.toMatchObject({
        status: "fulfilled",
        label: "waiter",
      });
    } finally {
      if (waiter !== undefined) {
        const waiterExit = waitForChildExit(waiter);
        if (waiter.exitCode === null && waiter.signalCode === null) {
          waiter.kill("SIGKILL");
        }
        await waiterExit.catch(() => undefined);
      }
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill("SIGKILL");
      }
      await holderExit.catch(() => undefined);
    }
  }, 15_000);
});

async function seedLock(path: string, pid: number, token: string): Promise<void> {
  await writeFile(path, JSON.stringify({
    pid,
    token,
    startedAt: "2026-07-20T10:00:00.000Z",
  }));
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForFile(path: string, timeoutMilliseconds = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    try {
      await readFile(path, "utf8");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await wait(5);
    }
  }
  throw new Error(`TEST_FILE_WAIT_TIMEOUT:${path}`);
}

function confirmedExitedPid(): number {
  for (let candidate = 999_999; candidate >= 999_900; candidate -= 1) {
    if (!isProcessAlive(candidate)) return candidate;
  }
  throw new Error("TEST_NO_CONFIRMED_EXITED_PID");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function staleReplacementRaceScript(
  module: string,
  aAcquired: string,
  stalePid: number,
): string {
  return `
import { existsSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { acquireBatchRunLock } from ${JSON.stringify(module)};

const [, lockPath, bRead, gate, aRelease, resultPath, label] = process.argv;
const stalePid = ${stalePid};
const pid = process.pid;
const waitFor = async (path) => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      await readFile(path, "utf8");
      return;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw new Error("CROSS_PROCESS_BARRIER_TIMEOUT");
};

const processAlive = (candidatePid) => {
  if (candidatePid === stalePid) {
    if (label === "b") {
      writeFileSync(bRead, "read", { flag: "wx" });
      const signal = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(gate)) Atomics.wait(signal, 0, 0, 5);
    }
    return false;
  }
  try {
    process.kill(candidatePid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

try {
  const lock = await acquireBatchRunLock(lockPath, {
    pid,
    tokenFactory: () => label,
    processAlive,
  });
  if (label === "a") {
    await writeFile(${JSON.stringify(aAcquired)}, "acquired", { flag: "wx" });
    await waitFor(aRelease);
  }
  await lock.release();
  await writeFile(resultPath, "fulfilled", { flag: "wx" });
  console.log(JSON.stringify({ status: "fulfilled", label }));
} catch (error) {
  await writeFile(resultPath, "rejected", { flag: "wx" });
  console.log(JSON.stringify({
    status: "rejected",
    label,
    message: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 2;
}
`;
}

function claimCrashRecoveryScript(module: string): string {
  return `
import { writeFile } from "node:fs/promises";
import { acquireFileLease } from ${JSON.stringify(module)};

const [, resourceKey, marker, label] = process.argv;
const endpointSecret = new TextEncoder().encode("cita-huellas-batch-lock-claim-v1");

try {
  const lease = await acquireFileLease(resourceKey, {
    busyError: "BATCH_LOCK_CLAIM_BUSY",
    endpointSecret,
    waitMilliseconds: 5_000,
  });
  await writeFile(marker, label, { flag: "wx" });
  if (label === "holder") await new Promise(() => undefined);
  await lease.release();
  console.log(JSON.stringify({ status: "fulfilled", label }));
} catch (error) {
  console.log(JSON.stringify({
    status: "rejected",
    label,
    message: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 2;
}
`;
}

interface ChildLockResult {
  readonly status: "fulfilled" | "rejected";
  readonly label: string;
  readonly message?: string;
}

function readChildResult(child: ReturnType<typeof spawn>): Promise<ChildLockResult> {
  let output = "";
  child.stdout?.on("data", (chunk: Buffer | string) => { output += chunk.toString(); });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      const line = output.trim().split(/\r?\n/).at(-1);
      if (line === undefined || line === "") {
        reject(new Error(`CHILD_LOCK_NO_RESULT:${code ?? -1}`));
        return;
      }
      try {
        resolve(JSON.parse(line) as ChildLockResult);
      } catch (error) {
        reject(new Error(`CHILD_LOCK_INVALID_RESULT:${line}`, { cause: error }));
      }
    });
  });
}

function waitForChildExit(
  child: ReturnType<typeof spawn>,
  timeoutMilliseconds = 5_000,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error("CHILD_LOCK_EXIT_TIMEOUT")));
    }, timeoutMilliseconds);
    child.once("error", (error) => {
      finish(() => reject(error));
    });
    child.once("close", (code) => {
      finish(() => resolve(code));
    });
    if (child.exitCode !== null || child.signalCode !== null) {
      finish(() => resolve(child.exitCode));
    }
  });
}
