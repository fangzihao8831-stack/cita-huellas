import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";

interface BatchRunLockRecord {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
}

export interface BatchRunLock {
  readonly path: string;
  release(): Promise<void>;
}

export interface AcquireBatchRunLockOptions {
  readonly pid?: number;
  readonly tokenFactory?: () => string;
  readonly clock?: () => Date;
  readonly processAlive?: (pid: number) => boolean;
}

export class BatchAlreadyRunningError extends Error {
  public constructor() {
    super("BATCH_ALREADY_RUNNING");
    this.name = "BatchAlreadyRunningError";
  }
}

/** A single small lock file prevents two local batches from running together. */
export async function acquireBatchRunLock(
  path: string,
  options: AcquireBatchRunLockOptions = {},
): Promise<BatchRunLock> {
  const destination = resolve(path);
  const pid = options.pid ?? process.pid;
  const clock = options.clock ?? (() => new Date());
  const processAlive = options.processAlive ?? isProcessAlive;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("INVALID_BATCH_LOCK_PID");
  const startedAt = clock();
  if (!(startedAt instanceof Date) || !Number.isFinite(startedAt.getTime())) {
    throw new Error("INVALID_BATCH_LOCK_CLOCK");
  }
  const token = (options.tokenFactory ?? randomUUID)();
  if (typeof token !== "string" || token.trim() === "") {
    throw new Error("INVALID_BATCH_LOCK_TOKEN");
  }
  const record: BatchRunLockRecord = {
    pid,
    token,
    startedAt: startedAt.toISOString(),
  };
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });

  while (true) {
    try {
      const handle = await open(destination, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const existing = await readLockRecord(destination);
      if (existing !== null && processAlive(existing.pid)) {
        throw new BatchAlreadyRunningError();
      }
      const stale = `${destination}.stale.${randomUUID()}`;
      try {
        await rename(destination, stale);
        await rm(stale, { force: true });
      } catch (renameError) {
        if (!hasCode(renameError, "ENOENT")) throw renameError;
      }
    }
  }

  let released = false;
  return {
    path: destination,
    release: async () => {
      if (released) return;
      released = true;
      const current = await readLockRecord(destination);
      if (current?.pid === record.pid && current.token === record.token) {
        await rm(destination, { force: true });
      }
    },
  };
}

async function readLockRecord(path: string): Promise<BatchRunLockRecord | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (
    !Number.isSafeInteger(value.pid) ||
    (value.pid as number) <= 0 ||
    typeof value.token !== "string" ||
    value.token.trim() === "" ||
    typeof value.startedAt !== "string" ||
    !Number.isFinite(Date.parse(value.startedAt))
  ) return null;
  return {
    pid: value.pid as number,
    token: value.token,
    startedAt: value.startedAt,
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { code?: unknown }).code === code;
}
