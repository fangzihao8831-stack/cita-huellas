import { describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  AppointmentIntent,
  BookingCaseStatus,
  RunOutcome,
  createBookingCase,
} from "../../src/domain/index.js";
import type { LiveInputGate } from "../../src/security/live-input-gate.js";
import { runLiveBootstrap } from "../../src/app/live-bootstrap.js";
import type { ProductionRuntime } from "../../src/app/index.js";
import { isDirectInvocation, main } from "../../src/index.js";

const NOW = new Date("2026-07-20T12:00:00.000Z");

function environmentWithSentinels(): NodeJS.ProcessEnv {
  return {
    LIVE_ACCEPTANCE: "YES",
    BOOKING_CASE_URI: "file:///private/sentinel-case-store",
    BOOKING_CASE_KEY_REF: "env:SENTINEL_KEY_REF",
    BOOKING_CASE_ID: "sentinel-case-id",
    INTERACTION_PROVIDER_KIND: "PRODUCTION",
    INTERACTION_PROVIDER_URI: "https://sentinel-provider.invalid/events",
    SENTINEL_KEY_REF: "sentinel-secret-key-material",
  };
}

function oneOutputLine(writeLine: ReturnType<typeof vi.fn>): {
  readonly line: string;
  readonly value: Record<string, unknown>;
} {
  expect(writeLine).toHaveBeenCalledTimes(1);
  const line = String(writeLine.mock.calls[0]?.[0]);
  return { line, value: JSON.parse(line) as Record<string, unknown> };
}

function mockGate(
  result: Awaited<ReturnType<LiveInputGate["prepare"]>>,
): Pick<LiveInputGate, "prepare"> {
  return { prepare: vi.fn().mockResolvedValue(result) };
}

describe("live bootstrap CLI", () => {
  it.each([
    RunOutcome.LIVE_INPUT_MISSING,
    RunOutcome.LIVE_INPUT_INVALID,
    RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING,
  ])("prints a redacted machine outcome for %s and exits normally", async (outcome) => {
    const environment = environmentWithSentinels();
    const gate = mockGate({ outcome });
    const writeLine = vi.fn();

    const exitCode = await runLiveBootstrap({
      environment,
      gate,
      now: NOW,
      writeLine,
    });

    expect(exitCode).toBe(0);
    expect(gate.prepare).toHaveBeenCalledOnce();
    expect(gate.prepare).toHaveBeenCalledWith(environment, NOW);
    const output = oneOutputLine(writeLine);
    expect(output.value).toEqual({
      schemaVersion: 1,
      RunOutcome: outcome,
      phase: "LIVE_INPUT_GATE",
      ready: false,
      browserStarted: false,
      submitted: false,
    });
    for (const secret of Object.values(environment)) {
      expect(output.line).not.toContain(secret);
    }
  });

  it("uses the real LiveInputGate by default and stops on missing input", async () => {
    const writeLine = vi.fn();
    const exitCode = await runLiveBootstrap({
      environment: {},
      now: NOW,
      writeLine,
    });

    expect(exitCode).toBe(0);
    expect(oneOutputLine(writeLine).value.RunOutcome).toBe(
      RunOutcome.LIVE_INPUT_MISSING,
    );
  });

  it("invokes an injected production runtime exactly once and prints its sanitized result", async () => {
    const environment = environmentWithSentinels();
    const bookingCase = createBookingCase({
      caseId: environment.BOOKING_CASE_ID!,
      documentType: "NIE-SENTINEL",
      documentNumber: "PII-DOCUMENT-SENTINEL",
      fullName: "PII-NAME-SENTINEL",
      nationality: "PII-NATIONALITY-SENTINEL",
      phone: "PII-PHONE-SENTINEL",
      email: "PII-EMAIL-SENTINEL@example.invalid",
      provincePreference: "PII-PROVINCE-SENTINEL",
      procedure: "PII-PROCEDURE-SENTINEL",
      acceptableOffices: ["PII-OFFICE-SENTINEL"],
      acceptableDates: ["2099-12-31"],
      acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord: null,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      now: NOW.toISOString(),
    });
    const gate = mockGate({ outcome: null, bookingCase });
    const writeLine = vi.fn();
    const runtime: ProductionRuntime = {
      run: vi.fn(async () => ({
        kind: "RUN_RESULT" as const,
        result: {
          outcome: RunOutcome.RETRY_SCHEDULED,
          reason: "NO_SLOTS" as const,
          runId: "opaque-run-id",
          nextRunId: "opaque-next-run-id",
          browserStarted: true,
          submitted: false,
          finalSubmitCount: 0 as const,
          cleanup: { contextClosed: true, leaseReleased: true },
        },
      })),
      close: vi.fn(async () => undefined),
    };

    const exitCode = await runLiveBootstrap({
      environment,
      gate,
      runtime,
      now: NOW,
      writeLine,
    });

    expect(exitCode).toBe(0);
    expect(runtime.run).toHaveBeenCalledOnce();
    expect(runtime.run).toHaveBeenCalledWith(
      { outcome: null, bookingCase },
      environment,
    );
    expect(runtime.close).toHaveBeenCalledOnce();
    const output = oneOutputLine(writeLine);
    expect(output.value).toEqual({
      schemaVersion: 1,
      phase: "PRODUCTION_RUN",
      outcome: RunOutcome.RETRY_SCHEDULED,
      reason: "NO_SLOTS",
      runId: "opaque-run-id",
      nextRunId: "opaque-next-run-id",
      browserStarted: true,
      submitted: false,
      finalSubmitCount: 0,
      cleanup: { contextClosed: true, leaseReleased: true },
    });
    const sensitiveValues = [
      environment.BOOKING_CASE_URI!,
      environment.BOOKING_CASE_KEY_REF!,
      environment.BOOKING_CASE_ID!,
      environment.INTERACTION_PROVIDER_URI!,
      environment.SENTINEL_KEY_REF!,
      bookingCase.caseId,
      bookingCase.documentType,
      bookingCase.documentNumber,
      bookingCase.fullName,
      bookingCase.nationality,
      bookingCase.phone,
      bookingCase.email,
      bookingCase.provincePreference,
      bookingCase.procedure,
      ...bookingCase.acceptableOffices,
      ...bookingCase.acceptableDates,
    ];
    for (const secret of sensitiveValues) {
      expect(output.line).not.toContain(secret);
    }
  });

  it.each([
    "SITE_ACTION_REQUIRED",
    "ADAPTER_ACTION_REQUIRED",
    "CONFIRMATION_PARSE_FAILED",
    "RECEIPT_SAVE_FAILED",
  ] as const)(
    "keeps an action-required page open until the operator stops the official run (%s)",
    async (reason) => {
    const environment = environmentWithSentinels();
    const bookingCase = createBookingCase({
      caseId: environment.BOOKING_CASE_ID!, documentType: "NIE",
      documentNumber: "TEST", fullName: "TEST PERSON", nationality: "ES",
      phone: "0", email: "person@example.test", provincePreference: "ASTURIAS",
      procedure: "TOMA DE HUELLAS", acceptableOffices: [], acceptableDates: [],
      acceptableTimeRanges: [], appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null, authorizationRecord: null,
      status: BookingCaseStatus.READY, nextRunAt: null, now: NOW.toISOString(),
    });
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const waitUntilOperatorStops = vi.fn(() => stopped);
    const closeRuntime = vi.fn(async () => undefined);
    const runtime: ProductionRuntime & {
      waitUntilOperatorStops(): Promise<void>;
    } = {
      run: vi.fn(async () => ({
        kind: "RUN_RESULT" as const,
        result: {
          outcome: RunOutcome.ACTION_REQUIRED,
          reason,
          runId: "run-page-visible",
          nextRunId: null,
          browserStarted: true,
          submitted: false,
          finalSubmitCount: 0 as const,
          cleanup: { contextClosed: false, leaseReleased: true },
        },
      })),
      waitUntilOperatorStops,
      close: closeRuntime,
    };
    const writeLine = vi.fn();

    const running = runLiveBootstrap({
      environment,
      gate: mockGate({ outcome: null, bookingCase }),
      runtime,
      writeLine,
    });
    await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => setImmediate(resolve));
    const waitedBeforeStop = waitUntilOperatorStops.mock.calls.length;
    const closedBeforeStop = closeRuntime.mock.calls.length;
    stop();

    expect(await running).toBe(0);
    expect(waitedBeforeStop).toBe(1);
    expect(closedBeforeStop).toBe(0);
    expect(closeRuntime).toHaveBeenCalledOnce();
    },
  );

  it("can close an action-required run without waiting for the operator", async () => {
    const environment = environmentWithSentinels();
    const bookingCase = createBookingCase({
      caseId: environment.BOOKING_CASE_ID!, documentType: "NIE",
      documentNumber: "TEST", fullName: "TEST PERSON", nationality: "ES",
      phone: "0", email: "person@example.test", provincePreference: "ASTURIAS",
      procedure: "TOMA DE HUELLAS", acceptableOffices: [], acceptableDates: [],
      acceptableTimeRanges: [], appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null, authorizationRecord: null,
      status: BookingCaseStatus.READY, nextRunAt: null, now: NOW.toISOString(),
    });
    const waitUntilOperatorStops = vi.fn(async () => undefined);
    const closeRuntime = vi.fn(async () => undefined);
    const runtime: ProductionRuntime & {
      waitUntilOperatorStops(): Promise<void>;
    } = {
      run: vi.fn(async () => ({
        kind: "RUN_RESULT" as const,
        result: {
          outcome: RunOutcome.ACTION_REQUIRED,
          reason: "SITE_ACTION_REQUIRED" as const,
          runId: "run-page-visible",
          nextRunId: null,
          browserStarted: true,
          submitted: false,
          finalSubmitCount: 0 as const,
          cleanup: { contextClosed: false, leaseReleased: true },
        },
      })),
      waitUntilOperatorStops,
      close: closeRuntime,
    };

    await expect(runLiveBootstrap({
      environment,
      gate: mockGate({ outcome: null, bookingCase }),
      runtime,
      waitForActionRequiredOperatorStop: false,
      writeLine: vi.fn(),
    })).resolves.toBe(0);
    expect(waitUntilOperatorStops).not.toHaveBeenCalled();
    expect(closeRuntime).toHaveBeenCalledOnce();
  });

  it("drops fields outside the ProductionRunResult output schema", async () => {
    const environment = environmentWithSentinels();
    const bookingCase = createBookingCase({
      caseId: environment.BOOKING_CASE_ID!, documentType: "NIE",
      documentNumber: "TEST", fullName: "TEST PERSON", nationality: "ES",
      phone: "0", email: "person@example.test", provincePreference: "ASTURIAS",
      procedure: "TOMA DE HUELLAS", acceptableOffices: [], acceptableDates: [],
      acceptableTimeRanges: [], appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null, authorizationRecord: null,
      status: BookingCaseStatus.READY, nextRunAt: null, now: NOW.toISOString(),
    });
    const runtime = {
      run: vi.fn(async () => ({
        kind: "RUN_RESULT" as const,
        result: {
          outcome: RunOutcome.ACTION_REQUIRED,
          reason: "ADAPTER_ACTION_REQUIRED" as const,
          runId: "opaque-run",
          nextRunId: null,
          browserStarted: false,
          submitted: false,
          finalSubmitCount: 0 as const,
          cleanup: { contextClosed: false, leaseReleased: false },
          secretPath: environment.BOOKING_CASE_URI,
          secretKeyRef: environment.BOOKING_CASE_KEY_REF,
        },
      })),
      close: vi.fn(async () => undefined),
    } satisfies ProductionRuntime;
    const writeLine = vi.fn();

    expect(await runLiveBootstrap({
      environment,
      gate: mockGate({ outcome: null, bookingCase }),
      runtime,
      writeLine,
    })).toBe(0);
    const output = oneOutputLine(writeLine);
    expect(output.value).not.toHaveProperty("secretPath");
    expect(output.value).not.toHaveProperty("secretKeyRef");
    expect(output.line).not.toContain(environment.BOOKING_CASE_URI!);
    expect(output.line).not.toContain(environment.BOOKING_CASE_KEY_REF!);
  });

  it("uses the built-in site composition and stops before browser startup when the runtime key is unavailable", async () => {
    const environment = environmentWithSentinels();
    const providerDirectory = await mkdtemp(join(tmpdir(), "cita-provider-"));
    environment.INTERACTION_PROVIDER_URI = pathToFileURL(
      join(providerDirectory, "event.json"),
    ).href;
    const bookingCase = createBookingCase({
      caseId: environment.BOOKING_CASE_ID!,
      documentType: "NIE",
      documentNumber: "TEST",
      fullName: "TEST PERSON",
      nationality: "ES",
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
      now: NOW.toISOString(),
    });
    const writeLine = vi.fn();

    const exitCode = await runLiveBootstrap({
      environment,
      gate: mockGate({ outcome: null, bookingCase }),
      now: NOW,
      writeLine,
    });

    expect(exitCode).toBe(0);
    expect(oneOutputLine(writeLine).value).toEqual({
      schemaVersion: 1,
      RunOutcome: RunOutcome.LIVE_INPUT_INVALID,
      phase: "PRODUCTION_RUNTIME",
      ready: false,
      browserStarted: false,
      submitted: false,
    });
  });

  it("maps an invalid interaction source URI before browser startup", async () => {
    const environment = environmentWithSentinels();
    const bookingCase = createBookingCase({
      caseId: environment.BOOKING_CASE_ID!,
      documentType: "NIE",
      documentNumber: "TEST",
      fullName: "TEST PERSON",
      nationality: "ES",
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
      now: NOW.toISOString(),
    });
    const writeLine = vi.fn();

    expect(
      await runLiveBootstrap({
        environment,
        gate: mockGate({ outcome: null, bookingCase }),
        writeLine,
      }),
    ).toBe(0);
    expect(oneOutputLine(writeLine).value).toEqual({
      schemaVersion: 1,
      RunOutcome: RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING,
      phase: "PRODUCTION_RUNTIME",
      ready: false,
      browserStarted: false,
      submitted: false,
    });
  });

  it("closes an injected runtime when run throws and reports one redacted internal error", async () => {
    const environment = environmentWithSentinels();
    const bookingCase = createBookingCase({
      caseId: environment.BOOKING_CASE_ID!,
      documentType: "NIE",
      documentNumber: "SENSITIVE-DOCUMENT",
      fullName: "SENSITIVE PERSON",
      nationality: "ES",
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
      now: NOW.toISOString(),
    });
    const runtime: ProductionRuntime = {
      run: vi.fn(async () => {
        throw new Error(`runtime leaked ${bookingCase.documentNumber}`);
      }),
      close: vi.fn(async () => undefined),
    };
    const writeLine = vi.fn();

    const exitCode = await runLiveBootstrap({
      environment,
      gate: mockGate({ outcome: null, bookingCase }),
      runtime,
      writeLine,
    });

    expect(exitCode).toBe(1);
    expect(runtime.close).toHaveBeenCalledOnce();
    const output = oneOutputLine(writeLine);
    expect(output.value).toEqual({
      schemaVersion: 1,
      RunOutcome: "INTERNAL_ERROR",
      phase: "PRODUCTION_RUNTIME",
      ready: false,
      browserStarted: false,
      submitted: false,
    });
    expect(output.line).not.toContain(bookingCase.documentNumber);
  });

  it("attempts runtime close once when cleanup itself throws", async () => {
    const environment = environmentWithSentinels();
    const bookingCase = createBookingCase({
      caseId: environment.BOOKING_CASE_ID!, documentType: "NIE",
      documentNumber: "TEST", fullName: "TEST PERSON", nationality: "ES",
      phone: "0", email: "person@example.test", provincePreference: "ASTURIAS",
      procedure: "TOMA DE HUELLAS", acceptableOffices: [], acceptableDates: [],
      acceptableTimeRanges: [], appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null, authorizationRecord: null,
      status: BookingCaseStatus.READY, nextRunAt: null, now: NOW.toISOString(),
    });
    const runtime: ProductionRuntime = {
      run: vi.fn(async () => ({
        kind: "RUN_RESULT" as const,
        result: {
          outcome: RunOutcome.ACTION_REQUIRED,
          reason: "ADAPTER_ACTION_REQUIRED" as const,
          runId: "run-id",
          nextRunId: null,
          browserStarted: true,
          submitted: false,
          finalSubmitCount: 0 as const,
          cleanup: { contextClosed: true, leaseReleased: true },
        },
      })),
      close: vi.fn(async () => {
        throw new Error("cleanup detail must remain redacted");
      }),
    };
    const writeLine = vi.fn();

    expect(await runLiveBootstrap({
      environment,
      gate: mockGate({ outcome: null, bookingCase }),
      runtime,
      writeLine,
    })).toBe(1);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(oneOutputLine(writeLine).value).toMatchObject({
      RunOutcome: "INTERNAL_ERROR",
      phase: "PRODUCTION_RUNTIME",
      browserStarted: false,
    });
  });

  it("turns unexpected internal failures into a redacted non-zero result", async () => {
    const environment = environmentWithSentinels();
    const gate: Pick<LiveInputGate, "prepare"> = {
      prepare: vi.fn().mockRejectedValue(
        new Error(`sensitive failure ${environment.BOOKING_CASE_ID}`),
      ),
    };
    const writeLine = vi.fn();

    const exitCode = await runLiveBootstrap({
      environment,
      gate,
      now: NOW,
      writeLine,
    });

    expect(exitCode).toBe(1);
    const output = oneOutputLine(writeLine);
    expect(output.value).toEqual({
      schemaVersion: 1,
      RunOutcome: "INTERNAL_ERROR",
      phase: "LIVE_INPUT_GATE",
      ready: false,
      browserStarted: false,
      submitted: false,
    });
    expect(output.line).not.toContain(environment.BOOKING_CASE_ID!);
  });

  it("treats an outcome outside the gate contract as an internal failure", async () => {
    const writeLine = vi.fn();
    const gate = mockGate({ outcome: RunOutcome.BLOCKED });

    const exitCode = await runLiveBootstrap({ gate, writeLine });

    expect(exitCode).toBe(1);
    expect(oneOutputLine(writeLine).value.RunOutcome).toBe("INTERNAL_ERROR");
  });

  it("returns non-zero without leaking when the output sink fails", async () => {
    const writeLine = vi.fn(() => {
      throw new Error("sink failed");
    });
    const exitCode = await runLiveBootstrap({
      environment: {},
      now: NOW,
      writeLine,
    });

    expect(exitCode).toBe(1);
  });

  it("the exported top-level main delegates to the live gate bootstrap", async () => {
    const gate = mockGate({ outcome: RunOutcome.LIVE_INPUT_MISSING });
    const writeLine = vi.fn();
    const environment = environmentWithSentinels();

    const exitCode = await main({ environment, gate, now: NOW, writeLine });

    expect(exitCode).toBe(0);
    expect(gate.prepare).toHaveBeenCalledOnce();
    expect(oneOutputLine(writeLine).value.RunOutcome).toBe(
      RunOutcome.LIVE_INPUT_MISSING,
    );
  });

  it("recognizes direct invocation without relying on process-global paths", () => {
    expect(isDirectInvocation(undefined, "file:///workspace/src/index.ts")).toBe(false);
    expect(
      isDirectInvocation(
        "C:\\workspace\\src\\index.ts",
        "file:///C:/workspace/src/index.ts",
      ),
    ).toBe(true);
    expect(
      isDirectInvocation(
        "C:\\workspace\\src\\other.ts",
        "file:///C:/workspace/src/index.ts",
      ),
    ).toBe(false);
  });
});
