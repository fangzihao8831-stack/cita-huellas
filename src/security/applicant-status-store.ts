import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

import { applicantCaseFingerprint } from "./applicant-case-fingerprint.js";
import { validateLocalApplicant } from "./local-applicant-source.js";

interface ApplicantDocument {
  readonly applicants: Array<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

/** Changes applicant.local.json atomically. Calls are serialized in this process. */
export class ApplicantStatusStore {
  #tail: Promise<void> = Promise.resolve();

  public constructor(private readonly source: string) {}

  public disable(applicantId: string, expectedFingerprint: string): Promise<void> {
    const queued = this.#tail.then(() =>
      this.#disable(applicantId, expectedFingerprint)
    );
    this.#tail = queued.catch(() => undefined);
    return queued;
  }

  async #disable(applicantId: string, expectedFingerprint: string): Promise<void> {
    if (typeof applicantId !== "string" || applicantId.trim() === "") {
      throw new Error("INVALID_APPLICANT_ID");
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(expectedFingerprint)) {
      throw new Error("INVALID_APPLICANT_FINGERPRINT");
    }
    const raw = JSON.parse(await readFile(this.source, "utf8")) as unknown;
    if (!isApplicantDocument(raw)) throw new Error("INVALID_APPLICANT_DOCUMENT");
    const matches = raw.applicants.filter(({ id }) => id === applicantId);
    if (matches.length === 0) return;
    if (matches.length !== 1) throw new Error("APPLICANT_NOT_UNIQUE");
    const applicant = validateLocalApplicant(matches[0]);
    if (applicantCaseFingerprint(applicant) !== expectedFingerprint) {
      throw new Error("APPLICANT_CHANGED");
    }
    const updated: ApplicantDocument = {
      ...raw,
      applicants: raw.applicants.map((entry) =>
        entry.id === applicantId ? { ...entry, enabled: false } : entry
      ),
    };
    const temporary = `${this.source}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await rename(temporary, this.source);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

function isApplicantDocument(value: unknown): value is ApplicantDocument {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Array.isArray((value as { applicants?: unknown }).applicants) &&
    (value as { applicants: unknown[] }).applicants.every((applicant) =>
      typeof applicant === "object" && applicant !== null && !Array.isArray(applicant) &&
      typeof (applicant as { id?: unknown }).id === "string" &&
      typeof (applicant as { enabled?: unknown }).enabled === "boolean"
    );
}
