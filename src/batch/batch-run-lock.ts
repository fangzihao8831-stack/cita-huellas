import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";

interface BatchRunLockRecord {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
}

interface BatchRunLockRow {
  readonly pid: number;
  readonly token: string;
  readonly started_at: string;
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

/**
 * The lock record lives in a tiny SQLite database. BEGIN IMMEDIATE serializes
 * stale-lock replacement, so two restart processes cannot both remove the same
 * stale file and acquire the lock.
 */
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

  const database = openLockDatabase(destination);
  try {
    database.exec("BEGIN IMMEDIATE");
    try {
      const existing = database.prepare(`
        SELECT pid, token, started_at
        FROM batch_run_lock
        WHERE singleton = 1
      `).get() as unknown as BatchRunLockRow | undefined;
      if (existing !== undefined && processAlive(existing.pid)) {
        database.exec("ROLLBACK");
        throw new BatchAlreadyRunningError();
      }
      database.prepare(`
        INSERT INTO batch_run_lock (
          singleton,
          pid,
          token,
          started_at
        ) VALUES (1, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          pid = excluded.pid,
          token = excluded.token,
          started_at = excluded.started_at
      `).run(record.pid, record.token, record.startedAt);
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }

  let released = false;
  return {
    path: destination,
    release: async () => {
      if (released) return;
      released = true;
      const releaseDatabase = openLockDatabase(destination);
      try {
        releaseDatabase.exec("BEGIN IMMEDIATE");
        try {
          releaseDatabase.prepare(`
            DELETE FROM batch_run_lock
            WHERE singleton = 1 AND pid = ? AND token = ?
          `).run(record.pid, record.token);
          releaseDatabase.exec("COMMIT");
        } catch (error) {
          if (releaseDatabase.isTransaction) releaseDatabase.exec("ROLLBACK");
          throw error;
        }
      } finally {
        releaseDatabase.close();
      }
    },
  };
}

function openLockDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS batch_run_lock (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        pid INTEGER NOT NULL CHECK (pid > 0),
        token TEXT NOT NULL CHECK (length(token) > 0),
        started_at TEXT NOT NULL
      ) STRICT;
    `);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
