import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  InMemoryFinalSubmitDispatcher,
  createRunTimelineMonitor,
  finalizeLiveApplicantRuntime,
  publishApplicantConfirmation,
  publishApplicantConfirmationBestEffort,
  persistConfirmationBeforePostProcessing,
  readApplicantAttemptDebugModeState,
  recordTimelineFailureBestEffort,
  recordTimelineResult,
  runTimelineEnabled,
  runApplicantAttempt,
  startRunTimelineMonitorBestEffort,
  type ApplicantAttemptExecution,
} from "../src/app/applicant-attempt.js";
import {
  AppointmentIntent,
  PageState,
  RunOutcome,
} from "../src/domain/index.js";
import type { LiveNetworkRoute } from "../src/network/index.js";
import type { LocalApplicant } from "../src/security/local-applicant-source.js";
import { LatestLiveBrowserRetention } from "../src/app/live-browser-retention.js";

const applicant: LocalApplicant = {
  id: "applicant-1",
  enabled: true,
  fullName: "Ada Lovelace",
  documentType: "PASAPORTE",
  documentNumber: "AA000001",
  email: "ada@example.test",
  phone: "+34000000000",
  nationality: "REINO UNIDO",
  province: "MADRID",
  procedure: "POLICIA-TOMA DE HUELLA",
};

const route: LiveNetworkRoute = {
  id: "DIRECT",
  kind: "DIRECT",
  fingerprint: () => "DIRECT",
  environment: (base) => ({ ...base, CITA_FORCE_DIRECT: "1" }),
};

describe("runTimelineEnabled", () => {
  it("keeps a completed attempt visible for two seconds before closing", async () => {
    vi.useFakeTimers();
    try {
      const close = vi.fn(async () => undefined);
      const finalizing = finalizeLiveApplicantRuntime({
        runtime: { close } as never,
        session: null,
        keepOpen: false,
      });

      await vi.advanceTimersByTimeAsync(1_999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await finalizing;
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes immediately when the attempt was manually stopped", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      controller.abort();
      const close = vi.fn(async () => undefined);

      await finalizeLiveApplicantRuntime({
        runtime: { close } as never,
        session: null,
        keepOpen: false,
        signal: controller.signal,
      });

      expect(close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an authoritative result path intact when final browser close is pending", async () => {
    const retention = new LatestLiveBrowserRetention();
    const close = vi.fn()
      .mockRejectedValueOnce(new Error("still connected"))
      .mockResolvedValueOnce(undefined);
    const log = vi.fn();
    await expect(finalizeLiveApplicantRuntime({
      runtime: { close } as never,
      session: null,
      keepOpen: false,
      retention,
      log,
    })).resolves.toBeUndefined();
    expect(retention.pendingCount).toBe(1);
    expect(log).toHaveBeenCalledWith("[browser-cleanup] PENDING_RETRY");
    await retention.close();
    expect(close).toHaveBeenCalledTimes(2);
  });
  it("falls back to normal mode when the live attempt debug config is damaged", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-"));
    try {
      await writeFile(join(workspaceRoot, "debug.local.json"), "{broken", "utf8");

      await expect(readApplicantAttemptDebugModeState(workspaceRoot)).resolves.toEqual({
        configured: false,
        enabled: false,
      });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("falls back to normal mode when the live attempt debug config cannot be read", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-"));
    try {
      await mkdir(join(workspaceRoot, "debug.local.json"));

      await expect(readApplicantAttemptDebugModeState(workspaceRoot)).resolves.toEqual({
        configured: false,
        enabled: false,
      });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("defaults to normal mode when no unified debug config exists", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-"));
    try {
      await expect(runTimelineEnabled(workspaceRoot)).resolves.toBe(false);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("uses the explicit unified debug setting for the timeline", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-"));
    try {
      await writeFile(
        join(workspaceRoot, "debug.local.json"),
        `${JSON.stringify({ enabled: false })}\n`,
      );
      await expect(runTimelineEnabled(workspaceRoot)).resolves.toBe(false);

      await writeFile(
        join(workspaceRoot, "debug.local.json"),
        `${JSON.stringify({ enabled: true })}\n`,
      );
      await expect(runTimelineEnabled(workspaceRoot)).resolves.toBe(true);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("does not construct a timeline monitor in normal mode", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-"));
    try {
      await expect(createRunTimelineMonitor({
        workspaceRoot,
        caseId: "case-normal",
        runId: "run-normal",
      })).resolves.toBeNull();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("continues when the timeline cannot attach to the page", () => {
    const monitor = {
      start: vi.fn(() => { throw new Error("timeline start failed"); }),
      close: vi.fn(async () => undefined),
    };

    expect(startRunTimelineMonitorBestEffort(
      monitor as never,
      {} as never,
      { routeId: "route", routeKind: "DIRECT" },
    )).toBeNull();
  });

  it("keeps the business result when the timeline outcome write fails", async () => {
    const businessResult = {
      outcome: RunOutcome.NO_AVAILABILITY,
      finalState: PageState.NO_SLOTS,
      transitions: 3,
      lastMarker: null,
      reason: "NO_SLOTS",
    } as const;
    const monitor = {
      recordOutcome: vi.fn(async () => { throw new Error("disk full"); }),
    };

    await expect(recordTimelineResult(monitor as never, businessResult))
      .resolves.toBe(businessResult);
  });

  it("does not replace a business failure when timeline failure recording fails", async () => {
    const businessFailure = new Error("site rejected request");
    const monitor = {
      recordFailure: vi.fn(async () => { throw new Error("disk full"); }),
    };

    await expect(recordTimelineFailureBestEffort(
      monitor as never,
      businessFailure,
    )).resolves.toBeUndefined();
  });
});

describe("runApplicantAttempt", () => {
  it("continues in normal mode when its debug config is damaged", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-"));
    try {
      await writeFile(join(workspaceRoot, "debug.local.json"), "{broken", "utf8");
      const execute = vi.fn<ApplicantAttemptExecution>().mockResolvedValue({
        outcome: RunOutcome.NO_AVAILABILITY,
        finalState: PageState.NO_SLOTS,
        transitions: 2,
        lastMarker: null,
        reason: "NO_SLOTS",
      });

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        { workspaceRoot, execute },
      )).resolves.toEqual({ outcome: "NO_SLOTS" });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("builds one live case directly from applicant.local.json fields and preserves Oficina", async () => {
    const codedApplicant = { ...applicant, procedure: "toma_huellas" };
    const execute = vi.fn<ApplicantAttemptExecution>().mockResolvedValue({
      outcome: RunOutcome.CONFIRMED,
      finalState: PageState.RECEIPT,
      transitions: 12,
      lastMarker: "receipt",
    });

    const result = await runApplicantAttempt(
      codedApplicant,
      { province: "MADRID", acceptableOffices: ["OFICINA A", "OFICINA B"] },
      route,
      { execute, runIdFactory: () => "run-1", clock: () => new Date("2026-08-02T12:00:00.000Z") },
    );

    expect(result).toEqual({ outcome: "CONFIRMED" });
    expect(execute).toHaveBeenCalledTimes(1);
    const execution = execute.mock.calls[0]![0];
    expect(execution.bookingCase).toMatchObject({
      fullName: applicant.fullName,
      documentType: applicant.documentType,
      documentNumber: applicant.documentNumber,
      provincePreference: "MADRID",
      procedure:
        "POLICÍA-TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA) INICIAL, RENOVACIÓN, DUPLICADO Y LEY 14/2013",
      acceptableOffices: ["OFICINA A", "OFICINA B"],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      submission: { count: 0 },
    });
    expect(execution.route).toBe(route);
    expect(execution.runId).toBe("run-1");
    expect(execution.profileSettings).toEqual({
      persistentProfiles: true,
      maxPersistentProfiles: 25,
      onExitIpChange: "switch-profile",
    });
  });

  it("passes the configured persistent-profile policy unchanged to production execution", async () => {
    const execute = vi.fn<ApplicantAttemptExecution>().mockResolvedValue({
      outcome: RunOutcome.NO_AVAILABILITY,
      finalState: PageState.NO_SLOTS,
      transitions: 1,
      lastMarker: null,
    });

    await runApplicantAttempt(
      applicant,
      { province: "MADRID", acceptableOffices: [] },
      route,
      {
        execute,
        profileSettings: {
          persistentProfiles: false,
          maxPersistentProfiles: 137,
          onExitIpChange: "stop",
        },
      },
    );

    expect(execute.mock.calls[0]?.[0].profileSettings).toEqual({
      persistentProfiles: false,
      maxPersistentProfiles: 137,
      onExitIpChange: "stop",
    });
  });

  it("maps the site's duplicate warning to the batch existing-appointment outcome", async () => {
    const result = await runApplicantAttempt(
      applicant,
      { province: "MADRID", acceptableOffices: [] },
      route,
      {
        execute: async () => ({
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: PageState.INFORMATION,
          transitions: 4,
          lastMarker: "existing",
          reason: "EXISTING_APPOINTMENT_DETECTED",
        }),
      },
    );

    expect(result).toEqual({ outcome: "EXISTING_APPOINTMENT" });
  });

  it.each([
    [RunOutcome.RETRY_SCHEDULED, "NO_SLOTS", "NO_SLOTS"],
    [RunOutcome.FLOW_STALLED, "PROXY_TRANSPORT_ERROR", "PROXY_NO_RESPONSE"],
  ] as const)(
    "maps %s/%s to %s",
    async (outcome, reason, expected) => {
      const result = await runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          execute: async () => ({
            outcome,
            finalState: PageState.SITE_ERROR,
            transitions: 3,
            lastMarker: null,
            reason,
          }),
        },
      );
      expect(result.outcome).toBe(expected);
    },
  );

  it("reports a busy persistent slot explicitly without classifying the proxy as failed", async () => {
    await expect(runApplicantAttempt(
      applicant,
      { province: "MADRID", acceptableOffices: [] },
      route,
      {
        execute: async () => ({
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: PageState.UNKNOWN_PAGE,
          transitions: 0,
          lastMarker: null,
          reason: "PERSISTENT_PROFILE_IN_USE",
        }),
      },
    )).resolves.toEqual({ outcome: "PROFILE_IN_USE" });
  });
});

describe("InMemoryFinalSubmitDispatcher", () => {
  it("permits only one final submit in one attempt", async () => {
    const dispatcher = new InMemoryFinalSubmitDispatcher({
      caseId: "case-1",
      runId: "run-1",
    });
    await dispatcher.prepareReview({
      checkpoint: {
        state: PageState.REVIEW,
        handlerId: "review",
        marker: "review-verified",
        fingerprint: "sha256:review",
        transition: 1,
      },
      reviewSummaryHash: "sha256:summary",
      reviewSummary: {
        applicantHash: "sha256:applicant",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-03",
        time: "10:00",
      },
    });
    const perform = vi.fn(async () => "submitted");

    await expect(dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    })).resolves.toBe("submitted");
    await expect(dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    })).rejects.toMatchObject({ code: "DUPLICATE_DISPATCH" });
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it("does not begin final submit after the attempt is aborted", async () => {
    const abort = new AbortController();
    const dispatcher = new InMemoryFinalSubmitDispatcher(
      { caseId: "case-1", runId: "run-1" },
      abort.signal,
    );
    await dispatcher.prepareReview({
      checkpoint: {
        state: PageState.REVIEW,
        handlerId: "review",
        marker: "review-verified",
        fingerprint: "sha256:review",
        transition: 1,
      },
      reviewSummaryHash: "sha256:summary",
      reviewSummary: {
        applicantHash: "sha256:applicant",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-03",
        time: "10:00",
      },
    });
    abort.abort();
    const perform = vi.fn(async () => "submitted");
    await expect(dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    })).rejects.toMatchObject({ code: "PERMIT_NOT_PREPARED" });
    expect(perform).not.toHaveBeenCalled();
  });
});

describe("publishApplicantConfirmation", () => {
  it("persists website confirmation before PDF processing and contains callback rejection", async () => {
    const order: string[] = [];
    const confirmation = {
      locator: "LOC-ORDER", procedure: "TOMA", office: "OFFICE",
      date: "2026-08-03", time: "10:00",
      source: "CREATED_BY_THIS_ATTEMPT" as never,
      confirmedAt: "2026-08-02T12:00:00.000Z",
    };
    await expect(persistConfirmationBeforePostProcessing({
      confirmation,
      documentNumber: "Y1234567X",
      onWebsiteConfirmed: async (_confirmation, documentNumber) => {
        order.push(`persist-start:${documentNumber}`);
        await Promise.resolve();
        order.push("persist-done");
      },
      postProcess: async () => { order.push("pdf"); },
    })).resolves.toBe(true);
    expect(order).toEqual(["persist-start:Y1234567X", "persist-done", "pdf"]);

    const log = vi.fn();
    await expect(persistConfirmationBeforePostProcessing({
      confirmation,
      documentNumber: "Y1234567X",
      onWebsiteConfirmed: async () => { throw new Error("disk denied"); },
      postProcess: async () => { order.push("pdf-after-rejection"); },
      log,
    })).resolves.toBe(false);
    expect(log).toHaveBeenCalledWith("[post-confirmation] CONFIRMATION_STATUS_PERSIST_FAILED");
    expect(order).not.toContain("pdf-after-rejection");
  });
  it("downloads and verifies the receipt before sending Discord and reporting success", async () => {
    const order: string[] = [];
    const receipt = Buffer.from("%PDF-test\n%%EOF", "ascii");
    const fetchReceipt = vi.fn(async () => {
      order.push("fetch");
      return receipt;
    });
    const publishWithEvidence = vi.fn(async () => {
      order.push("publish");
      return {
        uri: "file:///output/pdf/receipt.pdf",
        sha256: "sha256:published",
        byteLength: 123,
      };
    });
    const send = vi.fn(async () => {
      order.push("notify");
    });

    await publishApplicantConfirmation({
      applicant,
      bookingCase: {
        ...(await runCase()),
      },
      runId: "run-1",
      session: {} as never,
      confirmation: {
        locator: "LOC-1",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-03",
        time: "10:00",
        source: "CREATED_BY_THIS_ATTEMPT" as never,
        confirmedAt: "2026-08-02T12:00:00.000Z",
      },
      receipt: { fetchReceipt },
      exporter: { publishWithEvidence },
      notifier: { send },
    });

    expect(order).toEqual(["fetch", "publish", "notify"]);
    expect(publishWithEvidence).toHaveBeenCalledWith(expect.objectContaining({
      caseId: expect.any(String),
      locator: "LOC-1",
      fullName: applicant.fullName,
      mediaType: "application/pdf",
      bytes: receipt,
      byteLength: receipt.length,
    }));
  });

  it("keeps a confirmed booking successful when PDF or Discord post-processing fails", async () => {
    const log = vi.fn();
    await expect(publishApplicantConfirmationBestEffort({
      applicant,
      bookingCase: await runCase(),
      runId: "run-1",
      session: {} as never,
      confirmation: {
        locator: "LOC-1",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-03",
        time: "10:00",
        source: "CREATED_BY_THIS_ATTEMPT" as never,
        confirmedAt: "2026-08-02T12:00:00.000Z",
      },
      receipt: { fetchReceipt: async () => { throw new Error("download failed"); } },
      exporter: { publishWithEvidence: vi.fn() },
    }, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[post-confirmation] PDF_EXPORT_FAILED");
  });

  it("distinguishes booked Discord delivery failure after the PDF was saved", async () => {
    const log = vi.fn();
    const receipt = Buffer.from("%PDF-test\n%%EOF", "ascii");
    await publishApplicantConfirmationBestEffort({
      applicant,
      bookingCase: await runCase(),
      runId: "run-1",
      session: {} as never,
      confirmation: {
        locator: "LOC-2", procedure: "TOMA DE HUELLA", office: "OFICINA A",
        date: "2026-08-03", time: "10:00",
        source: "CREATED_BY_THIS_ATTEMPT" as never,
        confirmedAt: "2026-08-02T12:00:00.000Z",
      },
      receipt: { fetchReceipt: async () => receipt },
      exporter: { publishWithEvidence: async () => ({
        uri: "file:///output/pdf/receipt.pdf",
        sha256: "sha256:published",
        byteLength: receipt.length,
      }) },
      notifier: { send: async () => { throw new Error("discord down"); } },
    }, log);
    expect(log).toHaveBeenCalledWith("[post-confirmation] BOOKED_DISCORD_FAILED");
  });

  it("hands the verified PDF to the single-message status callback", async () => {
    const receipt = Buffer.from("%PDF-test\n%%EOF", "ascii");
    const onPublished = vi.fn(async () => undefined);
    await publishApplicantConfirmationBestEffort({
      applicant, bookingCase: await runCase(), runId: "run-pdf-status",
      session: {} as never,
      confirmation: {
        locator: "LOC-PDF", procedure: "TOMA", office: "OFFICE",
        date: "2026-08-03", time: "10:00",
        source: "CREATED_BY_THIS_ATTEMPT" as never,
        confirmedAt: "2026-08-02T12:00:00.000Z",
      },
      receipt: { fetchReceipt: async () => receipt },
      exporter: { publishWithEvidence: async () => ({
        uri: "file:///output/pdf/receipt.pdf",
        sha256: `sha256:${"1".repeat(64)}`,
        byteLength: receipt.length,
      }) },
    }, undefined, undefined, onPublished);
    expect(onPublished).toHaveBeenCalledWith(expect.objectContaining({
      uri: "file:///output/pdf/receipt.pdf",
      byteLength: receipt.length,
    }));
  });
});

async function runCase() {
  let captured: ApplicantAttemptExecution extends (input: infer T) => Promise<unknown>
    ? T["bookingCase" & keyof T]
    : never;
  await runApplicantAttempt(
    applicant,
    { province: "MADRID", acceptableOffices: [] },
    route,
    {
      execute: async (input) => {
        captured = input.bookingCase;
        return {
          outcome: RunOutcome.NO_AVAILABILITY,
          finalState: PageState.NO_SLOTS,
          transitions: 1,
          lastMarker: null,
        };
      },
    },
  );
  return captured!;
}
