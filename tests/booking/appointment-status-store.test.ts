import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AppointmentStatusStore,
  appointmentByLocator,
  appointmentStatusFile,
  createAppointmentStatusRecord,
  latestAppointment,
  withAppointmentConfirmation,
  withAuthoritativeAppointmentConfirmation,
  withAppointmentResultUnknown,
  withAttemptOutcome,
  withDiscordStatus,
  withPdfStatus,
  type AppointmentStatusRecord,
} from "../../src/booking/appointment-status-store.js";

const applicantId = "applicant-1";
const fingerprint = `sha256:${"a".repeat(64)}`;

describe("AppointmentStatusStore", () => {
  it("returns null when no status has been persisted for the applicant identity", async () => {
    const store = new AppointmentStatusStore(await fixtureDirectory());

    await expect(store.load(applicantId, fingerprint)).resolves.toBeNull();
  });

  it("migrates a schema-v1 confirmation and delivery state without rewriting the source file", async () => {
    const directory = await fixtureDirectory();
    const file = appointmentStatusFile(directory, applicantId, fingerprint);
    const legacy = legacyConfirmedRecord();
    const raw = JSON.stringify(legacy);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, raw, "utf8");

    const loaded = await new AppointmentStatusStore(directory).load(applicantId, fingerprint);

    expect(loaded).not.toBeNull();
    expect(loaded!.schemaVersion).toBe(2);
    expect(loaded!.appointments).toEqual([{
      confirmation: legacy.appointment.confirmation,
      pdf: legacy.pdf,
      discord: legacy.discord,
    }]);
    expect(latestAppointment(loaded!)).toEqual(loaded!.appointments[0]);
    expect(appointmentByLocator(loaded!, "LOC-1")).toEqual(loaded!.appointments[0]);
    await expect(readFile(file, "utf8")).resolves.toBe(raw);
  });

  it("appends a second locator while preserving the first history entry", () => {
    const first = withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      confirmation(),
    );
    const secondConfirmation = {
      ...confirmation(),
      locator: "LOC-2",
      date: "2026-09-02",
      confirmedAt: "2026-08-28T10:02:00.000Z",
    };

    const second = withAppointmentConfirmation(first, secondConfirmation);

    expect(second.appointments).toHaveLength(2);
    expect(appointmentByLocator(second, "LOC-1")!.confirmation).toEqual(confirmation());
    expect(appointmentByLocator(second, "LOC-2")!.confirmation).toEqual(secondConfirmation);
    expect(latestAppointment(second)!.confirmation).toEqual(secondConfirmation);
  });

  it("treats an exact repeated locator observation as idempotent", () => {
    const first = withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      confirmation(),
    );

    const repeated = withAppointmentConfirmation(first, confirmation());

    expect(repeated).toEqual(first);
    expect(repeated).not.toBe(first);
  });

  it("fails closed when a repeated locator has contradictory immutable facts", () => {
    const first = withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      confirmation(),
    );

    expect(() => withAppointmentConfirmation(first, {
      ...confirmation(),
      office: "OFICINA DISTINTA",
    })).toThrow("APPOINTMENT_LOCATOR_CONFLICT");
    expect(appointmentByLocator(first, "LOC-1")!.confirmation.office).toBe("OFICINA SORIA");
  });

  it("reconciles stale local facts from the authoritative website and reopens receipt delivery", () => {
    const first = withPdfStatus(withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      confirmation(),
    ), {
      status: "SAVED",
      evidence: {
        uri: "file:///receipts/old.pdf",
        sha256: `sha256:${"b".repeat(64)}`,
        byteLength: 128,
      },
      failureReason: null,
      updatedAt: "2026-08-27T10:05:00.000Z",
    });

    const reconciled = withAuthoritativeAppointmentConfirmation(first, {
      ...confirmation(),
      date: "2026-09-08",
      time: "11:30",
      confirmedAt: "2026-08-28T10:00:00.000Z",
    });

    expect(appointmentByLocator(reconciled, "LOC-1")!.confirmation).toMatchObject({
      date: "2026-09-08",
      time: "11:30",
    });
    expect(appointmentByLocator(reconciled, "LOC-1")!.pdf).toMatchObject({
      status: "PENDING",
      evidence: null,
    });
  });

  it("retains existing history while latching a later RESULT_UNKNOWN attempt", () => {
    const confirmed = withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      confirmation(),
    );

    const unknown = withAppointmentResultUnknown(confirmed, "2026-08-28T10:00:00.000Z");

    expect(unknown.appointments).toEqual(confirmed.appointments);
    expect(unknown.appointment.state).toBe("RESULT_UNKNOWN");
    expect(unknown.updatedAt).toBe("2026-08-28T10:00:00.000Z");
  });

  it("updates PDF and Discord state only on the selected locator", () => {
    const first = withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      confirmation(),
    );
    const second = withAppointmentConfirmation(first, {
      ...confirmation(),
      locator: "LOC-2",
      date: "2026-09-02",
      confirmedAt: "2026-08-28T10:02:00.000Z",
    });
    const firstPdf = {
      status: "SAVED" as const,
      evidence: {
        uri: "file:///receipts/LOC-1.pdf",
        sha256: `sha256:${"b".repeat(64)}`,
        byteLength: 128,
      },
      failureReason: null,
      updatedAt: "2026-08-28T10:03:00.000Z",
    };

    const progressed = withDiscordStatus(
      withPdfStatus(second, "LOC-1", firstPdf),
      {
        locator: "LOC-2",
        status: "SENT",
        failureReason: null,
        updatedAt: "2026-08-28T10:04:00.000Z",
      },
    );

    expect(appointmentByLocator(progressed, "LOC-1")!.pdf).toEqual(firstPdf);
    expect(appointmentByLocator(progressed, "LOC-1")!.discord.status).toBe("PENDING");
    expect(appointmentByLocator(progressed, "LOC-2")!.pdf.status).toBe("PENDING");
    expect(appointmentByLocator(progressed, "LOC-2")!.discord.status).toBe("SENT");
  });

  it("keeps legacy status views usable after a structured clone", () => {
    const record = confirmedRecord();
    const cloned = structuredClone(record) as AppointmentStatusRecord;

    expect(cloned.appointment.state).toBe("CONFIRMED");
    expect(withAttemptOutcome(cloned, {
      outcome: "RELOADED",
      reason: null,
      province: "SORIA",
      route: "DIRECT",
      updatedAt: "2026-08-27T10:06:00.000Z",
    }).latestAttempt.outcome).toBe("RELOADED");
  });

  it("serializes concurrent read-modify-write updates without losing appended locators", async () => {
    const directory = await fixtureDirectory();
    const store = new AppointmentStatusStore(directory);
    const initial = createAppointmentStatusRecord({
      applicantId,
      fingerprint,
      updatedAt: "2026-08-27T10:00:00.000Z",
    });
    await store.save(initial);

    const firstConfirmation = confirmation();
    const secondConfirmation = {
      ...confirmation(),
      locator: "LOC-2",
      date: "2026-09-02",
      confirmedAt: "2026-08-28T10:02:00.000Z",
    };
    await Promise.all([
      store.update(applicantId, fingerprint, (current) => withAppointmentConfirmation(
        current ?? initial,
        firstConfirmation,
      )),
      store.update(applicantId, fingerprint, (current) => withAppointmentConfirmation(
        current ?? initial,
        secondConfirmation,
      )),
    ]);

    const loaded = await store.load(applicantId, fingerprint);
    expect(loaded!.appointments.map(({ confirmation: item }) => item.locator)).toEqual([
      "LOC-1",
      "LOC-2",
    ]);
  });

  it("atomically round-trips a valid record without exposing mutable state", async () => {
    const directory = await fixtureDirectory();
    const store = new AppointmentStatusStore(directory);
    const record = confirmedRecord();

    await store.save(record);

    const saved = await store.load(applicantId, fingerprint);
    expect(saved).toEqual(record);
    expect(JSON.parse(await readFile(
      appointmentStatusFile(directory, applicantId, fingerprint),
      "utf8",
    ))).toEqual({
      schemaVersion: 2,
      applicantId,
      fingerprint,
      latestAttempt: record.latestAttempt,
      appointments: record.appointments,
      updatedAt: record.updatedAt,
    });
    expect(await readdir(join(directory, "appointment-status"))).toHaveLength(1);

    (saved!.appointment.confirmation as { office: string }).office = "mutated in memory";
    await expect(store.load(applicantId, fingerprint)).resolves.toEqual(record);
  });

  it("rejects malformed records instead of returning durable state that cannot drive recovery", async () => {
    const directory = await fixtureDirectory();
    const file = appointmentStatusFile(directory, applicantId, fingerprint);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ applicantId, fingerprint }), "utf8");
    const store = new AppointmentStatusStore(directory);

    await expect(store.load(applicantId, fingerprint)).rejects.toThrow(
      "INVALID_APPOINTMENT_STATUS_RECORD",
    );
    await expect(store.save({
      ...confirmedRecord(),
      appointment: { state: "CONFIRMED", confirmation: null },
    } as unknown as AppointmentStatusRecord)).rejects.toThrow(
      "INVALID_APPOINTMENT_STATUS_RECORD",
    );
  });

  it("rejects PDF and Discord post-processing state until an appointment is confirmed", async () => {
    const directory = await fixtureDirectory();
    const store = new AppointmentStatusStore(directory);
    const invalid = {
      ...createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      pdf: {
        status: "SAVED" as const,
        evidence: {
          uri: "file:///receipts/LOC-1.pdf",
          sha256: `sha256:${"b".repeat(64)}`,
          byteLength: 128,
        },
        failureReason: null,
        updatedAt: "2026-08-27T10:03:00.000Z",
      },
      discord: {
        status: "SENT" as const,
        failureReason: null,
        updatedAt: "2026-08-27T10:04:00.000Z",
      },
    };

    await expect(store.save(invalid)).rejects.toThrow("INVALID_APPOINTMENT_STATUS_RECORD");

    const file = appointmentStatusFile(directory, applicantId, fingerprint);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(invalid), "utf8");
    await expect(store.load(applicantId, fingerprint)).rejects.toThrow(
      "INVALID_APPOINTMENT_STATUS_RECORD",
    );
  });

  it.each([
    "2026-08-27",
    "08/27/2026 10:00:00",
    "2026-02-30T10:00:00.000Z",
    "2026-08-27T10:00:00+02:00",
  ])("rejects non-canonical or impossible timestamp %s", async (updatedAt) => {
    const store = new AppointmentStatusStore(await fixtureDirectory());
    const invalid = {
      ...createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      updatedAt,
    };

    await expect(store.save(invalid)).rejects.toThrow("INVALID_APPOINTMENT_STATUS_RECORD");
  });

  it("serializes simultaneous writes to the same applicant status file", async () => {
    const store = new AppointmentStatusStore(await fixtureDirectory());
    const records = Array.from({ length: 32 }, (_, index) => withAttemptOutcome(
      createAppointmentStatusRecord({ applicantId, fingerprint, updatedAt: "2026-08-27T10:00:00.000Z" }),
      {
        outcome: `ATTEMPT_${index}`,
        reason: null,
        province: "SORIA",
        route: "DIRECT",
        updatedAt: `2026-08-27T10:00:${String(index).padStart(2, "0")}.000Z`,
      },
    ));

    await Promise.all(records.map((record) => store.save(record)));

    await expect(store.load(applicantId, fingerprint)).resolves.toEqual(records.at(-1));
  });

  it("serializes interleaved writes from independent store instances", async () => {
    const directory = await fixtureDirectory();
    const first = new AppointmentStatusStore(directory);
    const second = new AppointmentStatusStore(directory);
    const firstRecord = withAttemptOutcome(
      createAppointmentStatusRecord({ applicantId, fingerprint, updatedAt: "2026-08-27T10:00:00.000Z" }),
      { outcome: "FIRST", reason: null, province: "SORIA", route: "DIRECT", updatedAt: "2026-08-27T10:01:00.000Z" },
    );
    const secondRecord = withAttemptOutcome(
      firstRecord,
      { outcome: "SECOND", reason: null, province: "SORIA", route: "DIRECT", updatedAt: "2026-08-27T10:02:00.000Z" },
    );

    const firstSave = first.save(firstRecord);
    const secondSave = second.save(secondRecord);
    await Promise.all([firstSave, secondSave]);

    await expect(first.load(applicantId, fingerprint)).resolves.toEqual(secondRecord);
  });

  it("does not let a second store begin writing until the first store has renamed", async () => {
    const directory = await fixtureDirectory();
    let firstRenameEntered!: () => void;
    let releaseFirstRename!: () => void;
    const firstAtRename = new Promise<void>((resolve) => { firstRenameEntered = resolve; });
    const firstRenameGate = new Promise<void>((resolve) => { releaseFirstRename = resolve; });
    let secondWrites = 0;
    let secondRenames = 0;
    let secondWriteEntered!: () => void;
    const secondAtWrite = new Promise<void>((resolve) => { secondWriteEntered = resolve; });
    const first = new AppointmentStatusStore(directory, {
      rename: async (from, to) => {
        firstRenameEntered();
        await firstRenameGate;
        await rename(from, to);
      },
    });
    const second = new AppointmentStatusStore(directory, {
      writeFile: async (path, contents, options) => {
        secondWrites += 1;
        secondWriteEntered();
        await writeFile(path, contents, options);
      },
      rename: async (from, to) => {
        secondRenames += 1;
        await rename(from, to);
      },
    });
    const firstRecord = withAttemptOutcome(
      createAppointmentStatusRecord({ applicantId, fingerprint, updatedAt: "2026-08-27T10:00:00.000Z" }),
      { outcome: "FIRST", reason: null, province: "SORIA", route: "DIRECT", updatedAt: "2026-08-27T10:01:00.000Z" },
    );
    const secondRecord = withAttemptOutcome(
      firstRecord,
      { outcome: "SECOND", reason: null, province: "SORIA", route: "DIRECT", updatedAt: "2026-08-27T10:02:00.000Z" },
    );

    const firstSave = first.save(firstRecord);
    await firstAtRename;
    const secondSave = second.save(secondRecord);
    try {
      const secondBeganBeforeFirstRename = await Promise.race([
        secondAtWrite.then(() => true),
        wait(25).then(() => false),
      ]);
      expect(secondBeganBeforeFirstRename).toBe(false);
      expect(secondWrites).toBe(0);
      expect(secondRenames).toBe(0);
    } finally {
      releaseFirstRename();
    }
    await firstSave;
    await secondAtWrite;
    expect(secondWrites).toBe(1);
    await secondSave;
    expect(secondRenames).toBe(1);
    await expect(first.load(applicantId, fingerprint)).resolves.toEqual(secondRecord);
  });

  it("keeps the prior complete JSON visible until an overwrite is atomically renamed", async () => {
    const directory = await fixtureDirectory();
    const originalStore = new AppointmentStatusStore(directory);
    const original = confirmedRecord();
    await originalStore.save(original);
    let renameStarted!: () => void;
    let allowRename!: () => void;
    const started = new Promise<void>((resolve) => { renameStarted = resolve; });
    const gate = new Promise<void>((resolve) => { allowRename = resolve; });
    const overwritingStore = new AppointmentStatusStore(directory, {
      rename: async (from, to) => {
        renameStarted();
        await gate;
        await rename(from, to);
      },
    });
    const updated = withAttemptOutcome(original, {
      outcome: "OVERWRITTEN", reason: null, province: "SORIA", route: "DIRECT", updatedAt: "2026-08-27T10:06:00.000Z",
    });

    const pendingSave = overwritingStore.save(updated);
    await started;
    const file = appointmentStatusFile(directory, applicantId, fingerprint);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      schemaVersion: 2,
      applicantId,
      fingerprint,
      latestAttempt: original.latestAttempt,
      appointments: original.appointments,
      updatedAt: original.updatedAt,
    });
    allowRename();
    await pendingSave;

    await expect(originalStore.load(applicantId, fingerprint)).resolves.toEqual(updated);
  });

  it("keeps the previous record and removes the temporary file when rename fails", async () => {
    const directory = await fixtureDirectory();
    const originalStore = new AppointmentStatusStore(directory);
    const original = confirmedRecord();
    await originalStore.save(original);
    const failingStore = new AppointmentStatusStore(directory, {
      rename: async () => { throw new Error("rename failed"); },
    });

    await expect(failingStore.save(withAttemptOutcome(original, {
      outcome: "RETRY", reason: null, province: "SORIA", route: "DIRECT", updatedAt: "2026-08-27T10:06:00.000Z",
    }))).rejects.toThrow("rename failed");

    await expect(originalStore.load(applicantId, fingerprint)).resolves.toEqual(original);
    await expect(readdir(join(directory, "appointment-status"))).resolves.toHaveLength(1);
  });

  it("removes a temporary file after writeFile fails", async () => {
    const directory = await fixtureDirectory();
    const failingStore = new AppointmentStatusStore(directory, {
      writeFile: async (path, contents, options) => {
        await writeFile(path, contents, options);
        throw new Error("write failed");
      },
    });

    await expect(failingStore.save(confirmedRecord())).rejects.toThrow("write failed");
    await expect(readdir(join(directory, "appointment-status"))).resolves.toEqual([]);
  });

  it("keeps post-processing progress when the same locator is confirmed again", () => {
    const confirmed = withAppointmentConfirmation(
      createAppointmentStatusRecord({ applicantId, fingerprint, updatedAt: "2026-08-27T10:00:00.000Z" }),
      confirmation(),
    );
    const progressed = withDiscordStatus(
      withPdfStatus(confirmed, {
        status: "SAVED",
        evidence: {
          uri: "file:///receipts/LOC-1.pdf",
          sha256: `sha256:${"b".repeat(64)}`,
          byteLength: 128,
        },
        failureReason: null,
        updatedAt: "2026-08-27T10:03:00.000Z",
      }),
      {
        status: "SENT",
        failureReason: null,
        updatedAt: "2026-08-27T10:04:00.000Z",
      },
    );

    const repeated = withAppointmentConfirmation(progressed, {
      ...confirmation(),
    });

    expect(repeated).toEqual(progressed);
    expect(repeated).not.toBe(progressed);
  });
});

async function fixtureDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "cita-appointment-status-"));
}

function confirmedRecord(): AppointmentStatusRecord {
  return withAppointmentConfirmation(
    withAttemptOutcome(
      createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T10:00:00.000Z",
      }),
      {
        outcome: "CONFIRMED",
        reason: null,
        province: "SORIA",
        route: "DIRECT",
        updatedAt: "2026-08-27T10:01:00.000Z",
      },
    ),
    confirmation(),
  );
}

function confirmation() {
  return {
    locator: "LOC-1",
    date: "2026-09-01",
    time: "09:30",
    office: "OFICINA SORIA",
    procedure: "TOMA DE HUELLAS",
    province: "SORIA",
    confirmedAt: "2026-08-27T10:02:00.000Z",
    documentNumber: "X1234567A",
  };
}

function legacyConfirmedRecord() {
  return {
    schemaVersion: 1,
    applicantId,
    fingerprint,
    latestAttempt: {
      outcome: "CONFIRMED",
      reason: null,
      province: "SORIA",
      route: "DIRECT",
      updatedAt: "2026-08-27T10:01:00.000Z",
    },
    appointment: { state: "CONFIRMED", confirmation: confirmation() },
    pdf: {
      status: "SAVED" as const,
      evidence: {
        uri: "file:///receipts/LOC-1.pdf",
        sha256: `sha256:${"b".repeat(64)}`,
        byteLength: 128,
      },
      failureReason: null,
      updatedAt: "2026-08-27T10:03:00.000Z",
    },
    discord: {
      status: "SENT" as const,
      failureReason: null,
      updatedAt: "2026-08-27T10:04:00.000Z",
    },
    updatedAt: "2026-08-27T10:04:00.000Z",
  };
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
