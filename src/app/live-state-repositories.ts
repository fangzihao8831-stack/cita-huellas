import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { BookingCase, ErrorKind } from "../domain/index.js";
import type { VerifiedPdfExporter } from "../receipt/index.js";
import type { SqliteScheduleStore } from "../scheduler/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../storage/index.js";
import { hasCompletedAppointmentReceipt } from "../batch/index.js";
import type { PreparedLiveCaseRepositories } from "./live-case-runner.js";
import { deriveProductionSubkeys } from "./production-subkeys.js";

export function createLiveStateRepositoryAdapter(input: {
  readonly localAppData: string;
  readonly bookingCaseKeyPath: string;
  readonly pdfExporter?: VerifiedPdfExporter;
  readonly scheduleStore?: SqliteScheduleStore;
}): PreparedLiveCaseRepositories {
  return {
    readCase: (caseId) =>
      withStateRepositories(input, ({ cases }) => cases.get(caseId)),
    readRunErrorKind: (runId) =>
      withStateRepositories(
        input,
        async ({ runs }) => (await runs.get(runId))?.errorKind ?? null,
      ),
    hasCompletedReceipt: (bookingCase) =>
      input.pdfExporter === undefined
        ? Promise.resolve(false)
        : hasCompletedAppointmentReceipt(bookingCase, input.pdfExporter),
    ...(input.scheduleStore === undefined
      ? {}
      : {
          discardUnclaimedForCase: async (caseId: string) => {
            await input.scheduleStore!.discardUnclaimedForCase(caseId);
          },
        }),
  };
}

async function withStateRepositories<T>(
  input: {
    readonly localAppData: string;
    readonly bookingCaseKeyPath: string;
  },
  operation: (repositories: {
    readonly cases: {
      get(id: string): Promise<BookingCase | null>;
    };
    readonly runs: {
      get(id: string): Promise<{ readonly errorKind: ErrorKind | null } | null>;
    };
  }) => Promise<T>,
): Promise<T> {
  const master = Buffer.from(
    (await readFile(input.bookingCaseKeyPath, "utf8")).trim(),
    "base64",
  );
  const keys = deriveProductionSubkeys(master);
  master.fill(0);
  const database = join(
    input.localAppData,
    "cita-huellas-assistant",
    "state.sqlite",
  );
  const cases = new SqliteBookingCaseRepository(database, keys.state);
  const runs = new SqliteBookingRunRepository(database, keys.state);
  try {
    return await operation({ cases, runs });
  } finally {
    cases.close();
    runs.close();
    keys.state.fill(0);
    keys.receipt.fill(0);
  }
}
