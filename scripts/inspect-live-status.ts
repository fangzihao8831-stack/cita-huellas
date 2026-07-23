import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { deriveProductionSubkeys } from "../src/app/index.js";
import { SqliteScheduleStore } from "../src/scheduler/index.js";
import { SqliteBookingCaseRepository } from "../src/storage/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly bookingCaseKeyPath: string;
}

const localAppData = requireEnvironment("LOCALAPPDATA");
const config = JSON.parse(
  await readFile(
    join(localAppData, "cita-huellas-assistant", "live", "run-config.json"),
    "utf8",
  ),
) as LiveRunConfig;
const masterKey = Buffer.from(
  (await readFile(config.bookingCaseKeyPath, "utf8")).trim(),
  "base64",
);
const keys = deriveProductionSubkeys(masterKey);
masterKey.fill(0);
const databasePath = join(localAppData, "cita-huellas-assistant", "state.sqlite");
const cases = new SqliteBookingCaseRepository(databasePath, keys.state);
const schedules = new SqliteScheduleStore(databasePath, {
  encryptionKey: keys.state,
});
try {
  const bookingCase = await cases.get(config.caseId);
  if (bookingCase === null) throw new Error("durable live case is missing");
  const queued = (await schedules.list()).filter(
    ({ caseId }) => caseId === bookingCase.caseId,
  );
  console.log(JSON.stringify({
    schemaVersion: 1,
    status: bookingCase.status,
    nextRunAt: bookingCase.nextRunAt,
    finalSubmitCount: bookingCase.submission.count,
    queuedRuns: queued.length,
    latestQueueReason: queued.at(-1)?.reason ?? null,
  }));
} finally {
  cases.close();
  schedules.close();
  keys.state.fill(0);
  keys.receipt.fill(0);
}

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
