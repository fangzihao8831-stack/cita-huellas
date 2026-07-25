import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  ApplicantStatusStore,
  applicantCaseFingerprint,
} from "../../src/security/index.js";

describe("ApplicantStatusStore", () => {
  it("serializes simultaneous disables in the plaintext source", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-status-"));
    const source = join(root, "applicant.local.json");
    const journalPath = join(root, "applicant-status-transaction.json");
    await writeFile(
      source,
      JSON.stringify({ applicants: [applicant("A"), applicant("B")] }),
    );
    const store = new ApplicantStatusStore({ source, journalPath });

    await Promise.all([
      store.disable("A", applicantCaseFingerprint(applicant("A"))),
      store.disable("B", applicantCaseFingerprint(applicant("B"))),
    ]);

    const local = JSON.parse(await readFile(source, "utf8")) as {
      applicants: Array<{ enabled: boolean }>;
    };
    expect(local.applicants.map(({ enabled }) => enabled)).toEqual([false, false]);
    await expect(exists(journalPath)).resolves.toBe(false);
  });

  it("replays a surviving journal after an interrupted disable", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-status-recovery-"));
    const source = join(root, "applicant.local.json");
    const journalPath = join(root, "applicant-status-transaction.json");
    await writeFile(source, JSON.stringify({ applicants: [applicant("A")] }));

    let injected = false;
    const interrupted = new ApplicantStatusStore({
      source,
      journalPath,
      transactionHook: (phase) => {
        if (phase === "JOURNAL_WRITTEN" && !injected) {
          injected = true;
          throw new Error("INJECTED_PROCESS_STOP");
        }
      },
    });

    await expect(
      interrupted.disable("A", applicantCaseFingerprint(applicant("A"))),
    ).rejects.toThrow("INJECTED_PROCESS_STOP");
    expect(
      (JSON.parse(await readFile(source, "utf8")) as {
        applicants: Array<{ enabled: boolean }>;
      }).applicants[0]!.enabled,
    ).toBe(true);
    await expect(exists(journalPath)).resolves.toBe(true);

    await new ApplicantStatusStore({ source, journalPath }).reconcile();

    expect(
      (JSON.parse(await readFile(source, "utf8")) as {
        applicants: Array<{ enabled: boolean }>;
      }).applicants[0]!.enabled,
    ).toBe(false);
    await expect(exists(journalPath)).resolves.toBe(false);
  });

  it("clears a surviving journal when the applicant was deleted", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-status-deleted-"));
    const source = join(root, "applicant.local.json");
    const journalPath = join(root, "applicant-status-transaction.json");
    await writeFile(source, JSON.stringify({ applicants: [applicant("B")] }));
    await writeFile(journalPath, JSON.stringify({
      schemaVersion: 1,
      operation: "DISABLE",
      applicantId: "A",
    }));

    await new ApplicantStatusStore({ source, journalPath }).reconcile();

    expect(JSON.parse(await readFile(source, "utf8"))).toEqual({
      applicants: [applicant("B")],
    });
    await expect(exists(journalPath)).resolves.toBe(false);
  });

  it("does not disable replacement details that reuse the same id", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-status-replaced-"));
    const source = join(root, "applicant.local.json");
    const journalPath = join(root, "applicant-status-transaction.json");
    const original = applicant("A");
    await writeFile(source, JSON.stringify({ applicants: [original] }));

    const interrupted = new ApplicantStatusStore({
      source,
      journalPath,
      transactionHook: (phase) => {
        if (phase === "JOURNAL_WRITTEN") throw new Error("INJECTED_PROCESS_STOP");
      },
    });
    await expect(
      interrupted.disable("A", applicantCaseFingerprint(original)),
    ).rejects.toThrow("INJECTED_PROCESS_STOP");

    const replacement = {
      ...original,
      fullName: "REPLACEMENT PERSON",
      documentNumber: "DOC-REPLACEMENT",
      email: "replacement@example.test",
    };
    await writeFile(source, JSON.stringify({ applicants: [replacement] }));
    await new ApplicantStatusStore({ source, journalPath }).reconcile();

    expect(JSON.parse(await readFile(source, "utf8"))).toEqual({
      applicants: [replacement],
    });
    await expect(exists(journalPath)).resolves.toBe(false);
  });

  it("does not replay a transaction against another workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-status-workspace-"));
    const firstSource = join(root, "first", "applicant.local.json");
    const secondSource = join(root, "second", "applicant.local.json");
    const journalPath = join(root, "applicant-status-transaction.json");
    await Promise.all([
      mkdir(join(root, "first"), { recursive: true }),
      mkdir(join(root, "second"), { recursive: true }),
    ]);
    const current = applicant("A");
    await writeFile(firstSource, JSON.stringify({ applicants: [current] }));
    await writeFile(secondSource, JSON.stringify({ applicants: [current] }));

    const interrupted = new ApplicantStatusStore({
      source: firstSource,
      journalPath,
      transactionHook: (phase) => {
        if (phase === "JOURNAL_WRITTEN") throw new Error("INJECTED_PROCESS_STOP");
      },
    });
    await expect(
      interrupted.disable("A", applicantCaseFingerprint(current)),
    ).rejects.toThrow("INJECTED_PROCESS_STOP");

    await new ApplicantStatusStore({
      source: secondSource,
      journalPath,
    }).reconcile();

    expect(JSON.parse(await readFile(secondSource, "utf8"))).toEqual({
      applicants: [current],
    });
    await expect(exists(journalPath)).resolves.toBe(false);
  });
});

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function applicant(id: string) {
  return {
    id,
    enabled: true,
    fullName: `PERSON ${id}`,
    documentType: "NIE",
    documentNumber: `DOC-${id}`,
    email: `${id.toLowerCase()}@example.test`,
    phone: "000000000",
    nationality: "TEST",
    province: "ASTURIAS",
    procedure: "POLICIA - TOMA DE HUELLAS",
  };
}
