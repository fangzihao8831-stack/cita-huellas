import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  InMemoryFinalSubmitDispatcher,
  barcelonaContactPhoneProvider,
  classifyConfirmationContinuation,
  decideStoredRecovery,
  decideUnknownReconciliation,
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
  isExplicitProxyRejectionEvidence,
  isNoSlotsResult,
  shouldRetainBrowserForManualIntervention,
  startRunTimelineMonitorBestEffort,
  type ApplicantAttemptExecution,
} from "../src/app/applicant-attempt.js";
import {
  AppointmentIntent,
  PageState,
  RunOutcome,
} from "../src/domain/index.js";
import type { LiveNetworkRoute } from "../src/network/index.js";
import type { AuthoritativeBaselineOutcome } from "../src/browser/index.js";
import { LiveNavigationError } from "../src/browser/live-appointment-navigation.js";
import type { LocalApplicant } from "../src/security/local-applicant-source.js";
import { LatestLiveBrowserRetention } from "../src/app/live-browser-retention.js";
import { VerificationStorage } from "../src/interaction/verification-storage.js";
import { LIVE_HAR_UNAVAILABLE_REASON } from "../src/observability/live-har-capture.js";
import { AdsPowerProfileCapacityError } from "../src/browser/persistence/persistent-profile-registry.js";

describe("Barcelona SMS contact identity", () => {
  it("uses the preallocated provider number for the CONTACT form so later code polling targets that number", async () => {
    const phoneForContact = vi.fn(async () => "653276494");
    const provider = barcelonaContactPhoneProvider({ phoneForContact });

    await expect(provider?.()).resolves.toBe("653276494");
    expect(phoneForContact).toHaveBeenCalledOnce();
  });
});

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

const proxyRoute: LiveNetworkRoute = {
  id: "PROXY_1",
  kind: "PROXY",
  proxy: {
    protocol: "http",
    host: "proxy.example.test",
    port: 30123,
    username: "user",
    password: "password",
  },
  fingerprint: () => "PROXY_1",
  environment: (base) => ({ ...base }),
};

describe("runTimelineEnabled", () => {
  it("keeps required CAPTCHA evidence and PDF publication independent from Debug diagnostics", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-pdf-"));
    try {
      const storage = new VerificationStorage({
        workspaceRoot,
        debugModeState: { configured: true, enabled: false },
      });
      await expect(storage.store({
        image: Buffer.from("diagnostic-png"), source: "IMAGE", width: 220,
        height: 80, bytes: 14,
      })).resolves.toMatchObject({ bytes: 14 });

      const pdfPath = join(workspaceRoot, "output", "pdf", "receipt.pdf");
      const exporter = {
        publishWithEvidence: vi.fn(async () => {
          await mkdir(join(workspaceRoot, "output", "pdf"), { recursive: true });
          await writeFile(pdfPath, "%PDF-1.7\n%%EOF", "ascii");
          return {
            uri: `file:///${pdfPath.replaceAll("\\", "/")}`,
            sha256: `sha256:${"a".repeat(64)}`,
            byteLength: 14,
          };
        }),
      };
      await publishApplicantConfirmationBestEffort({
        applicant,
        bookingCase: await runCase(),
        runId: "run-debug-off-pdf",
        session: {} as never,
        confirmation: {
          locator: "LOC-DEBUG-OFF",
          procedure: "POLICIA-TOMA DE HUELLA",
          office: "OFICINA A",
          date: "2026-08-28",
          time: "10:30",
          source: "CREATED_BY_THIS_ATTEMPT" as never,
          confirmedAt: "2026-08-27T12:00:00.000Z",
        },
        receipt: { fetchReceipt: async () => Buffer.from("%PDF-1.7\n%%EOF", "ascii") },
        exporter: exporter as never,
      });

      expect(exporter.publishWithEvidence).toHaveBeenCalledOnce();
      await expect(access(pdfPath)).resolves.toBeUndefined();
      await expect(access(join(workspaceRoot, "reports", "verification-samples")))
        .resolves.toBeUndefined();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
  it("does not retain the live browser for an autonomous control timeout", () => {
    expect(shouldRetainBrowserForManualIntervention({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: PageState.CONTACT,
      reason: "CONTACT_CONTROLS_UNRESOLVED",
    })).toBe(false);
    expect(shouldRetainBrowserForManualIntervention({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: PageState.IDENTITY,
      reason: "IDENTITY_CONTROLS_UNRESOLVED",
    })).toBe(false);
  });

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

  it("fails closed when pending-owner registration also fails", async () => {
    const primary = new Error("BROWSER_RETAIN_FAILED");
    const registration = new Error("RETENTION_REGISTRY_UNAVAILABLE");
    const owner = { close: vi.fn(async () => undefined) };
    const retention = {
      retain: vi.fn(async () => { throw primary; }),
      adoptPending: vi.fn(async () => { throw registration; }),
    };

    await expect(finalizeLiveApplicantRuntime({
      runtime: owner as never,
      session: null,
      keepOpen: true,
      retention: retention as never,
      workerId: 3,
      adsPowerProfileId: "profile-3",
    })).rejects.toMatchObject({
      message: "LIVE_BROWSER_CLEANUP_UNCERTAIN",
      cause: primary,
      cleanupCause: registration,
      pendingCleanupOwner: owner,
    });
    expect(retention.retain).toHaveBeenCalledOnce();
    expect(retention.adoptPending).toHaveBeenCalledOnce();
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

  it("uses the supplied batch debug snapshot instead of rereading legacy config", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-"));
    await writeFile(join(workspaceRoot, "debug.local.json"), '{"enabled":true}\n');
    const execute = vi.fn<ApplicantAttemptExecution>(async () => ({
      outcome: RunOutcome.NO_AVAILABILITY,
      finalState: PageState.NO_SLOTS,
      transitions: 1,
      lastMarker: null,
      reason: "NO_SLOTS",
    } as const));
    await runApplicantAttempt(applicant, { province: "MADRID", acceptableOffices: [] }, route, {
      workspaceRoot,
      debugModeState: { configured: true, enabled: false },
      execute,
    });
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      debugModeState: { configured: true, enabled: false },
    });
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  it("records AdsPower HAR unavailability through the live attempt debug chain", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-har-chain-"));
    try {
      const session = {
        page: vi.fn(async () => {
          throw new Error("page unavailable in test runtime");
        }),
      };
      const openRuntime = vi.fn(async () => ({
        session,
        runtime: { close: vi.fn(async () => undefined) },
      }));

      await runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          debugModeState: { configured: true, enabled: true },
          openLiveBrowserRuntime: openRuntime as never,
        },
      );

      expect(openRuntime).toHaveBeenCalledOnce();
      const directory = join(workspaceRoot, "reports", "debug-artifacts");
      const files = await readdir(directory);
      expect(files).toHaveLength(1);
      const record = JSON.parse(await readFile(join(directory, files[0]!), "utf8"));
      expect(record).toMatchObject({
        event: "DEBUG_ARTIFACT_UNAVAILABLE",
        artifact: "HAR",
        reason: LIVE_HAR_UNAVAILABLE_REASON,
      });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("resets a resident runtime after a run instead of closing its AdsPower browser", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-resident-runtime-"));
    try {
      const resetForReuse = vi.fn(async () => undefined);
      const close = vi.fn(async () => undefined);
      const discardForRejection = vi.fn(async () => undefined);
      const openRuntime = vi.fn(async () => ({
        session: {
          page: vi.fn(async () => {
            throw new LiveNavigationError("NO_SLOTS");
          }),
        },
        runtime: { resetForReuse, close, discardForRejection },
      }));

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          residentBrowser: true,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).resolves.toEqual({ outcome: "NO_SLOTS" });

      expect(openRuntime).toHaveBeenCalledOnce();
      expect(resetForReuse).toHaveBeenCalledOnce();
      expect(discardForRejection).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it.each(["FLAGGED", "FLAG_CODR"] as const)("discards the resident AdsPower profile when navigation reports %s", async (outcome) => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-resident-shadow-ban-"));
    try {
      const discardForRejection = vi.fn(async () => undefined);
      const close = vi.fn(async () => undefined);
      const openRuntime = vi.fn(async () => ({
        session: {
          page: vi.fn(async () => {
            throw new LiveNavigationError(outcome, {
              operationCode: "CD3BE8ED3E06585203A73CEC68A50819mol1",
              occurredAt: "27/08/2026 11:32:49",
              provenance: "OFFICIAL_STRUCTURED_DOM",
            });
          }),
        },
        runtime: {
          close,
          discardForRejection,
          get rejectionCleanupComplete() { return true; },
        },
      }));

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          residentBrowser: true,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).resolves.toMatchObject({ outcome });

      expect(discardForRejection).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("discards the owned profile for a marker-only shadow-ban result", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-resident-shadow-marker-only-"));
    try {
      const discardForRejection = vi.fn(async () => undefined);
      const close = vi.fn(async () => undefined);
      const openRuntime = vi.fn(async () => ({
        session: {
          page: vi.fn(async () => {
            // The trusted page only exposed “Información Cod. Oper.”; no
            // operation code/time pair was extracted.
            throw new LiveNavigationError("FLAG_CODR");
          }),
        },
        runtime: { close, discardForRejection, rejectionCleanupComplete: true },
      }));

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          residentBrowser: true,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).resolves.toEqual({ outcome: "FLAG_CODR" });

      expect(discardForRejection).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("retries transient shadow-ban profile deletion and preserves the outcome", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-resident-shadow-ban-retry-"));
    try {
      let rejectionProof = false;
      const discardForRejection = vi.fn()
        .mockRejectedValueOnce(new Error("PROFILE_DISCARD_TRANSIENT"))
        .mockImplementationOnce(async () => { rejectionProof = true; });
      const close = vi.fn(async () => undefined);
      const openRuntime = vi.fn(async () => ({
        session: {
          page: vi.fn(async () => {
            throw new LiveNavigationError("FLAGGED", {
              operationCode: "CD3BE8ED3E06585203A73CEC68A50819mol1",
              occurredAt: "27/08/2026 11:32:49",
              provenance: "OFFICIAL_STRUCTURED_DOM",
            });
          }),
        },
        runtime: {
          close,
          discardForRejection,
          get rejectionCleanupComplete() { return rejectionProof; },
        },
      }));

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          residentBrowser: true,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).resolves.toEqual({
        outcome: "FLAGGED",
        cleanupFailure: "PROFILE_DISCARD_TRANSIENT",
        shadowBanEvidence: {
          operationCode: "CD3BE8ED3E06585203A73CEC68A50819mol1",
          occurredAt: "27/08/2026 11:32:49",
          provenance: "OFFICIAL_STRUCTURED_DOM",
        },
      });

      expect(discardForRejection).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it.each(["FLAGGED", "FLAG_CODR"] as const)("preserves %s when profile deletion remains uncertain", async (outcome) => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-resident-shadow-ban-uncertain-"));
    try {
      const discardFailure = new Error("PROFILE_DISCARD_UNCERTAIN");
      const discardForRejection = vi.fn()
        .mockRejectedValue(discardFailure);
      const close = vi.fn(async () => undefined);
      const openRuntime = vi.fn(async () => ({
        session: {
          page: vi.fn(async () => {
            throw new LiveNavigationError(outcome, {
              operationCode: "CD3BE8ED3E06585203A73CEC68A50819mol1",
              occurredAt: "27/08/2026 11:32:49",
              provenance: "OFFICIAL_STRUCTURED_DOM",
            });
          }),
        },
        runtime: { close, discardForRejection },
      }));

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          residentBrowser: true,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).rejects.toMatchObject({
        result: { outcome },
        routeCleanupUncertain: true,
      });

      expect(discardForRejection).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("closes a resident runtime for a non-NO_SLOTS result", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-resident-terminal-"));
    try {
      const resetForReuse = vi.fn(async () => undefined);
      const close = vi.fn(async () => undefined);
      const discardForRejection = vi.fn(async () => undefined);
      const openRuntime = vi.fn(async () => ({
        session: {
          page: vi.fn(async () => {
            throw new LiveNavigationError("BLOCKED");
          }),
        },
        runtime: { resetForReuse, close, discardForRejection },
      }));

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          residentBrowser: true,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).resolves.toEqual({ outcome: "PAGE_REJECTED" });

      expect(resetForReuse).not.toHaveBeenCalled();
      // A generic BLOCKED result has no proof that the proxy was rejected by
      // the website. It must be closed, but never trigger profile deletion.
      expect(discardForRejection).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("deletes a resident profile only for explicit proxy rejection evidence", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-resident-explicit-rejection-"));
    try {
      const discardForRejection = vi.fn(async () => undefined);
      const close = vi.fn(async () => undefined);
      const openRuntime = vi.fn(async () => ({
        session: {
          page: vi.fn(async () => {
            throw new LiveNavigationError("BLOCKED");
          }),
        },
        runtime: { close, discardForRejection },
      }));

      // The live adapter attaches this bit only after a known website
      // rejection marker. A synthetic generic BLOCKED error must not set it.
      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        proxyRoute,
        {
          workspaceRoot,
          residentBrowser: true,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).resolves.toEqual({ outcome: "PAGE_REJECTED" });

      expect(discardForRejection).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });


  it("keeps a resident reset failure fatal with the original reset cause", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-resident-reset-failure-"));
    try {
      const resetFailure = new Error("PARKED_PAGE_RESET_FAILED");
      const resetForReuse = vi.fn(async () => { throw resetFailure; });
      const close = vi.fn(async () => undefined);
      const openRuntime = vi.fn(async () => ({
        session: {
          page: vi.fn(async () => {
            throw new LiveNavigationError("NO_SLOTS");
          }),
        },
        runtime: { resetForReuse, close },
      }));

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          residentBrowser: true,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).rejects.toMatchObject({
        message: "RESIDENT_BROWSER_RESET_FAILED",
        cause: resetFailure,
      });
      expect(resetForReuse).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("never treats SLOT_LOST reconciliation as a healthy NO_SLOTS reuse", () => {
    expect(isNoSlotsResult({
      outcome: RunOutcome.SLOT_LOST,
      finalState: PageState.NO_SLOTS,
      transitions: 1,
      lastMarker: null,
      reason: "NO_SLOTS",
    })).toBe(false);
    expect(isNoSlotsResult({
      outcome: RunOutcome.NO_AVAILABILITY,
      finalState: PageState.NO_SLOTS,
      transitions: 1,
      lastMarker: null,
      reason: "NO_SLOTS",
    })).toBe(true);
    expect(isNoSlotsResult({
      outcome: RunOutcome.RETRY_SCHEDULED,
      finalState: PageState.NO_SLOTS,
      transitions: 1,
      lastMarker: null,
      reason: "NO_SLOTS",
    })).toBe(true);
  });

  it("maps SLOT_LOST to a non-reusable failure result", async () => {
    await expect(runApplicantAttempt(
      applicant,
      { province: "MADRID", acceptableOffices: [] },
      route,
      {
        execute: async () => ({
          outcome: RunOutcome.SLOT_LOST,
          finalState: PageState.NO_SLOTS,
          transitions: 1,
          lastMarker: null,
          reason: "NO_SLOTS",
        }),
      },
    )).resolves.toEqual({ outcome: "OTHER_FAILURE" });
  });

  it("constructs a required-evidence monitor in normal mode", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-debug-"));
    try {
      await expect(createRunTimelineMonitor({
        workspaceRoot,
        caseId: "case-normal",
        runId: "run-normal",
      })).resolves.not.toBeNull();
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
      maxPersistentProfiles: 15,
      onExitIpChange: "switch-profile",
    });
  });

  it("builds recovery-only work with the stored locator and booked document number", async () => {
    const bookedApplicant = { ...applicant, documentNumber: "Y7654321Z" };
    const execute = vi.fn<ApplicantAttemptExecution>().mockResolvedValue({
      outcome: RunOutcome.CONFIRMED,
      finalState: PageState.RECEIPT,
      transitions: 3,
      lastMarker: "recovery-receipt",
    });

    await runApplicantAttempt(
      bookedApplicant,
      { province: "MADRID", acceptableOffices: ["OFICINA A"] },
      route,
      {
        execute,
        routing: {
          mode: "RECOVER_EXISTING",
          locator: "LOC-STORED",
          confirmation: {
            locator: "LOC-STORED",
            procedure: "TOMA DE HUELLAS",
            office: "OFICINA A",
            date: "2026-08-28",
            time: "10:30",
            source: "RECOVERED_EXISTING" as never,
            confirmedAt: "2026-08-27T12:00:00.000Z",
          },
        },
      },
    );

    expect(execute.mock.calls[0]?.[0].bookingCase).toMatchObject({
      documentNumber: "Y7654321Z",
      appointmentIntent: AppointmentIntent.RECOVER_EXISTING,
      existingAppointmentLocator: "LOC-STORED",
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

  it("rejects the route when autonomous contact controls time out", async () => {
    await expect(runApplicantAttempt(
      applicant,
      { province: "ALICANTE", acceptableOffices: [] },
      route,
      {
        execute: async () => ({
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: PageState.CONTACT,
          transitions: 4,
          lastMarker: "appointment-requested",
          reason: "CONTACT_CONTROLS_UNRESOLVED",
        }),
      },
    )).resolves.toEqual({ outcome: "PAGE_REJECTED" });
  });

  it("rejects the route when an earlier autonomous interactive page times out", async () => {
    await expect(runApplicantAttempt(
      applicant,
      { province: "ALICANTE", acceptableOffices: [] },
      route,
      {
        execute: async () => ({
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: PageState.IDENTITY,
          transitions: 2,
          lastMarker: "access-branch-selected",
          reason: "IDENTITY_CONTROLS_UNRESOLVED",
        }),
      },
    )).resolves.toEqual({ outcome: "PAGE_REJECTED" });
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

  it("passes normalized applicant preferences into the booking case", async () => {
    const execute = vi.fn<ApplicantAttemptExecution>().mockResolvedValue({
      outcome: RunOutcome.NO_AVAILABILITY,
      finalState: PageState.NO_SLOTS,
      transitions: 1,
      lastMarker: null,
    });
    const configured = {
      ...applicant,
      condition_continuos: true,
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-03",
        dailyTimeRanges: [{ start: "09:00", end: "13:00" }],
      },
    };

    await runApplicantAttempt(
      configured,
      { province: "MADRID", acceptableOffices: [] },
      route,
      { execute },
    );

    expect(execute.mock.calls[0]?.[0].bookingCase).toMatchObject({
      condition_continuos: true,
      appointmentWindow: configured.appointmentWindow,
      acceptableDates: ["2026-09-01", "2026-09-02", "2026-09-03"],
      acceptableTimeRanges: configured.appointmentWindow.dailyTimeRanges,
    });
  });

  it("passes the profile-selection observer into every applicant execution", async () => {
    const onProfileSelected = vi.fn();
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
      { execute, onProfileSelected },
    );

    expect(execute.mock.calls[0]?.[0].onProfileSelected).toBe(onProfileSelected);
  });

  it("passes the stable worker and retention owner through to live execution", async () => {
    const execute = vi.fn<ApplicantAttemptExecution>().mockResolvedValue({
      outcome: RunOutcome.NO_AVAILABILITY,
      finalState: PageState.NO_SLOTS,
      transitions: 1,
      lastMarker: null,
    });
    const retention = new LatestLiveBrowserRetention();

    await runApplicantAttempt(
      applicant,
      { province: "MADRID", acceptableOffices: [] },
      route,
      { execute, workerId: 3, retention },
    );

    expect(execute.mock.calls[0]?.[0]).toMatchObject({ workerId: 3, retention });
  });

  it("passes a resident worker browser runtime through for applicant rotation", async () => {
    const execute = vi.fn<ApplicantAttemptExecution>().mockResolvedValue({
      outcome: RunOutcome.NO_AVAILABILITY,
      finalState: PageState.NO_SLOTS,
      transitions: 1,
      lastMarker: null,
    });
    const residentRuntime = {
      openRun: vi.fn(),
      resetForReuse: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };

    await runApplicantAttempt(
      applicant,
      { province: "MADRID", acceptableOffices: [] },
      route,
      { execute, residentRuntime: residentRuntime as never, residentBrowser: true },
    );

    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      residentRuntime,
      residentBrowser: true,
    });
  });

  it("does not downgrade AdsPower capacity exhaustion into a retryable attempt failure", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-capacity-"));
    try {
      const openRuntime = vi.fn(async () => {
        throw new AdsPowerProfileCapacityError();
      });

      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        { workspaceRoot, openLiveBrowserRuntime: openRuntime as never },
      )).rejects.toBeInstanceOf(AdsPowerProfileCapacityError);
      expect(openRuntime).toHaveBeenCalledOnce();
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("reserves the selected AdsPower profile when CDP startup fails after pending registration", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "attempt-pending-profile-"));
    const retention = new LatestLiveBrowserRetention();
    const pendingOwner = { close: vi.fn(async () => undefined) };
    const openRuntime = vi.fn(async (
      input: { readonly onProfileSelected?: (selection: unknown) => void | Promise<void> },
      dependencies: {
        readonly registerPendingCleanup?: (owner: typeof pendingOwner) => Promise<void>;
      },
    ) => {
      await input.onProfileSelected?.({
        route: "DIRECT",
        proxyPort: null,
        exitIp: "203.0.113.10",
        exitIpHash: "hash-10",
        logicalProfileId: "logical-10",
        adsPowerProfileId: "remote-profile-10",
        profileId: "logical-10",
        profileAction: "REUSED",
      });
      await dependencies.registerPendingCleanup?.(pendingOwner);
      throw new Error("ADSPOWER_CDP_ATTACH_FAILED");
    });

    try {
      await expect(runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          workspaceRoot,
          workerId: 1,
          retention,
          openLiveBrowserRuntime: openRuntime as never,
        },
      )).resolves.toMatchObject({ outcome: "OTHER_FAILURE" });

      expect(retention.pendingCount).toBe(1);
      await expect(retention.retain({
        workerId: 2,
        adsPowerProfileId: "remote-profile-10",
        owner: { close: vi.fn(async () => undefined) },
      })).rejects.toThrow("ADSPOWER_PROFILE_RETENTION_CONFLICT");
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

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

  it("propagates authoritative confirmation continuation metadata into the batch result", async () => {
    const result = await runApplicantAttempt(
      applicant,
      { province: "MADRID", acceptableOffices: [] },
      route,
      {
        execute: async () => ({
          outcome: RunOutcome.CONFIRMED,
          finalState: PageState.RECEIPT,
          transitions: 5,
          lastMarker: "confirmed",
          continueAfterConfirmation: true,
          authoritativePreference: {
            date: "2026-09-08",
            time: "10:00",
            preferenceTier: "OUTSIDE_DATE_IDEAL_TIME",
            idealDate: false,
            idealTime: true,
          },
        } as never),
      },
    );

    expect(result).toMatchObject({
      outcome: "CONFIRMED",
      continueAfterConfirmation: true,
      authoritativePreference: {
        date: "2026-09-08",
        preferenceTier: "OUTSIDE_DATE_IDEAL_TIME",
        idealDate: false,
      },
    });
  });
});

describe("destructive rejection evidence", () => {
  it("rejects adapter/test-supplied status and provenance fields without module proof", () => {
    const base = {
      httpStatus: 403,
      semanticText: ["request rejected"],
      blockedPageTemplate: "REQUEST_REJECTED" as const,
    };
    const { blockedPageTemplate: _template, ...withoutTemplate } = base;

    expect(isExplicitProxyRejectionEvidence({
      ...base,
      httpStatusSource: "ADAPTER_STATE_CLASSIFICATION",
    })).toBe(false);
    expect(isExplicitProxyRejectionEvidence({
      ...withoutTemplate,
      httpStatusSource: "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE",
      // no stable blocked-page template
    })).toBe(false);
    expect(isExplicitProxyRejectionEvidence({
      ...base,
      httpStatusSource: "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE",
    })).toBe(false);
  });
});

describe("InMemoryFinalSubmitDispatcher", () => {
  it("persists the unknown-result latch before the final click", async () => {
    const order: string[] = [];
    const dispatcher = new InMemoryFinalSubmitDispatcher(
      { caseId: "case-1", runId: "run-1" },
      undefined,
      async () => { order.push("persist-result-unknown"); },
    );
    await prepareDispatcher(dispatcher);

    await dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform: async () => {
        order.push("final-click");
        return "submitted";
      },
    });

    expect(order).toEqual(["persist-result-unknown", "final-click"]);
  });

  it("does not click final submit when the durable unknown-result latch fails", async () => {
    const dispatcher = new InMemoryFinalSubmitDispatcher(
      { caseId: "case-1", runId: "run-1" },
      undefined,
      async () => { throw new Error("disk full"); },
    );
    await prepareDispatcher(dispatcher);
    const perform = vi.fn(async () => "submitted");

    await expect(dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    })).rejects.toThrow("disk full");
    expect(perform).not.toHaveBeenCalled();
    expect(dispatcher.claimed).toBe(false);
  });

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

  it("atomically fences concurrent dispatch calls while the durable latch is pending", async () => {
    let releaseLatch!: () => void;
    const latch = new Promise<void>((resolve) => { releaseLatch = resolve; });
    const dispatcher = new InMemoryFinalSubmitDispatcher(
      { caseId: "case-concurrent", runId: "run-concurrent" },
      undefined,
      async () => latch,
    );
    await prepareDispatcher(dispatcher);
    const perform = vi.fn(async () => "submitted");
    const command = {
      bookingCaseId: "case-concurrent",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    } as const;

    const first = dispatcher.dispatch(command);
    const second = dispatcher.dispatch(command);
    await expect(second).rejects.toMatchObject({ code: "DUPLICATE_DISPATCH" });
    releaseLatch();
    await expect(first).resolves.toBe("submitted");
    expect(perform).toHaveBeenCalledOnce();
  });

  it("does not submit when abort races with the durable latch", async () => {
    const abort = new AbortController();
    let releaseLatch!: () => void;
    const latch = new Promise<void>((resolve) => { releaseLatch = resolve; });
    const dispatcher = new InMemoryFinalSubmitDispatcher(
      { caseId: "case-abort-race", runId: "run-abort-race" },
      abort.signal,
      async () => latch,
    );
    await prepareDispatcher(dispatcher);
    const perform = vi.fn(async () => "submitted");
    const pending = dispatcher.dispatch({
      bookingCaseId: "case-abort-race",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    });

    abort.abort();
    releaseLatch();
    await expect(pending).rejects.toMatchObject({ code: "PERMIT_NOT_PREPARED" });
    expect(perform).not.toHaveBeenCalled();
    expect(dispatcher.claimed).toBe(false);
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

describe("RESULT_UNKNOWN authoritative reconciliation", () => {
  it("permits create-new only after an explicit empty result and proven reset", async () => {
    const bookingCase = await runCase();
    const proof: AuthoritativeBaselineOutcome = {
      kind: "AUTHORITATIVE" as const,
      proof: {
        state: PageState.UNKNOWN_PAGE,
        fingerprint: "sha256:empty",
        checkedAt: "2026-08-27T12:10:00.000Z",
        candidates: [],
        explicitEmpty: true,
      },
    };

    expect(decideUnknownReconciliation(bookingCase, proof)).toEqual({
      kind: "ACTION_REQUIRED",
      reason: "AUTHORITATIVE_RESULT_AMBIGUOUS",
    });
    expect(decideUnknownReconciliation(bookingCase, {
      ...proof,
      reset: {
        state: PageState.PROVINCE,
        fingerprint: "sha256:fresh-entry",
        observedAt: "2026-08-27T12:10:01.000Z",
        slotMarkerCleared: true,
      },
    })).toEqual({ kind: "CREATE_NEW" });
  });

  it("turns one matching authoritative appointment into recovery", async () => {
    const bookingCase = await runCase();
    const candidate = {
      locator: "LOC-RECONCILED",
      documentType: bookingCase.documentType,
      documentNumber: bookingCase.documentNumber,
      procedure: bookingCase.procedure,
      office: "OFICINA A",
      date: "2026-08-28",
      time: "10:30",
    };

    expect(decideUnknownReconciliation(bookingCase, {
      kind: "AUTHORITATIVE",
      proof: {
        state: PageState.RECEIPT,
        fingerprint: "sha256:appointment",
        checkedAt: "2026-08-27T12:10:00.000Z",
        candidates: [candidate],
        explicitEmpty: false,
      },
    })).toMatchObject({
      kind: "RECOVER_EXISTING",
      candidate,
      confirmation: {
        locator: "LOC-RECONCILED",
        source: "POST_SUBMIT_LOOKUP",
      },
    });
  });
});

describe("stored confirmation recovery", () => {
  it("builds classification facts from the authoritative website date, not the stale local date", async () => {
    const created = await runCase();
    const bookingCase = {
      ...created,
      appointmentIntent: AppointmentIntent.RECOVER_EXISTING,
      existingAppointmentLocator: "LOC-STORED",
      acceptableDates: ["2026-09-01", "2026-09-02", "2026-09-03"],
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-03",
        dailyTimeRanges: [],
      },
    };
    const authoritative = {
      kind: "AUTHORITATIVE" as const,
      proof: {
        state: PageState.RECEIPT,
        fingerprint: "sha256:stored-date-changed",
        checkedAt: "2026-08-27T12:10:00.000Z",
        candidates: [{
          locator: "LOC-STORED",
          documentType: bookingCase.documentType,
          documentNumber: bookingCase.documentNumber,
          procedure: bookingCase.procedure,
          office: "OFICINA A",
          date: "2026-09-08",
          time: "10:30",
        }],
        explicitEmpty: false,
      },
    } satisfies AuthoritativeBaselineOutcome;

    const decision = decideStoredRecovery(bookingCase, authoritative);

    expect(decision).toMatchObject({
      kind: "RECOVER_EXISTING",
      candidate: { date: "2026-09-08", time: "10:30" },
      confirmation: {
        locator: "LOC-STORED",
        date: "2026-09-08",
        time: "10:30",
        confirmedAt: "2026-08-27T12:10:00.000Z",
      },
    });
    if (decision.kind !== "RECOVER_EXISTING") throw new Error("expected recovery");
    expect(classifyConfirmationContinuation(decision.confirmation, {
      condition_continuos: true,
      appointmentWindow: bookingCase.appointmentWindow,
    })).toMatchObject({
      continueAfterConfirmation: true,
      authoritativePreference: {
        date: "2026-09-08",
        idealDate: false,
      },
    });
  });

  it("recovers only the authoritative appointment matching the stored locator and booked document", async () => {
    const created = await runCase();
    const bookingCase = {
      ...created,
      appointmentIntent: AppointmentIntent.RECOVER_EXISTING,
      existingAppointmentLocator: "LOC-STORED",
    };
    const matching = {
      locator: "LOC-STORED",
      documentType: bookingCase.documentType,
      documentNumber: bookingCase.documentNumber,
      procedure: bookingCase.procedure,
      office: "OFICINA A",
      date: "2026-08-28",
      time: "10:30",
    };
    const authoritative = {
      kind: "AUTHORITATIVE" as const,
      proof: {
        state: PageState.RECEIPT,
        fingerprint: "sha256:stored",
        checkedAt: "2026-08-27T12:10:00.000Z",
        candidates: [matching],
        explicitEmpty: false,
      },
    } satisfies AuthoritativeBaselineOutcome;

    expect(decideStoredRecovery(bookingCase, authoritative)).toEqual({
      kind: "RECOVER_EXISTING",
      finalState: PageState.RECEIPT,
      candidate: matching,
      confirmation: {
        locator: "LOC-STORED",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-28",
        time: "10:30",
        source: "POST_SUBMIT_LOOKUP",
        confirmedAt: "2026-08-27T12:10:00.000Z",
      },
    });
    expect(decideStoredRecovery(bookingCase, {
      ...authoritative,
      proof: {
        ...authoritative.proof,
        candidates: [{ ...matching, locator: "LOC-OTHER" }],
      },
    })).toEqual({
      kind: "ACTION_REQUIRED",
      reason: "LOCATOR_NOT_FOUND",
    });
  });
});

async function prepareDispatcher(dispatcher: InMemoryFinalSubmitDispatcher): Promise<void> {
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
}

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

  it("keeps the authoritative locator on each published PDF fact", async () => {
    const receipt = Buffer.from("%PDF-test\n%%EOF", "ascii");
    const published: Array<Record<string, unknown>> = [];
    const exporter = {
      publishWithEvidence: vi.fn(async (input: { locator: string }) => ({
        uri: `file:///output/pdf/${input.locator}.pdf`,
        sha256: `sha256:${"1".repeat(64)}`,
        byteLength: receipt.length,
      })),
    };
    const onPublished = vi.fn(async (value: Record<string, unknown>) => {
      published.push(value);
    });

    for (const locator of ["LOC-FIRST", "LOC-SECOND"]) {
      await publishApplicantConfirmationBestEffort({
        applicant,
        bookingCase: await runCase(),
        runId: `run-${locator}`,
        session: {} as never,
        confirmation: {
          locator, procedure: "TOMA", office: "OFFICE",
          date: "2026-08-03", time: "10:00",
          source: "CREATED_BY_THIS_ATTEMPT" as never,
          confirmedAt: "2026-08-02T12:00:00.000Z",
        },
        receipt: { fetchReceipt: async () => receipt },
        exporter: exporter as never,
      }, undefined, undefined, onPublished as never);
    }

    expect(published.map((value) => value.locator)).toEqual(["LOC-FIRST", "LOC-SECOND"]);
    expect(exporter.publishWithEvidence.mock.calls.map(([value]) => value.locator))
      .toEqual(["LOC-FIRST", "LOC-SECOND"]);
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
