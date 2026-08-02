import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { deriveProductionSubkeys } from "../src/app/production-subkeys.js";
import { SqliteScheduleStore } from "../src/scheduler/sqlite-schedule-store.js";
import { SqliteBookingCaseRepository } from "../src/storage/sqlite-booking-case-repository.js";

interface LiveRunConfig {
  readonly schemaVersion: 1 | 2;
  readonly caseId: string | null;
  readonly cases?: readonly { readonly applicantId: string; readonly caseId: string }[];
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
const cases = new SqliteBookingCaseRepository(
  databasePath,
  keys.state,
  { readOnly: true },
);
const schedules = new SqliteScheduleStore(databasePath, {
  encryptionKey: keys.state,
  readOnly: true,
});
try {
  const configured = config.cases ?? (
    config.caseId === null ? [] : [{ applicantId: "legacy", caseId: config.caseId }]
  );
  const bookingCases = (await Promise.all(configured.map(async (item) => ({
    ...item,
    bookingCase: await cases.get(item.caseId),
  })))).filter((item) => item.bookingCase !== null);
  const allQueued = await schedules.list();
  console.log(JSON.stringify({
    schemaVersion: 1,
    applicantCount: bookingCases.length,
    confirmedCount: bookingCases.filter(({ bookingCase }) =>
      bookingCase!.status === "CONFIRMED"
    ).length,
    queuedRuns: allQueued.filter(({ caseId }) =>
      configured.some((item) => item.caseId === caseId)
    ).length,
    cases: bookingCases.map(({ applicantId, bookingCase }) => ({
      applicant: createHash("sha256").update(applicantId).digest("hex").slice(0, 12),
      status: bookingCase!.status,
      nextRunAt: bookingCase!.nextRunAt,
      finalSubmitCount: bookingCase!.submission.count,
      receiptStatus: bookingCase!.receipt.status,
    })),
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
