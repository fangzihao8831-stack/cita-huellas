import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { resolveProcedureChoice } from "../../src/config/procedure-options.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  createBookingCase,
} from "../../src/domain/index.js";
import { EncryptedJsonStore } from "../../src/security/index.js";

const run = promisify(execFile);

describe("run-live-batch applicant binding", () => {
  it("stops before browser or network access when applicant data changed after prepare", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-binding-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const configDirectory = join(local, "cita-huellas-assistant", "live");
    await mkdir(workspace, { recursive: true });
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(workspace, "applicant.local.json"), JSON.stringify({
      applicants: [{
        id: "A",
        enabled: true,
        fullName: "CHANGED PERSON",
        documentType: "NIE",
        documentNumber: "X0000000A",
        email: "person@example.test",
        phone: "000000000",
        nationality: "China",
        province: "Asturias",
        procedure: "toma_huellas",
      }],
    }));
    await writeFile(join(configDirectory, "run-config.json"), JSON.stringify({
      schemaVersion: 2,
      caseId: "case-a",
      cases: [{
        applicantId: "A",
        applicantFingerprint: `sha256:${"0".repeat(64)}`,
        caseId: "case-a",
        interactionEventUri: "file:///unused",
      }],
      bookingCaseUri: "file:///unused",
      bookingCaseKeyPath: join(root, "missing.key"),
      interactionEventUri: "file:///unused",
      interactionHmacKeyPath: join(root, "missing-hmac.key"),
    }));

    await expect(run(
      process.execPath,
      [
        resolve(repository, "node_modules", "tsx", "dist", "cli.mjs"),
        resolve(repository, "scripts", "run-live-batch.ts"),
      ],
      {
        cwd: workspace,
        env: { ...process.env, LOCALAPPDATA: local, APPDATA: roaming },
      },
    )).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "\"reason\":\"RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE\"",
      ),
    });
  }, 20_000);

  it("rejects changed applicant data against a legacy prepared case", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-v1-binding-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const configDirectory = join(local, "cita-huellas-assistant", "live");
    await mkdir(workspace, { recursive: true });
    await mkdir(configDirectory, { recursive: true });
    const oldApplicant = {
      id: "A",
      enabled: true,
      fullName: "OLD PERSON",
      documentType: "NIE",
      documentNumber: "X0000000A",
      email: "old@example.test",
      phone: "PHONE_TEST",
      nationality: "China",
      province: "Asturias",
      procedure: "toma_huellas",
    } as const;
    await writeFile(join(workspace, "applicant.local.json"), JSON.stringify({
      applicants: [{
        ...oldApplicant,
        fullName: "CHANGED PERSON",
        email: "changed@example.test",
      }],
    }));
    const key = randomBytes(32);
    const keyPath = join(root, "booking.key");
    const casePath = join(configDirectory, "legacy-cases.enc.json");
    await writeFile(keyPath, key.toString("base64"));
    const bookingCase = createBookingCase({
      caseId: "legacy-case-a",
      documentType: oldApplicant.documentType,
      documentNumber: oldApplicant.documentNumber,
      fullName: oldApplicant.fullName,
      nationality: oldApplicant.nationality,
      phone: oldApplicant.phone,
      email: oldApplicant.email,
      provincePreference: oldApplicant.province,
      procedure: resolveProcedureChoice(oldApplicant.procedure),
      acceptableOffices: [],
      acceptableDates: [],
      acceptableTimeRanges: [],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord: null,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      now: "2026-07-25T10:00:00.000Z",
    });
    await new EncryptedJsonStore(key).write(pathToFileURL(casePath).href, {
      cases: [bookingCase],
    });
    key.fill(0);
    await writeFile(join(configDirectory, "run-config.json"), JSON.stringify({
      schemaVersion: 1,
      caseId: bookingCase.caseId,
      bookingCaseUri: pathToFileURL(casePath).href,
      bookingCaseKeyPath: keyPath,
      interactionEventUri: "file:///unused",
      interactionHmacKeyPath: join(root, "missing-hmac.key"),
    }));

    await expect(run(
      process.execPath,
      [
        resolve(repository, "node_modules", "tsx", "dist", "cli.mjs"),
        resolve(repository, "scripts", "run-live-batch.ts"),
      ],
      {
        cwd: workspace,
        env: { ...process.env, LOCALAPPDATA: local, APPDATA: roaming },
      },
    )).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "\"reason\":\"RUN_PREPARE_LIVE_CASE_AFTER_APPLICANT_CHANGE\"",
      ),
    });
  }, 20_000);
});
