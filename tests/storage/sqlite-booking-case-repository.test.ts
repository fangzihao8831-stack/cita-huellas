import { randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  createAuthorizationRecord,
  createBookingCase,
  recordAppointmentConfirmation,
  ConfirmationSource,
} from "../../src/domain/index.js";
import {
  LeaseLostError,
  SqliteLeaseRepository,
  leaseStorageKey,
} from "../../src/lease/index.js";
import {
  applicantReference,
  intentFingerprint,
} from "../../src/security/authorization-verifier.js";
import {
  FinalSubmitAuthorizationError,
  PersistentBookingCaseContractMismatchError,
  SqliteBookingCaseRepository,
  StoredBookingCaseIntegrityError,
  SubmissionInvariantError,
} from "../../src/storage/index.js";

const NOW = Date.parse("2026-07-20T12:00:00.000Z");

function makeCase(caseId = "private-case-id") {
  const bookingCase = createBookingCase({
    caseId,
    documentType: "NIE",
    documentNumber: "TEST-DOCUMENT",
    fullName: "PRIVATE FIXTURE PERSON",
    nationality: "TEST",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "TOMA DE HUELLAS",
    acceptableOffices: [],
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  });
  bookingCase.authorizationRecord = createAuthorizationRecord({
    schemaVersion: "1",
    authorizationId: "auth-1",
    bookingCaseId: caseId,
    applicantRef: applicantReference(bookingCase),
    operation: AppointmentIntent.CREATE_NEW,
    intentFingerprint: intentFingerprint(bookingCase),
    allowWebsiteNavigation: true,
    allowFinalSubmit: true,
    issuedAt: "2026-07-20T09:00:00.000Z",
    expiresAt: "2026-07-21T10:00:00.000Z",
    revokedAt: null,
  });
  return bookingCase;
}

async function setup() {
  const path = join(await mkdtemp(join(tmpdir(), "cita-cases-")), "state.sqlite");
  const leases = new SqliteLeaseRepository(path);
  const lease = await leases.acquire({
    bookingCaseId: "private-case-id",
    runId: "run-a",
    workerId: "worker-a",
    now: NOW,
    ttlMs: 3 * 24 * 60 * 60 * 1_000,
  });
  const repository = new SqliteBookingCaseRepository(path, randomBytes(32));
  return { path, leases, lease, repository };
}

describe("SqliteBookingCaseRepository", () => {
  it("imports a gate contract once and loads durable state as restart truth", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "cita-cases-")), "state.sqlite");
    const key = randomBytes(32);
    const initial = makeCase();
    const first = new SqliteBookingCaseRepository(path, key);

    expect(await first.importOrLoadContract(initial)).toEqual(initial);
    first.close();

    const leases = new SqliteLeaseRepository(path);
    const lease = await leases.acquire({
      bookingCaseId: initial.caseId,
      runId: "run-restart",
      workerId: "worker-restart",
      now: NOW,
      ttlMs: 60_000,
    });
    const writer = new SqliteBookingCaseRepository(path, key);
    const confirmed = recordAppointmentConfirmation(initial, {
      confirmationId: "durable-confirmation",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:01.000Z",
      appointmentAt: null,
    });
    const saved = await writer.save(confirmed, 0, lease, NOW + 1);
    writer.close();
    leases.close();

    const restarted = new SqliteBookingCaseRepository(path, key);
    const loaded = await restarted.importOrLoadContract(initial);
    expect(loaded).toEqual(saved);
    expect(loaded).toMatchObject({
      status: BookingCaseStatus.CONFIRMED,
      revision: 1,
      confirmation: { confirmationId: "durable-confirmation" },
    });
    restarted.close();
  });

  it("rejects an immutable gate-contract mismatch without overwriting durable state", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "cita-cases-")), "state.sqlite");
    const key = randomBytes(32);
    const repository = new SqliteBookingCaseRepository(path, key);
    const initial = makeCase();
    await repository.importOrLoadContract(initial);
    const mismatched = structuredClone(initial);
    mismatched.procedure = "DIFFERENT CONTRACT";

    await expect(
      repository.importOrLoadContract(mismatched),
    ).rejects.toBeInstanceOf(PersistentBookingCaseContractMismatchError);
    expect(await repository.get(initial.caseId)).toEqual(initial);
    repository.close();
  });

  it("requires a 256-bit encryption key", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "cita-cases-")), "state.sqlite");
    expect(() => new SqliteBookingCaseRepository(path, Buffer.alloc(31))).toThrow(
      /32 bytes/i,
    );
  });

  it("supports status reads through a database-enforced read-only connection", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "cita-cases-")), "state.sqlite");
    const key = randomBytes(32);
    const writer = new SqliteBookingCaseRepository(path, key);
    const initial = makeCase();
    await writer.importOrLoadContract(initial);
    writer.close();
    const before = await readFile(path);

    const reader = new SqliteBookingCaseRepository(path, key, {
      readOnly: true,
    });
    await expect(reader.get(initial.caseId)).resolves.toEqual(initial);
    await expect(
      reader.importOrLoadContract(makeCase("read-only-new-case")),
    ).rejects.toThrow(/read.?only/i);
    reader.close();

    expect(await readFile(path)).toEqual(before);
  });

  it("persists encrypted case data behind the exact durable lease fence", async () => {
    const { path, leases, lease, repository } = await setup();
    await repository.insert(makeCase(), lease, NOW + 1);
    expect(await repository.get("private-case-id")).toMatchObject({
      caseId: "private-case-id",
      revision: 0,
    });
    const raw = await readFile(path);
    expect(raw.includes(Buffer.from("PRIVATE FIXTURE PERSON"))).toBe(false);
    expect(raw.includes(Buffer.from("TEST-DOCUMENT"))).toBe(false);
    repository.close();
    leases.close();
  });

  it("rejects generic submission fence changes and reserves submit once", async () => {
    const { leases, lease, repository } = await setup();
    await repository.insert(makeCase(), lease, NOW + 1);
    const forged = (await repository.get("private-case-id"))!;
    forged.submission = {
      count: 1,
      dispatchedAt: "2026-07-20T10:01:00.000Z",
      dispatchedByRunId: "run-a",
    };
    await expect(repository.save(forged, 0, lease, NOW + 2)).rejects.toBeInstanceOf(
      SubmissionInvariantError,
    );
    await repository.reserveFinalSubmit(
      "private-case-id",
      lease,
      "2026-07-20T12:00:00.002Z",
      NOW + 2,
    );
    await expect(
      repository.reserveFinalSubmit(
        "private-case-id",
        lease,
        "2026-07-20T12:00:00.003Z",
        NOW + 3,
      ),
    ).rejects.toThrow(/already been dispatched/i);
    repository.close();
    leases.close();
  });

  it("enforces duplicate insert and revision conflicts under the lease fence", async () => {
    const { leases, lease, repository } = await setup();
    await repository.insert(makeCase(), lease, NOW + 1);
    await expect(repository.insert(makeCase(), lease, NOW + 2)).rejects.toThrow(
      /already exists/i,
    );
    const current = (await repository.get("private-case-id"))!;
    await expect(repository.save(current, 1, lease, NOW + 3)).rejects.toThrow(
      /revision/i,
    );
    repository.close();
    leases.close();
  });

  it("fences a former worker after expiry takeover", async () => {
    const { leases, lease, repository } = await setup();
    await repository.insert(makeCase(), lease, NOW + 1);
    await leases.acquire({
      bookingCaseId: "private-case-id",
      runId: "run-b",
      workerId: "worker-b",
      now: NOW + 3 * 24 * 60 * 60 * 1_000,
      ttlMs: 5_000,
    });
    const current = (await repository.get("private-case-id"))!;
    await expect(
      repository.save(
        current,
        0,
        lease,
        NOW + 3 * 24 * 60 * 60 * 1_000 + 1,
      ),
    ).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    repository.close();
    leases.close();
  });

  it("rejects a forged fence for another worker even when run and version match", async () => {
    const { leases, lease, repository } = await setup();
    await expect(
      repository.insert(
        makeCase(),
        { ...lease, workerId: "worker-forged" },
        NOW + 1,
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(await repository.get("private-case-id")).toBeNull();
    repository.close();
    leases.close();
  });

  it("re-verifies the latest encrypted BookingCase authorization inside submit reservation", async () => {
    const { leases, lease, repository } = await setup();
    await repository.insert(makeCase(), lease, NOW + 1);
    const changed = (await repository.get("private-case-id"))!;
    changed.provincePreference = "BARCELONA";
    await repository.save(changed, 0, lease, NOW + 2);

    await expect(
      repository.reserveFinalSubmit(
        "private-case-id",
        lease,
        "2026-07-20T12:00:00.003Z",
        NOW + 3,
      ),
    ).rejects.toMatchObject({
      name: "FinalSubmitAuthorizationError",
      reason: "INTENT_MISMATCH",
    } satisfies Partial<FinalSubmitAuthorizationError>);

    expect(await repository.get("private-case-id")).toMatchObject({
      revision: 1,
      submission: {
        count: 0,
        dispatchedAt: null,
        dispatchedByRunId: null,
      },
    });
    repository.close();
    leases.close();
  });

  it("does not write a submission when authorization expires before reservation", async () => {
    const { leases, lease, repository } = await setup();
    const bookingCase = makeCase();
    bookingCase.authorizationRecord!.expiresAt = "2026-07-20T11:00:00.000Z";
    await repository.insert(bookingCase, lease, NOW + 1);

    await expect(
      repository.reserveFinalSubmit(
        "private-case-id",
        lease,
        "2026-07-20T12:00:00.002Z",
        NOW + 2,
      ),
    ).rejects.toMatchObject({ reason: "EXPIRED" });
    expect((await repository.get("private-case-id"))!.submission.count).toBe(0);
    repository.close();
    leases.close();
  });

  it("rejects cross-row ciphertext substitution and independent-column tampering", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "cita-cases-")), "state.sqlite");
    const key = randomBytes(32);
    const leases = new SqliteLeaseRepository(path);
    const leaseA = await leases.acquire({
      bookingCaseId: "case-a",
      runId: "run-a",
      workerId: "worker-a",
      now: NOW,
      ttlMs: 60_000,
    });
    const leaseB = await leases.acquire({
      bookingCaseId: "case-b",
      runId: "run-b",
      workerId: "worker-b",
      now: NOW,
      ttlMs: 60_000,
    });
    const repository = new SqliteBookingCaseRepository(path, key);
    await repository.insert(makeCase("case-a"), leaseA, NOW + 1);
    await repository.insert(makeCase("case-b"), leaseB, NOW + 1);

    const tamper = new DatabaseSync(path);
    const rowB = tamper
      .prepare("SELECT payload FROM booking_cases WHERE case_key = ?")
      .get(leaseStorageKey("case-b")) as { payload: string };
    tamper
      .prepare("UPDATE booking_cases SET payload = ? WHERE case_key = ?")
      .run(rowB.payload, leaseStorageKey("case-a"));
    await expect(repository.get("case-a")).rejects.toBeInstanceOf(
      StoredBookingCaseIntegrityError,
    );

    tamper
      .prepare("UPDATE booking_cases SET revision = revision + 1 WHERE case_key = ?")
      .run(leaseStorageKey("case-b"));
    await expect(repository.get("case-b")).rejects.toBeInstanceOf(
      StoredBookingCaseIntegrityError,
    );
    tamper.close();
    repository.close();
    leases.close();
  });
});
