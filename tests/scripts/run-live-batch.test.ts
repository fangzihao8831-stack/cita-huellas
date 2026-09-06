import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildRestartSafeBatchWork,
  cleanupRetainedBrowsersAfterFatal,
  createActiveApplicantIdentity,
  createDurableConfirmationHandlers,
  disableApplicantAfterDurableConfirmation,
  preserveShadowBanOnRotationFailure,
  routeNextAttemptFailClosed,
  runOne,
  selectRestartSafeBatchWork,
  liveNetworkSettingsFromUnifiedSettings,
  integrationSettingsFromUnifiedSettings,
  canContinueAfterConfirmedPdf,
  runBatch,
  closeResidentBrowserSlots,
  closeResidentSlotAfterFailure,
  residentSlotCleanupFailure,
  type DurableConfirmationRuntimeState,
} from "../../scripts/run-live-batch.js";
import { AdsPowerProfileCapacityError } from "../../src/browser/persistence/persistent-profile-registry.js";
import { BatchAttemptCleanupFailure, FatalBatchAttemptError } from "../../src/batch/live-batch-coordinator.js";
import { ApplicantStatusStore } from "../../src/security/applicant-status-store.js";
import {
  classifyConfirmationContinuation,
} from "../../src/app/applicant-attempt.js";
import { LiveNavigationError } from "../../src/browser/live-appointment-navigation.js";
import { PageState, RunOutcome } from "../../src/domain/index.js";
import { latestLiveBrowserRetention } from "../../src/app/live-browser-retention.js";
import {
  AppointmentStatusStore,
  appointmentStatusFile,
  createAppointmentStatusRecord,
  withAppointmentConfirmation,
  withAppointmentResultUnknown,
  withPdfStatus,
} from "../../src/booking/appointment-status-store.js";
import { applicantCaseFingerprint } from "../../src/security/applicant-case-fingerprint.js";
import type { LocalApplicant } from "../../src/security/local-applicant-source.js";
import { createLiveNetworkRoutes } from "../../src/network/live-network-route.js";
import { LiveNetworkRoutePool } from "../../src/network/live-network-route-pool.js";
import { LiveNetworkRouteStateStore } from "../../src/network/live-network-route-state-store.js";

const fingerprint = `sha256:${"a".repeat(64)}`;
const confirmation = {
  locator: "LOC-ROTATED",
  procedure: "TOMA DE HUELLAS",
  office: "OFICINA A",
  date: "2026-08-28",
  time: "10:30",
  source: "CREATED_BY_THIS_ATTEMPT" as never,
  confirmedAt: "2026-08-27T12:00:00.000Z",
};

function runtimeState(): DurableConfirmationRuntimeState {
  return { appointmentStatus: null, persistenceFailed: false };
}

describe("live batch active identity wiring", () => {
  it.each(["returned", "thrown", "cleanup"])("continues after a cleaned browser-open error (%s)", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "batch-open-retry-"));
    const applicant = localApplicant("open-retry", "X1234567L", true);
    const slots: unknown[] = [];
    const complete = vi.fn();
    const runAttempt = vi.fn(async (...args: Parameters<typeof runOne>) => {
      const slot = args[11]!.slot!;
      slots.push(slot);
      if (slots.length === 1) {
        try {
          await slot.run({ caseId: "open-retry", runId: "first" }, async () => {
            const failure = new Error("EXIT_IP_REQUEST_TIMEOUT");
            if (mode === "cleanup") Object.assign(failure, {
              cleanupUncertain: true,
              pendingCleanupOwner: {
                close: vi.fn().mockRejectedValueOnce(new Error("ADSPOWER_STOP_BUSY"))
                  .mockResolvedValue(undefined),
              },
            });
            throw failure;
          });
        } catch (error) {
          if (mode === "thrown") throw error;
          return { outcome: "OTHER_FAILURE" as const };
        }
      }
      return { outcome: "STOPPED_AT_CHECKPOINT" as const };
    });
    try {
      await runBatch(
        new ApplicantStatusStore(join(directory, "applicants.json")),
        new AppointmentStatusStore(join(directory, "appointments")),
        null, directory, {
          loadSettings: async () => ({
            schemaVersion: 2,
            runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
            network: { mode: "direct-then-proxy", routeCooldownSeconds: 300 },
            profiles: { maxProfiles: 15, protectedIds: [] },
            autoVerification: { username: "", apiKey: "" }, discordWebhook: "", debug: false,
          }),
          readApplicants: async () => ({ applicants: [applicant] }),
          buildWork: async () => [{
            id: applicant.id, applicant, applicantFingerprint: applicantCaseFingerprint(applicant),
            appointmentStatus: null, documentNumber: applicant.documentNumber,
            routing: { mode: "CREATE_NEW" as const }, confirmationPending: false, targetIndex: 0,
          }],
          readProxyEntries: async () => ["http://127.0.0.1:19001"],
          createDiscord: () => null, runOne: runAttempt, writeComplete: complete,
        },
      );
      expect(runAttempt).toHaveBeenCalledTimes(2);
      expect(slots[1]).not.toBe(slots[0]);
      expect(complete).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("keeps a cleaned browser-open failure retryable and removes the failed slot", async () => {
    const primary = new Error("EXIT_IP_REQUEST_TIMEOUT");
    const slot = {
      workerId: 1, primaryFailure: primary,
      close: vi.fn(async () => undefined),
    };
    const browserSlots = new Map([[1, slot as never]]);
    const primaryFailures = new Map<number, unknown>([[1, primary]]);
    await expect(closeResidentSlotAfterFailure(slot as never, {
      browserSlots, primaryFailures, primaryError: primary,
    })).rejects.toBe(primary);
    expect(slot.close).toHaveBeenCalledOnce();
    expect(browserSlots.size).toBe(0);
    expect(primaryFailures.size).toBe(0);
  });
  it("surfaces resident slot cleanup failure instead of completing normally", async () => {
    const slot = {
      close: vi.fn()
        .mockRejectedValueOnce(new Error("RESIDENT_CLOSE_FAILED"))
        .mockResolvedValue(undefined),
      workerId: 1,
      adsPowerProfileId: "profile-cleanup",
      runtime: null,
    };

    await expect(closeResidentBrowserSlots(new Map([[1, slot as never]])))
      .rejects.toThrow("RESIDENT_CLOSE_FAILED");
    await expect(latestLiveBrowserRetention.closeAll()).resolves.toBeUndefined();
  });

  it("reports both a non-NO_SLOTS primary result and its cleanup failure", async () => {
    const primary = { outcome: "ACTION_REQUIRED" as const };
    const cleanup = new Error("ADSPOWER_API_REMOTE_ERROR");
    const report: string[] = [];
    const slot = {
      close: vi.fn()
        .mockRejectedValueOnce(cleanup)
        .mockResolvedValue(undefined),
      workerId: 1,
      adsPowerProfileId: "profile-cleanup-primary",
      runtime: null,
    };

    await expect(closeResidentBrowserSlots(
      new Map([[1, slot as never]]),
      { primaryFailures: new Map([[1, primary]]), report: (line) => report.push(line) },
    )).rejects.toBe(cleanup);
    expect(report).toEqual([
      '{"phase":"BATCH_CLEANUP","event":"RESIDENT_BROWSER_SLOT_CLEANUP_FAILED","worker":1,"reason":"ADSPOWER_API_REMOTE_ERROR","primaryReason":"ATTEMPT_ACTION_REQUIRED"}',
    ]);
    await expect(latestLiveBrowserRetention.closeAll()).resolves.toBeUndefined();
  });

  it("journals a route as uncertain when a resident slot cannot be closed", async () => {
    const markCleanupUncertain = vi.fn();
    const slot = {
      close: vi.fn()
        .mockRejectedValueOnce(new Error("RESIDENT_CLOSE_UNPROVEN"))
        .mockResolvedValue(undefined),
      workerId: 1,
      adsPowerProfileId: null,
      runtime: null,
      routeLease: {
        leaseId: "lease-uncertain",
        route: { fingerprint: () => "route-uncertain" },
      },
    };

    try {
      await expect(closeResidentBrowserSlots(
        new Map([[1, slot as never]]),
        { routeStateStore: { markCleanupUncertain } },
      )).rejects.toThrow("RESIDENT_CLOSE_UNPROVEN");

      expect(markCleanupUncertain).toHaveBeenCalledWith("route-uncertain", "lease-uncertain");
    } finally {
      await expect(latestLiveBrowserRetention.closeAll()).resolves.toBeUndefined();
    }
  });

  it("reuses one production resident browser slot across NO_SLOTS applicant rotation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-resident-wiring-"));
    const firstApplicant = localApplicant("resident-a", "X1234567L", true);
    const secondApplicant = localApplicant("resident-b", "X2345678T", true);
    const attempts: Array<{
      readonly workerId: number;
      readonly applicant: string;
      readonly at: number;
      readonly profileId: string;
      readonly routeId: string;
    }> = [];
    const initialBindings: Array<{ readonly caseId: string; readonly runId: string }> = [];
    const reboundBindings: Array<{ readonly caseId: string; readonly runId: string }> = [];
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let completedRuns = 0;
    let markFirstRunFinished!: () => void;
    const firstRunFinished = new Promise<void>((resolve) => {
      markFirstRunFinished = resolve;
    });
    let runtimeReadyForRebind = false;
    let runtimeClosed = false;
    const noSlotsSession = (applicantId: string, routeId: string) => ({
      page: vi.fn(async () => {
        attempts.push({
          workerId: 1,
          applicant: applicantId,
          at: Date.now(),
          profileId: "profile-resident-1",
          routeId,
        });
        if (attempts.length === 1) {
          markFirstStarted();
          await firstReleased;
        }
        throw new LiveNavigationError("NO_SLOTS");
      }),
    });
    const runtime = {
      adsPowerProfileId: "profile-resident-1",
      openRun: vi.fn(async (binding: { readonly caseId: string; readonly runId: string }) => {
        if (runtimeClosed) throw new Error("RUNTIME_REBIND_AFTER_CLOSE");
        if (!runtimeReadyForRebind) throw new Error("RUNTIME_REBIND_BEFORE_RESET");
        runtimeReadyForRebind = false;
        reboundBindings.push(binding);
        return noSlotsSession(secondApplicant.id, "DIRECT");
      }),
      resetForReuse: vi.fn(async () => {
        if (runtimeClosed) throw new Error("RUNTIME_RESET_AFTER_CLOSE");
        runtimeReadyForRebind = true;
      }),
      close: vi.fn(async () => {
        runtimeClosed = true;
      }),
    };
    const openFreshRuntime = vi.fn(async (input: {
      readonly route: { readonly id: string };
      readonly binding: { readonly caseId: string; readonly runId: string };
    }) => {
      initialBindings.push(input.binding);
      return {
        session: noSlotsSession(firstApplicant.id, input.route.id),
        runtime,
      };
    });
    const runOneWithRuntime = vi.fn(async (...args: Parameters<typeof runOne>) => {
      const [applicant, routeLease, signal, runUntil, settings, applicantStore,
        appointmentStore, discord, autoVerification, debugModeState, workerId,
        dependencies] = args;
      const result = await runOne(
        applicant,
        routeLease,
        signal,
        runUntil,
        settings,
        applicantStore,
        appointmentStore,
        discord,
        autoVerification,
        debugModeState,
        workerId,
        {
          ...(dependencies ?? {}),
          openLiveBrowserRuntime: openFreshRuntime as never,
        },
      );
      completedRuns += 1;
      if (completedRuns === 1) markFirstRunFinished();
      if (completedRuns === 2) process.emit("SIGINT");
      return result;
    });
    const applicants = [firstApplicant, secondApplicant];
    const work = applicants.map((applicant) => ({
      id: applicant.id,
      applicant,
      applicantFingerprint: applicantCaseFingerprint(applicant),
      appointmentStatus: null,
      documentNumber: applicant.documentNumber,
      routing: { mode: "CREATE_NEW" as const },
      confirmationPending: false,
      targetIndex: 0,
    }));
    const settings = {
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
      network: { mode: "direct-only" as const, routeCooldownSeconds: 900 },
      profiles: { maxProfiles: 15, protectedIds: [] },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    } as const;
    try {
      const running = runBatch(
        new ApplicantStatusStore(join(directory, "applicants.json")),
        new AppointmentStatusStore(join(directory, "appointments")),
        null,
        directory,
        {
          loadSettings: async () => settings,
          readApplicants: async () => ({ applicants }),
          buildWork: async () => work,
          createDiscord: () => null,
          runOne: runOneWithRuntime,
          writeComplete: vi.fn(),
        },
      );

      const runningOutcome = running.then(
        () => ({ status: "fulfilled" as const }),
        (error: unknown) => ({ status: "rejected" as const, error }),
      );
      const startedOrFinished = await Promise.race([
        firstStarted.then(() => ({ kind: "started" as const })),
        runningOutcome.then((result) => ({ kind: "finished" as const, result })),
      ]);
      if (startedOrFinished.kind === "finished") {
        if (startedOrFinished.result.status === "rejected") {
          throw startedOrFinished.result.error;
        }
        throw new Error("BATCH_COMPLETED_BEFORE_FIRST_ATTEMPT");
      }
      expect(runtime.close).not.toHaveBeenCalled();
      releaseFirst();
      const firstRunOrFailure = await Promise.race([
        firstRunFinished.then(() => ({ kind: "first-run-finished" as const })),
        runningOutcome.then((result) => ({ kind: "batch-finished" as const, result })),
      ]);
      if (firstRunOrFailure.kind === "batch-finished") {
        if (firstRunOrFailure.result.status === "rejected") {
          throw firstRunOrFailure.result.error;
        }
        throw new Error("BATCH_COMPLETED_BEFORE_FIRST_RUN");
      }
      expect(runtime.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(attempts).toHaveLength(1);
      expect(runtime.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const completed = await runningOutcome;
      if (completed.status === "rejected") throw completed.error;

      expect(openFreshRuntime).toHaveBeenCalledTimes(1);
      expect(initialBindings).toHaveLength(1);
      expect(runtime.openRun).toHaveBeenCalledTimes(1);
      expect(reboundBindings).toHaveLength(1);
      // There are two slot/open-entry calls: one fresh runtime creation and
      // one owner rebind. The first entry is returned by the fresh opener and
      // therefore is not a second runtime.openRun call.
      expect(initialBindings.length + reboundBindings.length).toBe(2);
      expect(initialBindings[0]?.caseId).not.toBe(reboundBindings[0]?.caseId);
      expect(initialBindings[0]?.runId).not.toBe(reboundBindings[0]?.runId);
      expect(runtime.resetForReuse).toHaveBeenCalledTimes(2);
      expect(runtime.close).toHaveBeenCalledOnce();
      expect(new Set([
        ...initialBindings.map(({ runId }) => runId),
        ...reboundBindings.map(({ runId }) => runId),
      ]).size).toBe(2);
      expect(attempts).toEqual([
        {
          workerId: 1,
          applicant: "resident-a",
          at: 0,
          profileId: "profile-resident-1",
          routeId: "DIRECT",
        },
        {
          workerId: 1,
          applicant: "resident-b",
          at: 60_000,
          profileId: "profile-resident-1",
          routeId: "DIRECT",
        },
      ]);
    } finally {
      vi.useRealTimers();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("gives one applicant five independent production resident worker slots", async () => {
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-worker-wiring-"));
    const applicant = localApplicant("parallel-applicant", "X1234567L", true);
    const previousCwd = process.cwd();
    const attempts: Array<{
      readonly workerId: number;
      readonly applicant: string;
      readonly routeId: string;
      readonly profileId: string;
    }> = [];
    const runtimes: Array<{
      readonly adsPowerProfileId: string;
      readonly openRun: ReturnType<typeof vi.fn>;
      readonly resetForReuse: ReturnType<typeof vi.fn>;
      readonly close: ReturnType<typeof vi.fn>;
    }> = [];
    const enteredWorkers = new Set<number>();
    let activeAttempts = 0;
    let peakActiveAttempts = 0;
    let releaseAllWorkers!: () => void;
    const allWorkersEntered = new Promise<void>((resolve) => {
      releaseAllWorkers = resolve;
    });
    const observedWorkerByRoute = new Map<string, number>();
    let barrierFailure: Error | null = null;
    const barrierTimeout = setTimeout(() => {
      barrierFailure = new Error("FIVE_WORKER_BARRIER_TIMEOUT");
      releaseAllWorkers();
    }, 5_000);
    let profileSequence = 0;
    const openFreshRuntime = vi.fn(async (input: {
      readonly route: { readonly id: string };
      readonly binding: { readonly caseId: string; readonly runId: string };
    }) => {
      profileSequence += 1;
      const profileId = `profile-worker-${profileSequence}`;
      const runtime = {
        adsPowerProfileId: profileId,
        openRun: vi.fn(async (binding: { readonly caseId: string; readonly runId: string }) => ({
          binding,
        })),
        resetForReuse: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      };
      runtimes.push(runtime);
      return {
        session: {
          page: vi.fn(async () => {
            const workerId = observedWorkerByRoute.get(input.route.id);
            if (workerId === undefined) throw new Error("WORKER_ID_NOT_WIRED");
            attempts.push({
              workerId,
              applicant: applicant.id,
              routeId: input.route.id,
              profileId,
            });
            enteredWorkers.add(workerId);
            activeAttempts += 1;
            peakActiveAttempts = Math.max(peakActiveAttempts, activeAttempts);
            if (enteredWorkers.size === 5) releaseAllWorkers();
            await allWorkersEntered;
            activeAttempts -= 1;
            throw new LiveNavigationError("NO_SLOTS");
          }),
        },
        runtime,
      };
    });
    let completedRuns = 0;
    const runOneWithRuntime = vi.fn(async (...args: Parameters<typeof runOne>) => {
      const [candidate, routeLease, signal, runUntil, settings, applicantStore,
        appointmentStore, discord, autoVerification, debugModeState, workerId,
        dependencies] = args;
      if (workerId === undefined) throw new Error("WORKER_ID_NOT_WIRED");
      observedWorkerByRoute.set(routeLease.route.id, workerId);
      const result = await runOne(
        candidate,
        routeLease,
        signal,
        runUntil,
        settings,
        applicantStore,
        appointmentStore,
        discord,
        autoVerification,
        debugModeState,
        workerId,
        {
          ...(dependencies ?? {}),
          openLiveBrowserRuntime: openFreshRuntime as never,
        },
      );
      completedRuns += 1;
      if (completedRuns === 5) process.emit("SIGINT");
      return result;
    });
    const settings = {
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 5, caseLimit: null, attemptIntervalSeconds: 0 },
      network: { mode: "proxy-only" as const, routeCooldownSeconds: 900 },
      profiles: { maxProfiles: 15, protectedIds: [] },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    } as const;
    const work = [{
      id: applicant.id,
      applicant,
      applicantFingerprint: applicantCaseFingerprint(applicant),
      appointmentStatus: null,
      documentNumber: applicant.documentNumber,
      routing: { mode: "CREATE_NEW" as const },
      confirmationPending: false,
      targetIndex: 0,
    }];
    try {
      await writeFile(
        join(directory, "proxies.local.txt"),
        [18001, 18002, 18003, 18004, 18005]
          .map((port) => `http://127.0.0.1:${port}`)
          .join("\n") + "\n",
        "utf8",
      );
      process.chdir(directory);
      await runBatch(
        new ApplicantStatusStore(join(directory, "applicants.json")),
        new AppointmentStatusStore(join(directory, "appointments")),
        null,
        directory,
        {
          loadSettings: async () => settings,
          readApplicants: async () => ({ applicants: [applicant] }),
          buildWork: async () => work,
          createDiscord: () => null,
          runOne: runOneWithRuntime,
          writeComplete: vi.fn(),
        },
      );

      expect(barrierFailure).toBeNull();
      expect(enteredWorkers).toEqual(new Set([1, 2, 3, 4, 5]));
      expect(peakActiveAttempts).toBe(5);
      expect(activeAttempts).toBe(0);
      expect(attempts).toHaveLength(5);
      expect([...observedWorkerByRoute.entries()].sort(([left], [right]) =>
        left.localeCompare(right)
      )).toEqual([
        ["PROXY_1", 1],
        ["PROXY_2", 2],
        ["PROXY_3", 3],
        ["PROXY_4", 4],
        ["PROXY_5", 5],
      ]);
      expect(new Set(attempts.map(({ workerId }) => workerId))).toEqual(
        new Set([1, 2, 3, 4, 5]),
      );
      expect(new Set(attempts.map(({ applicant: id }) => id))).toEqual(
        new Set([applicant.id]),
      );
      expect(new Set(attempts.map(({ routeId }) => routeId)).size).toBe(5);
      expect(new Set(attempts.map(({ profileId }) => profileId)).size).toBe(5);
      expect(openFreshRuntime).toHaveBeenCalledTimes(5);
      expect(runtimes.every(({ close }) => close.mock.calls.length === 1)).toBe(true);
    } finally {
      clearTimeout(barrierTimeout);
      process.chdir(previousCwd);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("aborts the real batch coordinator when run-until returns a checkpoint result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-checkpoint-"));
    const applicant = localApplicant("checkpoint", "X1234567L", true);
    const fingerprintValue = applicantCaseFingerprint(applicant);
    const completed: unknown[] = [];
    const runOneStub = vi.fn(async (..._args: Parameters<typeof runOne>) => ({
      outcome: "STOPPED_AT_CHECKPOINT" as const,
    }));
    try {
      await runBatch(
        new ApplicantStatusStore(join(directory, "applicants.json")),
        new AppointmentStatusStore(join(directory, "appointments")),
        "OPTIONS",
        directory,
        {
          loadSettings: async () => ({
            schemaVersion: 2,
            runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
            network: { mode: "direct-only", routeCooldownSeconds: 1 },
            profiles: { maxProfiles: 15, protectedIds: [] },
            autoVerification: { username: "", apiKey: "" },
            discordWebhook: "",
            debug: false,
          }),
          readApplicants: async () => ({ applicants: [applicant] }),
          buildWork: async () => [{
            id: applicant.id,
            applicant,
            applicantFingerprint: fingerprintValue,
            appointmentStatus: null,
            documentNumber: applicant.documentNumber,
            routing: { mode: "CREATE_NEW" as const },
            confirmationPending: false,
            targetIndex: 0,
          }],
          createDiscord: () => null,
          runOne: runOneStub,
          writeComplete: (value) => completed.push(value),
        },
      );

      expect(runOneStub).toHaveBeenCalledOnce();
      expect(completed).toHaveLength(1);
      expect(completed[0]).toMatchObject({ stopped: true, remainingCount: 1 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cleans retained browsers through real batch fatal wiring and preserves the fatal", async () => {
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-fatal-"));
    const applicant = localApplicant("fatal", "X1234567L", true);
    const fingerprintValue = applicantCaseFingerprint(applicant);
    const fatal = new AdsPowerProfileCapacityError();
    const closeAll = vi.fn(async () => undefined);
    const runOneStub = vi.fn(async (..._args: Parameters<typeof runOne>): Promise<never> => {
      throw fatal;
    });
    try {
      await expect(runBatch(
        new ApplicantStatusStore(join(directory, "applicants.json")),
        new AppointmentStatusStore(join(directory, "appointments")),
        null,
        directory,
        {
          loadSettings: async () => ({
            schemaVersion: 2,
            runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
            network: { mode: "direct-only", routeCooldownSeconds: 1 },
            profiles: { maxProfiles: 15, protectedIds: [] },
            autoVerification: { username: "", apiKey: "" },
            discordWebhook: "",
            debug: false,
          }),
          readApplicants: async () => ({ applicants: [applicant] }),
          buildWork: async () => [{
            id: applicant.id,
            applicant,
            applicantFingerprint: fingerprintValue,
            appointmentStatus: null,
            documentNumber: applicant.documentNumber,
            routing: { mode: "CREATE_NEW" as const },
            confirmationPending: false,
            targetIndex: 0,
          }],
          createDiscord: () => null,
          runOne: runOneStub,
          retention: { closeAll },
          writeComplete: vi.fn(),
        },
      )).rejects.toBe(fatal);
      expect(runOneStub).toHaveBeenCalledOnce();
      expect(closeAll).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rethrows the original fatal after retained-browser cleanup", async () => {
    const fatal = new Error("PERSISTENT_PROFILE_CAPACITY_EXHAUSTED");
    const closeAll = vi.fn(async () => undefined);

    await expect(cleanupRetainedBrowsersAfterFatal(fatal, {
      retention: { closeAll },
    })).rejects.toBe(fatal);
    expect(closeAll).toHaveBeenCalledOnce();
  });

  it("records cleanup failure without replacing the original fatal", async () => {
    const fatal = new Error("PERSISTENT_PROFILE_CAPACITY_EXHAUSTED");
    const report: string[] = [];
    const closeAll = vi.fn(async () => {
      throw new Error("socket closed");
    });

    await expect(cleanupRetainedBrowsersAfterFatal(fatal, {
      retention: { closeAll },
      report: (line) => report.push(line),
    })).rejects.toBe(fatal);
    expect(report).toEqual([
      '{"phase":"BATCH_CLEANUP","event":"RETAINED_BROWSER_CLEANUP_FAILED","reason":"RETAINED_BROWSER_CLEANUP_FAILED","primaryReason":"PERSISTENT_PROFILE_CAPACITY_EXHAUSTED"}',
    ]);
  });

  it("reports the primary fatal and cleanup error as separate causes", async () => {
    const fatal = new FatalBatchAttemptError("RESIDENT_BROWSER_OPEN_FAILED");
    const report: string[] = [];
    const closeAll = vi.fn(async () => {
      throw new Error("ADSPOWER_API_REMOTE_ERROR");
    });

    await expect(cleanupRetainedBrowsersAfterFatal(fatal, {
      retention: { closeAll },
      report: (line) => report.push(line),
    })).rejects.toBe(fatal);
    expect(report).toEqual([
      '{"phase":"BATCH_CLEANUP","event":"RETAINED_BROWSER_CLEANUP_FAILED","reason":"ADSPOWER_API_REMOTE_ERROR","primaryReason":"RESIDENT_BROWSER_OPEN_FAILED"}',
    ]);
  });

  it("closes and unregisters a resident slot when owner binding fails", async () => {
    const slot = {
      close: vi.fn(async () => undefined),
      workerId: 1,
      primaryFailure: null,
      routeLease: {
        leaseId: "lease-bind-failure",
        route: { fingerprint: () => "route-bind-failure" },
      },
    };
    const browserSlots = new Map<number, never>([[1, slot as never]]);
    const primary = new Error("ROUTE_OWNER_BIND_FAILED");

    await expect(closeResidentSlotAfterFailure(slot as never, {
      browserSlots,
      primaryError: primary,
      bindOwner: () => { throw new Error("STATE_STORE_BUSY"); },
    })).rejects.toBe(primary);

    expect(slot.close).toHaveBeenCalledOnce();
    expect(browserSlots).not.toHaveProperty("1");
    expect(
      (primary as Error & { readonly cleanupCause?: unknown }).cleanupCause ??
      primary.cause,
    ).toBeInstanceOf(Error);
  });

  it("keeps a resident slot held when exception cleanup cannot prove closure", async () => {
    const cleanup = new Error("CDP_STILL_CONNECTED");
    const slot = {
      close: vi.fn(async () => { throw cleanup; }),
      workerId: 1,
      primaryFailure: null,
      routeLease: {
        leaseId: "lease-close-failure",
        route: { fingerprint: () => "route-close-failure" },
      },
    };
    const browserSlots = new Map<number, never>([[1, slot as never]]);
    const marked = vi.fn();

    await expect(closeResidentSlotAfterFailure(slot as never, {
      browserSlots,
      primaryError: new Error("TARGET_ADVANCE_FAILED"),
      routeStateStore: { markCleanupUncertain: marked },
    })).rejects.toMatchObject({
      message: "RESIDENT_BROWSER_SLOT_CLEANUP_FAILED",
      cleanupCause: cleanup,
    });

    expect(browserSlots.get(1)).toBe(slot);
    expect(marked).toHaveBeenCalledWith("route-close-failure", "lease-close-failure");
  });

  it("keeps the first attempt failure when resident slot cleanup also fails", () => {
    const primary = new Error("ADSPOWER_CONTEXT_GONE");
    const cleanup = new Error("ADSPOWER_API_REMOTE_ERROR");
    const failure = residentSlotCleanupFailure(primary, cleanup);
    expect(failure).toBeInstanceOf(BatchAttemptCleanupFailure);

    expect(failure.message).toBe("RESIDENT_BROWSER_SLOT_CLEANUP_FAILED");
    expect(failure.cause).toBe(primary);
    expect((failure as Error & { readonly cleanupCause?: unknown }).cleanupCause)
      .toBe(cleanup);
  });

  it("keeps confirmation persistence failures fatal when cleanup also fails", () => {
    const primary = new FatalBatchAttemptError("CONFIRMATION_STATUS_PERSIST_FAILED");
    const failure = residentSlotCleanupFailure(primary, new Error("ADSPOWER_STOP_UNPROVEN"));
    expect(failure).toBeInstanceOf(FatalBatchAttemptError);
    expect(failure.cause).toBe(primary);
  });

  it("keeps a non-NO_SLOTS attempt result as primary when resident cleanup fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-attempt-cleanup-"));
    const applicant = localApplicant("attempt-cleanup", "X1234567L", true);
    const fingerprintValue = applicantCaseFingerprint(applicant);
    const cleanup = new Error("ADSPOWER_API_REMOTE_ERROR");
    const attempt = { outcome: "ACTION_REQUIRED" as const };
    let cleanupCalls = 0;
    let allowCleanup = false;
    const runOneStub = vi.fn(async (...args: Parameters<typeof runOne>) => {
      const dependencies = args[11] as {
        readonly slot?: {
          run(binding: { caseId: string; runId: string }, open: () => Promise<unknown>): Promise<unknown>;
        };
      };
      const runtime = {
        openRun: vi.fn(async () => ({})),
        resetForReuse: vi.fn(async () => undefined),
        close: vi.fn(async () => {
          if (allowCleanup) return;
          cleanupCalls += 1;
          if (cleanupCalls === 2) process.emit("SIGINT");
          throw cleanup;
        }),
      };
      await dependencies.slot!.run(
        { caseId: "case-attempt-cleanup", runId: "run-attempt-cleanup" },
        async () => ({ session: {}, runtime }),
      );
      return attempt;
    });

    try {
      let thrown: unknown;
      try {
        await runBatch(
          new ApplicantStatusStore(join(directory, "applicants.json")),
          new AppointmentStatusStore(join(directory, "appointments")),
          null,
          directory,
          {
            loadSettings: async () => ({
              schemaVersion: 2,
              runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
              network: { mode: "direct-only", routeCooldownSeconds: 1 },
              profiles: { maxProfiles: 15, protectedIds: [] },
              autoVerification: { username: "", apiKey: "" },
              discordWebhook: "",
              debug: false,
            }),
            readApplicants: async () => ({ applicants: [applicant] }),
            buildWork: async () => [{
              id: applicant.id,
              applicant,
              applicantFingerprint: fingerprintValue,
              appointmentStatus: null,
              documentNumber: applicant.documentNumber,
              routing: { mode: "CREATE_NEW" as const },
              confirmationPending: false,
              targetIndex: 0,
            }],
            createDiscord: () => null,
            runOne: runOneStub,
            writeComplete: vi.fn(),
          },
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBe(cleanup);
      expect(cleanupCalls).toBeGreaterThanOrEqual(2);
      expect(runOneStub).toHaveBeenCalledOnce();
    } finally {
      allowCleanup = true;
      await latestLiveBrowserRetention.closeAll();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists PROXY_NO_RESPONSE before a resident close failure can abort the batch", async () => {
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-proxy-cleanup-"));
    const applicant = localApplicant("proxy-cleanup", "X1234567L", true);
    const fingerprintValue = applicantCaseFingerprint(applicant);
    const cleanup = new Error("PROXY_SLOT_CLOSE_UNPROVEN");
    let cleanupCalls = 0;
    let allowCleanup = false;
    const stateBeforeCleanup: {
      current: { readonly routes?: readonly Record<string, unknown>[] } | null;
    } = { current: null };
    const completed: Array<{ readonly routes: readonly unknown[] }> = [];
    const runOneStub = vi.fn(async (...args: Parameters<typeof runOne>) => {
      const dependencies = args[11] as {
        readonly slot?: {
          run(
            binding: { caseId: string; runId: string },
            open: () => Promise<unknown>,
          ): Promise<unknown>;
        };
      };
      if (dependencies.slot === undefined) throw new Error("RESIDENT_SLOT_NOT_WIRED");
      const runtime = {
        openRun: vi.fn(async () => ({})),
        resetForReuse: vi.fn(async () => undefined),
        close: vi.fn(async () => {
          if (allowCleanup) return;
          stateBeforeCleanup.current = JSON.parse(await readFile(join(
            directory,
            "cita-huellas-assistant",
            "network",
            "route-state.json",
          ), "utf8")) as typeof stateBeforeCleanup.current;
          cleanupCalls += 1;
          if (cleanupCalls === 2) process.emit("SIGINT");
          throw cleanup;
        }),
      };
      await dependencies.slot.run(
        { caseId: "case-proxy-cleanup", runId: "run-proxy-cleanup" },
        async () => ({ session: {}, runtime }),
      );
      return { outcome: "PROXY_NO_RESPONSE" as const };
    });
    const settings = {
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
      network: { mode: "proxy-only" as const, routeCooldownSeconds: 900 },
      profiles: { maxProfiles: 15, protectedIds: [] },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    } as const;
    try {
      let thrown: unknown;
      try {
        await runBatch(
          new ApplicantStatusStore(join(directory, "applicants.json")),
          new AppointmentStatusStore(join(directory, "appointments")),
          null,
          directory,
          {
            loadSettings: async () => settings,
            readApplicants: async () => ({ applicants: [applicant] }),
            buildWork: async () => [{
              id: applicant.id,
              applicant,
              applicantFingerprint: fingerprintValue,
              appointmentStatus: null,
              documentNumber: applicant.documentNumber,
              routing: { mode: "CREATE_NEW" as const },
              confirmationPending: false,
              targetIndex: 0,
            }],
            createDiscord: () => null,
            runOne: runOneStub,
            readProxyEntries: async () => ["http://proxy-cleanup.test:8080"],
            writeComplete: (value: typeof completed[number]) => completed.push(value),
          } as never,
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBe(cleanup);

      expect(stateBeforeCleanup.current?.routes?.[0]).toMatchObject({
        state: "DISABLED",
        cleanupUncertain: true,
      });
      expect(completed[0]?.routes).toEqual([
        expect.objectContaining({
          id: "PROXY_1",
          state: "DISABLED",
          cooldownUntil: null,
          cleanupUncertain: true,
        }),
      ]);
      const route = createLiveNetworkRoutes(["http://proxy-cleanup.test:8080"], {
        includeDirect: false,
      })[0]!;
      const store = new LiveNetworkRouteStateStore(join(
        directory,
        "cita-huellas-assistant",
        "network",
        "route-state.json",
      ));
      const restored = await store.restore([route], async () => "UNKNOWN");
      expect(restored[0]).toMatchObject({ state: "DISABLED", cooldownUntil: null });
      expect(new LiveNetworkRoutePool([route], {
        initialState: restored,
      }).acquire()).toBeNull();
    } finally {
      allowCleanup = true;
      await latestLiveBrowserRetention.closeAll();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps an old uncertain route isolated when replacement-slot cleanup fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-old-slot-cleanup-"));
    const applicant = localApplicant("old-slot-cleanup", "X1234567L", true);
    const fingerprintValue = applicantCaseFingerprint(applicant);
    const cleanup = new Error("OLD_SLOT_CLOSE_UNPROVEN");
    let cleanupCalls = 0;
    let allowCleanup = false;
    const attempts: string[] = [];
    let attemptCount = 0;
    const runOneStub = vi.fn(async (...args: Parameters<typeof runOne>) => {
      const routeLease = args[1];
      const dependencies = args[11] as {
        readonly slot?: {
          run(
            binding: { caseId: string; runId: string },
            open: () => Promise<unknown>,
          ): Promise<unknown>;
        };
      };
      attemptCount += 1;
      attempts.push(routeLease.route.id);
      if (dependencies.slot === undefined) throw new Error("RESIDENT_SLOT_NOT_WIRED");
      const runtime = {
        adsPowerProfileId: "old-slot-profile",
        openRun: vi.fn(async () => ({})),
        resetForReuse: vi.fn(async () => undefined),
        close: vi.fn(async () => {
          if (allowCleanup) return;
          cleanupCalls += 1;
          if (cleanupCalls === 2) process.emit("SIGINT");
          throw cleanup;
        }),
      };
      await dependencies.slot.run(
        { caseId: `case-old-slot-${attemptCount}`, runId: `run-old-slot-${attemptCount}` },
        async () => ({ session: {}, runtime }),
      );
      return { outcome: "SHADOW_BAN" as const };
    });
    const settings = {
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
      network: { mode: "proxy-only" as const, routeCooldownSeconds: 900 },
      profiles: { maxProfiles: 15, protectedIds: [] },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    } as const;
    try {
      await expect(runBatch(
        new ApplicantStatusStore(join(directory, "applicants.json")),
        new AppointmentStatusStore(join(directory, "appointments")),
        null,
        directory,
        {
          loadSettings: async () => settings,
          readApplicants: async () => ({ applicants: [applicant] }),
          buildWork: async () => [{
            id: applicant.id,
            applicant,
            applicantFingerprint: fingerprintValue,
            appointmentStatus: null,
            documentNumber: applicant.documentNumber,
            routing: { mode: "CREATE_NEW" as const },
            confirmationPending: false,
            targetIndex: 0,
          }],
          createDiscord: () => null,
          runOne: runOneStub,
          readProxyEntries: async () => [
            "http://old-slot-route.test:8080",
            "http://replacement-route.test:8080",
          ],
          writeComplete: vi.fn(),
        } as never,
      )).rejects.toBe(cleanup);

      expect(attempts).toEqual(["PROXY_1"]);
      const routes = createLiveNetworkRoutes([
        "http://old-slot-route.test:8080",
        "http://replacement-route.test:8080",
      ], { includeDirect: false });
      const store = new LiveNetworkRouteStateStore(join(
        directory,
        "cita-huellas-assistant",
        "network",
        "route-state.json",
      ));
      const restored = await store.restore(routes, async () => "UNKNOWN");
      expect(restored.find(({ id }) => id === "PROXY_1")).toMatchObject({
        state: "COOLDOWN",
        cleanupUncertain: true,
      });
      const persisted = JSON.parse(await readFile(join(
        directory,
        "cita-huellas-assistant",
        "network",
        "route-state.json",
      ), "utf8")) as {
        readonly routes: readonly Record<string, unknown>[];
      };
      expect(persisted.routes.find(({ id }) => id === "PROXY_1"))
        .toMatchObject({
          cleanupUncertain: true,
          owner: { adsPowerProfileId: "old-slot-profile" },
        });
      expect(restored.find(({ id }) => id === "PROXY_2")).toMatchObject({
        state: "AVAILABLE",
      });
      expect(restored.find(({ id }) => id === "PROXY_2")?.cleanupUncertain)
        .not.toBe(true);
      expect(new LiveNetworkRoutePool(routes, {
        initialState: restored,
      }).acquire()?.route.id).toBe("PROXY_2");
    } finally {
      allowCleanup = true;
      await latestLiveBrowserRetention.closeAll();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rotates applicant identity and preserves Shadow Ban evidence when profile cleanup fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-shadow-cleanup-"));
    const applicant = localApplicant("shadow-cleanup", "X1234567L", true);
    const fingerprintValue = applicantCaseFingerprint(applicant);
    const cleanup = new Error("SHADOW_PROFILE_DELETE_UNPROVEN");
    const evidence = {
      operationCode: "DB409224979CCEB4E5A7524F6AFC3CEFmol1",
      occurredAt: "26/08/2026 22:19:17",
    };
    const attempts: Array<{ readonly routeId: string; readonly document: string }> = [];
    const events: Array<{
      readonly outcome?: string;
      readonly shadowBanEvidence?: unknown;
      readonly cleanupUncertain?: boolean;
      readonly cleanupFailure?: string;
    }> = [];
    const cleanupNotices: Array<{ readonly message: string }> = [];
    let attemptCount = 0;
    const runOneStub = vi.fn(async (...args: Parameters<typeof runOne>) => {
      const candidate = args[0] as {
        readonly activeDocument: { readonly current: string };
      };
      const routeLease = args[1];
      const dependencies = args[11] as {
        readonly slot?: {
          run(
            binding: { caseId: string; runId: string },
            open: () => Promise<unknown>,
          ): Promise<unknown>;
        };
      };
      attemptCount += 1;
      attempts.push({ routeId: routeLease.route.id, document: candidate.activeDocument.current });
      if (dependencies.slot === undefined) throw new Error("RESIDENT_SLOT_NOT_WIRED");
      if (attemptCount === 1) {
        const runtime = {
          openRun: vi.fn(async () => ({})),
          resetForReuse: vi.fn(async () => undefined),
          close: vi.fn()
            .mockRejectedValueOnce(cleanup)
            .mockResolvedValue(undefined),
        };
        await dependencies.slot.run(
          { caseId: "case-shadow-cleanup", runId: "run-shadow-cleanup" },
          async () => ({ session: {}, runtime }),
        );
        return { outcome: "SHADOW_BAN" as const, shadowBanEvidence: evidence };
      }
      process.emit("SIGINT");
      return { outcome: "STOPPED_AT_CHECKPOINT" as const };
    });
    const discord = {
      initialize: vi.fn(async () => undefined),
      heartbeat: vi.fn(async () => undefined),
      attemptStarted: vi.fn(async () => undefined),
      attemptFinished: vi.fn(async (
        _applicantId: string,
        outcome: string,
        _delay: number,
        shadowBanEvidence?: unknown,
      ) => { events.push({ outcome, shadowBanEvidence }); }),
      majorEvent: vi.fn(async (
        _applicantId: string,
        _type: string,
        message: string,
      ) => { cleanupNotices.push({ message }); }),
      finishBatch: vi.fn(async () => undefined),
    };
    const settings = {
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
      network: { mode: "proxy-only" as const, routeCooldownSeconds: 900 },
      profiles: { maxProfiles: 15, protectedIds: [] },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    } as const;
    try {
      await runBatch(
        new ApplicantStatusStore(join(directory, "applicants.json")),
        new AppointmentStatusStore(join(directory, "appointments")),
        null,
        directory,
        {
          loadSettings: async () => settings,
          readApplicants: async () => ({ applicants: [applicant] }),
          buildWork: async () => [{
            id: applicant.id,
            applicant,
            applicantFingerprint: fingerprintValue,
            appointmentStatus: null,
            documentNumber: applicant.documentNumber,
            routing: { mode: "CREATE_NEW" as const },
            confirmationPending: false,
            targetIndex: 0,
          }],
          createDiscord: () => discord as never,
          runOne: runOneStub,
          readProxyEntries: async () => [
            "http://shadow-cleanup-a.test:8080",
            "http://shadow-cleanup-b.test:8080",
          ],
          writeComplete: vi.fn(),
        } as never,
      );

      expect(attempts).toEqual([
        { routeId: "PROXY_1", document: applicant.documentNumber },
        { routeId: "PROXY_2", document: expect.any(String) },
      ]);
      expect(attempts[1]!.document).not.toBe(applicant.documentNumber);
      expect(events).toContainEqual(expect.objectContaining({
        outcome: "SHADOW_BAN",
        shadowBanEvidence: evidence,
      }));
      expect(cleanupNotices).toContainEqual(expect.objectContaining({
        message: expect.stringContaining("清理待确认"),
      }));
      const routes = createLiveNetworkRoutes([
        "http://shadow-cleanup-a.test:8080",
        "http://shadow-cleanup-b.test:8080",
      ], { includeDirect: false });
      const store = new LiveNetworkRouteStateStore(join(
        directory,
        "cita-huellas-assistant",
        "network",
        "route-state.json",
      ));
      const restored = await store.restore(routes, async () => "UNKNOWN");
      expect(restored.find(({ id }) => id === "PROXY_1")).toMatchObject({
        state: "AVAILABLE",
        cooldownUntil: null,
      });
      expect(restored.find(({ id }) => id === "PROXY_1")?.cleanupUncertain)
        .not.toBe(true);
      const persisted = JSON.parse(await readFile(join(
        directory,
        "cita-huellas-assistant",
        "network",
        "route-state.json",
      ), "utf8")) as {
        readonly routes: readonly Record<string, unknown>[];
      };
      expect(persisted.routes.find(({ id }) => id === "PROXY_1"))
        .not.toHaveProperty("owner");
      const restarted = new LiveNetworkRoutePool(routes, {
        initialState: restored,
      });
      expect(restarted.acquire()?.route.id).toBe("PROXY_1");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("clears route uncertainty after an outer destructive slot retry proves cleanup", async () => {
    const directory = await mkdtemp(join(tmpdir(), "run-live-batch-recovered-cleanup-"));
    const applicant = localApplicant("recovered-cleanup", "X1234567L", true);
    const fingerprintValue = applicantCaseFingerprint(applicant);
    const firstDiscardFailure = new Error("PROFILE_DISCARD_TRANSIENT");
    const secondDiscardFailure = new Error("PROFILE_DISCARD_RETRY_FAILED");
    const completed: Array<{ readonly routes?: readonly Record<string, unknown>[] }> = [];
    const cleanupNotices: string[] = [];
    const discord = {
      initialize: vi.fn(async () => undefined),
      heartbeat: vi.fn(async () => undefined),
      attemptStarted: vi.fn(async () => undefined),
      attemptFinished: vi.fn(async () => undefined),
      majorEvent: vi.fn(async (
        _applicantId: string,
        _type: string,
        message: string,
      ) => { cleanupNotices.push(message); }),
      finishBatch: vi.fn(async () => undefined),
    };
    let attemptCount = 0;
    const runOneStub = vi.fn(async (...args: Parameters<typeof runOne>) => {
      const routeLease = args[1];
      const dependencies = args[11] as {
        readonly slot?: {
          readonly runtime: {
            readonly discardForRejection?: () => Promise<void>;
          } | null;
          run(
            binding: { caseId: string; runId: string },
            open: () => Promise<unknown>,
          ): Promise<unknown>;
        };
      };
      attemptCount += 1;
      if (dependencies.slot === undefined) throw new Error("RESIDENT_SLOT_NOT_WIRED");
      if (attemptCount === 1) {
        let rejectionProof = false;
        const discardForRejection = vi.fn()
          .mockRejectedValueOnce(firstDiscardFailure)
          .mockRejectedValueOnce(secondDiscardFailure)
          .mockImplementationOnce(async () => { rejectionProof = true; });
        const runtime = {
          adsPowerProfileId: "recovered-profile",
          openRun: vi.fn(async () => ({})),
          resetForReuse: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          discardForRejection,
          get rejectionCleanupComplete() { return rejectionProof; },
        };
        await dependencies.slot.run(
          { caseId: "case-recovered-cleanup", runId: "run-recovered-cleanup" },
          async () => ({ session: {}, runtime }),
        );
        await expect(dependencies.slot.runtime?.discardForRejection?.())
          .rejects.toBe(firstDiscardFailure);
        await expect(dependencies.slot.runtime?.discardForRejection?.())
          .rejects.toBe(secondDiscardFailure);
        return {
          outcome: "SHADOW_BAN" as const,
          cleanupUncertain: true,
          cleanupFailure: "PROFILE_DISCARD_RETRY_FAILED",
        };
      }
      process.emit("SIGINT");
      return { outcome: "STOPPED_AT_CHECKPOINT" as const };
    });
    const settings = {
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 0 },
      network: { mode: "proxy-only" as const, routeCooldownSeconds: 900 },
      profiles: { maxProfiles: 15, protectedIds: [] },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    } as const;
    try {
      await runBatch(
        new ApplicantStatusStore(join(directory, "applicants.json")),
        new AppointmentStatusStore(join(directory, "appointments")),
        null,
        directory,
        {
          loadSettings: async () => settings,
          readApplicants: async () => ({ applicants: [applicant] }),
          buildWork: async () => [{
            id: applicant.id,
            applicant,
            applicantFingerprint: fingerprintValue,
            appointmentStatus: null,
            documentNumber: applicant.documentNumber,
            routing: { mode: "CREATE_NEW" as const },
            confirmationPending: false,
            targetIndex: 0,
          }],
          createDiscord: () => discord as never,
          runOne: runOneStub,
          readProxyEntries: async () => [
            "http://recovered-cleanup-a.test:8080",
            "http://recovered-cleanup-b.test:8080",
          ],
          writeComplete: (value: { readonly routes?: readonly Record<string, unknown>[] }) => {
            completed.push(value);
          },
        } as never,
      );

      expect(runOneStub).toHaveBeenCalledTimes(2);
      const firstRoute = completed.at(-1)?.routes?.find(({ id }) => id === "PROXY_1");
      expect(firstRoute).toMatchObject({
        state: "COOLDOWN",
        cooldownUntil: expect.any(String),
      });
      expect(firstRoute).not.toHaveProperty("cleanupUncertain");
      expect(cleanupNotices).toContain("清理重试已恢复。");
      expect(cleanupNotices.join(" ")).not.toContain("PROFILE_DISCARD");

      const routes = createLiveNetworkRoutes([
        "http://recovered-cleanup-a.test:8080",
        "http://recovered-cleanup-b.test:8080",
      ], { includeDirect: false });
      const store = new LiveNetworkRouteStateStore(join(
        directory,
        "cita-huellas-assistant",
        "network",
        "route-state.json",
      ));
      const restored = await store.restore(routes, async () => "UNKNOWN");
      expect(restored.find(({ id }) => id === "PROXY_1")).not.toHaveProperty("cleanupUncertain");
      expect(restored.find(({ id }) => id === "PROXY_1")).toMatchObject({
        state: "AVAILABLE", cooldownUntil: null,
      });
      expect(new LiveNetworkRoutePool(routes, {
        initialState: restored,
      }).acquire()?.route.id).toBe("PROXY_1");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("maps integrations and debug only from the unified batch snapshot", () => {
    const secret = "snapshot-secret";
    const integrations = integrationSettingsFromUnifiedSettings({
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 15 },
      network: { mode: "direct-only", routeCooldownSeconds: 300 },
      profiles: { maxProfiles: 15, protectedIds: ["k1578wth"] },
      autoVerification: { username: "snapshot-user", apiKey: secret },
      discordWebhook: "https://discord.com/api/webhooks/100/snapshot-token",
      debug: false,
    });

    expect(integrations.autoVerification).toMatchObject({
      username: "snapshot-user", apiKey: secret, country: "ES", website: "4146",
    });
    expect(integrations.discord).toMatchObject({ enabled: true });
    expect(integrations.debug).toEqual({ configured: true, enabled: false });
    expect(JSON.stringify({
      ...integrations,
      autoVerification: integrations.autoVerification === null ? null : {
        ...integrations.autoVerification, apiKey: "********",
      },
      discord: { ...integrations.discord, webhookUrl: "********" },
    })).not.toContain(secret);
  });
  it("maps the authoritative unified snapshot without consulting legacy network settings", () => {
    const settings = liveNetworkSettingsFromUnifiedSettings({
      schemaVersion: 2,
      runtime: {
        concurrentBrowsers: 4,
        caseLimit: 2,
        attemptIntervalSeconds: 15,
      },
      network: {
        mode: "direct-then-proxy",
        routeCooldownSeconds: 420,
      },
      profiles: { maxProfiles: 15, protectedIds: ["k1578wth"] },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    });

    expect(settings).toEqual({
      networkMode: "DIRECT_THEN_PROXY",
      headless: false,
      proxyFile: "proxies.local.txt",
      threads: 4,
      routeCooldownSeconds: 420,
      cycleDelaySeconds: 15,
      protectedIds: ["k1578wth"],
      persistentProfiles: true,
      maxPersistentProfiles: 15,
      onExitIpChange: "switch-profile",
    });
    expect(settings).not.toHaveProperty("proxyType");
  });

  it("maps the v2 Profile limit while keeping every configured protection ID", () => {
    const settings = liveNetworkSettingsFromUnifiedSettings({
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 15 },
      network: { mode: "proxy-only", routeCooldownSeconds: 300 },
      profiles: { maxProfiles: 15, protectedIds: ["k1578wth", "custom-profile", "worker-owned_3"] },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    });

    expect(settings).toMatchObject({
      networkMode: "PROXY_ONLY",
      persistentProfiles: true,
      maxPersistentProfiles: 15,
      protectedIds: ["k1578wth", "custom-profile", "worker-owned_3"],
    });
    expect(settings).not.toHaveProperty("proxyType");
  });

  it("maps configured desktop systems into the live profile settings", () => {
    const settings = liveNetworkSettingsFromUnifiedSettings({
      schemaVersion: 2,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 15 },
      network: { mode: "proxy-only", routeCooldownSeconds: 300 },
      profiles: {
        maxProfiles: 15,
        protectedIds: ["k1578wth"],
        browserSystems: ["macos", "linux"],
        headless: true,
      },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    });

    expect(settings).toMatchObject({
      browserSystems: ["macos", "linux"],
      headless: true,
    });
  });

  it("passes every configured protection ID from runOne to the attempt boundary", async () => {
    const captured: Array<{ readonly profileSettings?: unknown }> = [];
    const runApplicant = vi.fn(async (
      _applicant: unknown,
      _target: unknown,
      _route: unknown,
      options: { readonly profileSettings?: unknown },
    ) => {
      captured.push(options);
      return { outcome: "NO_SLOTS" as const };
    });
    const applicant = localApplicant("protected-boundary", "X1234567L", true);
    const record = {
      id: applicant.id,
      applicant,
      applicantFingerprint: fingerprint,
      activeDocument: {
        current: applicant.documentNumber,
        forAttempt: (value: LocalApplicant) => value,
      },
      targets: [{ province: "MADRID", acceptableOffices: [] }],
      targetIndex: 0,
      targetCount: 1,
      targetEligibleAt: [0],
      durableConfirmation: runtimeState(),
      routing: { mode: "CREATE_NEW" },
    };
    const route = {
      id: "DIRECT",
      kind: "DIRECT",
      fingerprint: () => "DIRECT",
      environment: (environment: NodeJS.ProcessEnv) => ({ ...environment }),
    };
    const settings = {
      networkMode: "DIRECT_ONLY",
      proxyFile: null,
      threads: 1,
      routeCooldownSeconds: 300,
      cycleDelaySeconds: 15,
      protectedIds: ["custom-protected-a", "custom-protected-b"],
      headless: true,
      persistentProfiles: true,
      maxPersistentProfiles: 15,
      onExitIpChange: "switch-profile",
    };

    await expect(runOne(
      record as never,
      { leaseId: "lease", route } as never,
      new AbortController().signal,
      null,
      settings as never,
      { disable: vi.fn(async () => undefined) } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      1,
      { runApplicantAttempt: runApplicant as never },
    )).resolves.toEqual({ outcome: "NO_SLOTS" });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.profileSettings).toEqual({
      headless: true,
      persistentProfiles: true,
      maxPersistentProfiles: 15,
      protectedIds: ["custom-protected-a", "custom-protected-b"],
      onExitIpChange: "switch-profile",
    });
  });

  it("limits only new work while always including recovery work", () => {
    const work = [
      { id: "recover", routing: { mode: "RECOVER_EXISTING" } },
      { id: "unknown", routing: { mode: "RECONCILE_UNKNOWN" } },
      { id: "new-1", routing: { mode: "CREATE_NEW" } },
      { id: "new-2", routing: { mode: "CREATE_NEW" } },
      { id: "new-3", routing: { mode: "CREATE_NEW" } },
    ] as never;

    expect(selectRestartSafeBatchWork(work, 2)).toMatchObject({
      selectedNew: 2,
      excludedByCaseLimit: 1,
      recovery: 2,
      selectedWork: [
        { id: "recover" }, { id: "unknown" }, { id: "new-1" }, { id: "new-2" },
      ],
    });
    expect(selectRestartSafeBatchWork(work, null)).toMatchObject({
      selectedNew: 3,
      excludedByCaseLimit: 0,
      recovery: 2,
    });
  });

  it("creates an active attempt identity that rotates both NIE and phone without changing source applicant data", () => {
    const applicant = localApplicant("identity", "X1234567L", true);
    const active = createActiveApplicantIdentity(
      { documentNumber: applicant.documentNumber, applicant } as never,
      () => "Y7654321G",
      () => "712345678",
    );

    active.recordAttemptOutcome("SHADOW_BAN");

    expect(active.forAttempt(applicant)).toMatchObject({
      documentNumber: "Y7654321G",
      phone: "712345678",
    });
    expect(applicant).toMatchObject({
      documentNumber: "X1234567L",
      phone: "+34123456789",
    });
  });

  it("preserves shadow-ban evidence and halts retries when atomic identity rotation fails", () => {
    const applicant = localApplicant("identity-failure", "X1234567L", true);
    const active = createActiveApplicantIdentity(
      { documentNumber: applicant.documentNumber, applicant } as never,
      () => "Y7654321G",
      () => { throw new Error("phone unavailable"); },
    );
    const attempt = {
      outcome: "SHADOW_BAN" as const,
      shadowBanEvidence: {
        operationCode: "DB409224979CCEB4E5A7524F6AFC3CEFmol1",
        occurredAt: "26/08/2026 22:19:17",
      },
    };

    expect(preserveShadowBanOnRotationFailure(active, attempt)).toEqual({
      ...attempt,
      haltApplicant: true,
      shadowBanRotationFailed: true,
    });
    expect(active.forAttempt(applicant)).toEqual(applicant);
  });

  it("rotates NIE before phone only after a shadow-ban result", () => {
    const applicant = localApplicant("identity-order", "X1234567L", true);
    const calls: string[] = [];
    const active = createActiveApplicantIdentity(
      { documentNumber: applicant.documentNumber, applicant } as never,
      () => { calls.push("nie"); return "Y7654321G"; },
      () => { calls.push("phone"); return "712345678"; },
    );
    const noSlots = { outcome: "NO_SLOTS" as const };
    expect(preserveShadowBanOnRotationFailure(active, noSlots)).toBe(noSlots);
    expect(calls).toEqual([]);
    const shadowBan = { outcome: "SHADOW_BAN" as const };
    expect(preserveShadowBanOnRotationFailure(active, shadowBan)).toBe(shadowBan);
    expect(calls).toEqual(["nie", "phone"]);
    expect(active.forAttempt(applicant)).toMatchObject({
      documentNumber: "Y7654321G",
      phone: "712345678",
    });
  });
});

describe("durable confirmation handlers", () => {
  it("does not continue a disabled continuous applicant after a non-ideal confirmation", () => {
    const decision = classifyConfirmationContinuation(confirmation, {
      enabled: false,
      condition_continuos: true,
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-03",
        dailyTimeRanges: [],
      },
    } as never);

    expect(decision).toMatchObject({
      continueAfterConfirmation: false,
      authoritativePreference: { idealDate: false },
    });
  });

  it("keeps restart planning pure for a disabled continuous applicant with saved non-ideal history", async () => {
    const { decideRestartAppointment } = await import(
      "../../src/app/continuous-appointment-policy.js"
    );
    const status = withPdfStatus(withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId: "disabled-continuous",
        fingerprint,
        updatedAt: "2026-08-27T12:00:00.000Z",
      }),
      storedConfirmation("LOC-DISABLED-CONTINUOUS", "X1111111A"),
    ), {
      status: "SAVED",
      evidence: {
        uri: "file:///C:/receipts/disabled-continuous.pdf",
        sha256: `sha256:${"c".repeat(64)}`,
        byteLength: 123,
      },
      failureReason: null,
      updatedAt: "2026-08-27T12:05:00.000Z",
    });

    expect(decideRestartAppointment({
      enabled: false,
      condition_continuos: true,
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-03",
        dailyTimeRanges: [],
      },
    }, status)).toEqual({ kind: "SKIP" });
  });

  it("records a first disable failure and leaves a recovery-only restart route", async () => {
    const directory = await mkdtemp(join(tmpdir(), "disable-failure-recovery-"));
    const store = new AppointmentStatusStore(directory);
    const state = runtimeState();
    const disableApplicant = vi.fn(async () => {
      throw new Error("STATUS_WRITE_FAILED");
    });
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: "applicant-disable-failure",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state,
        statusStore: store,
        disableApplicant,
        clock: () => new Date("2026-08-27T12:01:00.000Z"),
      });

      await expect(handlers.onWebsiteConfirmed(confirmation, "Y1234567X"))
        .rejects.toThrow("APPLICANT_DISABLE_FAILED");

      const persisted = await store.load("applicant-disable-failure", fingerprint);
      expect(persisted).toMatchObject({
        latestAttempt: {
          outcome: "APPLICANT_DISABLE_FAILED",
          reason: "APPLICANT_DISABLE_FAILED",
        },
        appointment: { state: "CONFIRMED" },
      });
      expect(state.disableFailed).toBe(true);

      const { decideRestartAppointment } = await import(
        "../../src/app/continuous-appointment-policy.js"
      );
      expect(decideRestartAppointment({
        enabled: true,
        condition_continuos: true,
        appointmentWindow: {
          dateFrom: "2026-09-01",
          dateTo: "2026-09-03",
          dailyTimeRanges: [],
        },
      }, persisted)).toMatchObject({
        kind: "RECOVER_EXISTING",
        locator: "LOC-ROTATED",
      });
      expect(routeNextAttemptFailClosed(
        { appointmentStatus: persisted, persistenceFailed: false },
        { mode: "CREATE_NEW" },
      )).toMatchObject({ mode: "RECOVER_EXISTING", locator: "LOC-ROTATED" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("forces recovery from the runtime disable-failure flag even when its marker write is unavailable", () => {
    const status = withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId: "applicant-disable-failure-runtime",
        fingerprint,
        updatedAt: "2026-08-27T12:00:00.000Z",
      }),
      storedConfirmation("LOC-RUNTIME-DISABLE-FAILURE", "Y1234567X"),
    );

    expect(routeNextAttemptFailClosed(
      {
        appointmentStatus: status,
        persistenceFailed: false,
        disableFailed: true,
      },
      { mode: "CREATE_NEW" },
    )).toMatchObject({
      mode: "RECOVER_EXISTING",
      locator: "LOC-RUNTIME-DISABLE-FAILURE",
    });
  });

  it("classifies and persists the authoritative website date when local recovery is stale", async () => {
    const directory = await mkdtemp(join(tmpdir(), "authoritative-date-recovery-"));
    const store = new AppointmentStatusStore(directory);
    const applicantId = "applicant-stale-date";
    const initial = withPdfStatus(withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId,
        fingerprint,
        updatedAt: "2026-08-27T12:00:00.000Z",
      }),
      storedConfirmation("LOC-STALE", "Y1234567X"),
    ), {
      status: "SAVED",
      evidence: {
        uri: "file:///C:/receipts/stale.pdf",
        sha256: `sha256:${"a".repeat(64)}`,
        byteLength: 123,
      },
      failureReason: null,
      updatedAt: "2026-08-27T12:05:00.000Z",
    });
    await store.save(initial);
    const state: DurableConfirmationRuntimeState = {
      appointmentStatus: await store.load(applicantId, fingerprint),
      persistenceFailed: false,
    };
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId,
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state,
        statusStore: store,
        condition_continuos: true,
        appointmentWindow: {
          dateFrom: "2026-09-01",
          dateTo: "2026-09-03",
          dailyTimeRanges: [],
        },
      });

      await expect(handlers.onWebsiteConfirmed({
        ...confirmation,
        locator: "LOC-STALE",
        date: "2026-09-08",
        source: "POST_SUBMIT_LOOKUP" as never,
      }, "Y1234567X")).resolves.toMatchObject({
        continueAfterConfirmation: true,
        authoritativePreference: { date: "2026-09-08", idealDate: false },
      });

      const reconciled = await store.load(applicantId, fingerprint);
      expect(reconciled).toMatchObject({
        appointments: [{
          confirmation: { locator: "LOC-STALE", date: "2026-09-08" },
          pdf: { status: "PENDING" },
        }],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["ordinary first confirmation", false, undefined, "2026-09-08", false],
    ["continuous outside-date confirmation", true, {
      dateFrom: "2026-09-01",
      dateTo: "2026-09-03",
      dailyTimeRanges: [{ start: "09:00", end: "13:00" }],
    }, "2026-09-08", true],
    ["continuous ideal-date confirmation", true, {
      dateFrom: "2026-09-01",
      dateTo: "2026-09-03",
      dailyTimeRanges: [{ start: "09:00", end: "13:00" }],
    }, "2026-09-02", false],
    ["ideal date with non-ideal time still stops", true, {
      dateFrom: "2026-09-01",
      dateTo: "2026-09-03",
      dailyTimeRanges: [{ start: "09:00", end: "13:00" }],
    }, "2026-09-02", false],
  ] as const)(
    "%s",
    async (_label, condition_continuos, appointmentWindow, date, shouldContinue) => {
      const disable = vi.fn(async () => undefined);
      const state = runtimeState();
      const handlers = createDurableConfirmationHandlers({
        applicantId: "applicant-a",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state,
        statusStore: { save: vi.fn(async () => undefined) },
        disableApplicant: disable,
        condition_continuos,
        appointmentWindow,
        clock: () => new Date("2026-08-27T12:01:00.000Z"),
      } as never);

      const decision = await handlers.onWebsiteConfirmed({
        ...confirmation,
        date,
        time: date === "2026-09-02" ? "18:00" : "10:30",
      }, "Y1234567X");

      expect(decision).toMatchObject({
        continueAfterConfirmation: shouldContinue,
        authoritativePreference: {
          idealDate: appointmentWindow === undefined || date === "2026-09-02",
        },
      });
      if (shouldContinue) expect(disable).not.toHaveBeenCalled();
      else expect(disable).toHaveBeenCalledOnce();
    },
  );

  it("returns action required when the authoritative confirmation date is missing", async () => {
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state: runtimeState(),
      statusStore: { save: vi.fn(async () => undefined) },
      condition_continuos: true,
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-03",
        dailyTimeRanges: [],
      },
    } as never);

    await expect(handlers.onWebsiteConfirmed({
      ...confirmation,
      date: undefined,
    } as never, "Y1234567X")).rejects.toThrow("CONFIRMATION_DATE_MISSING");
  });

  it("schedules PDF-pending and PDF-failed recovery from durable status even after the applicant is disabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "restart-safe-work-"));
    const store = new AppointmentStatusStore(directory);
    const confirmedApplicant = {
      ...localApplicant("confirmed", "X1111111A", false),
      targets: [
        { province: "MADRID", offices: ["OFICINA A"] },
        { province: "BARCELONA", offices: ["OFICINA B"] },
      ],
    };
    const failedApplicant = localApplicant("failed", "X2222222B", false);
    const savedApplicant = localApplicant("saved", "X5555555E", false);
    const unknownApplicant = localApplicant("unknown", "X3333333C", true);
    const freshApplicant = localApplicant("fresh", "X4444444D", true);
    try {
      const confirmedFingerprint = applicantFingerprint(confirmedApplicant);
      const failedFingerprint = applicantFingerprint(failedApplicant);
      const savedFingerprint = applicantFingerprint(savedApplicant);
      const unknownFingerprint = applicantFingerprint(unknownApplicant);
      const confirmed = withAppointmentConfirmation(
        createAppointmentStatusRecord({
          applicantId: confirmedApplicant.id,
          fingerprint: confirmedFingerprint,
          updatedAt: "2026-08-27T12:00:00.000Z",
        }),
        storedConfirmation("LOC-CONFIRMED", "Y7654321Z", "BARCELONA"),
      );
      const failed = withPdfStatus(withAppointmentConfirmation(
        createAppointmentStatusRecord({
          applicantId: failedApplicant.id,
          fingerprint: failedFingerprint,
          updatedAt: "2026-08-27T12:00:00.000Z",
        }),
        storedConfirmation("LOC-FAILED", "Y1111111Q"),
      ), {
        status: "FAILED",
        evidence: null,
        failureReason: "PDF_EXPORT_FAILED",
        updatedAt: "2026-08-27T12:05:00.000Z",
      });
      const saved = withPdfStatus(withAppointmentConfirmation(
        createAppointmentStatusRecord({
          applicantId: savedApplicant.id,
          fingerprint: savedFingerprint,
          updatedAt: "2026-08-27T12:00:00.000Z",
        }),
        storedConfirmation("LOC-SAVED", "Y2222222R"),
      ), {
        status: "SAVED",
        evidence: {
          uri: "file:///C:/receipts/saved.pdf",
          sha256: `sha256:${"b".repeat(64)}`,
          byteLength: 321,
        },
        failureReason: null,
        updatedAt: "2026-08-27T12:05:00.000Z",
      });
      const unknown = withAppointmentResultUnknown(createAppointmentStatusRecord({
        applicantId: unknownApplicant.id,
        fingerprint: unknownFingerprint,
        updatedAt: "2026-08-27T12:00:00.000Z",
      }), "2026-08-27T12:03:00.000Z");
      await Promise.all([store.save(confirmed), store.save(failed), store.save(saved), store.save(unknown)]);

      const work = await buildRestartSafeBatchWork(
        [confirmedApplicant, failedApplicant, savedApplicant, unknownApplicant, freshApplicant],
        store,
      );

      expect(work.map(({ id, routing, confirmationPending }) => ({
        id,
        mode: routing.mode,
        confirmationPending,
      }))).toEqual([
        { id: "confirmed", mode: "RECOVER_EXISTING", confirmationPending: false },
        { id: "failed", mode: "RECOVER_EXISTING", confirmationPending: false },
        { id: "unknown", mode: "RECONCILE_UNKNOWN", confirmationPending: false },
        { id: "fresh", mode: "CREATE_NEW", confirmationPending: false },
      ]);
      expect(work[0]).toMatchObject({
        documentNumber: "Y7654321Z",
        targetIndex: 1,
        routing: { mode: "RECOVER_EXISTING", locator: "LOC-CONFIRMED" },
      });
      expect(work[1]).toMatchObject({ documentNumber: "Y1111111Q" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists the RESULT_UNKNOWN front-door latch in the real store before submit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "submit-latch-"));
    const store = new AppointmentStatusStore(directory);
    const state = runtimeState();
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: "applicant-a",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        route: "DIRECT",
        state,
        statusStore: store,
        clock: () => new Date("2026-08-27T12:01:00.000Z"),
      });

      await handlers.onBeforeFinalSubmit();

      await expect(store.load("applicant-a", fingerprint)).resolves.toMatchObject({
        appointment: { state: "RESULT_UNKNOWN", confirmation: null },
        latestAttempt: {
          outcome: "SUBMIT_RESULT_UNKNOWN",
          province: "MADRID",
          route: "DIRECT",
        },
      });
      expect(state.appointmentStatus).toMatchObject({
        appointment: { state: "RESULT_UNKNOWN" },
      });
      expect(routeNextAttemptFailClosed(state, { mode: "CREATE_NEW" })).toEqual({
        mode: "RECONCILE_UNKNOWN",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("allows both parallel workers to submit for an applicant", async () => {
    const directory = await mkdtemp(join(tmpdir(), "parallel-submit-claim-"));
    const store = new AppointmentStatusStore(directory);
    try {
      const first = createDurableConfirmationHandlers({
        applicantId: "applicant-parallel-claim",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state: runtimeState(),
        statusStore: store,
      });
      const second = createDurableConfirmationHandlers({
        applicantId: "applicant-parallel-claim",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state: runtimeState(),
        statusStore: store,
      });

      const results = await Promise.allSettled([
        first.onBeforeFinalSubmit(),
        second.onBeforeFinalSubmit(),
      ]);

      expect(results.every(({ status }) => status === "fulfilled")).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("allows another submit while the first result is unknown", async () => {
    const directory = await mkdtemp(join(tmpdir(), "parallel-submit-claim-state-"));
    const store = new AppointmentStatusStore(directory);
    const firstState = runtimeState();
    const secondState = runtimeState();
    try {
      const first = createDurableConfirmationHandlers({
        applicantId: "applicant-claim-state",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state: firstState,
        statusStore: store,
      });
      const second = createDurableConfirmationHandlers({
        applicantId: "applicant-claim-state",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state: secondState,
        statusStore: store,
      });

      await first.onBeforeFinalSubmit();
      await expect(second.onBeforeFinalSubmit()).resolves.toBeUndefined();

      expect(secondState.persistenceFailed).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("allows an in-flight worker to submit without overwriting a confirmed record", async () => {
    const directory = await mkdtemp(join(tmpdir(), "persisted-confirmed-claim-"));
    const store = new AppointmentStatusStore(directory);
    const persisted = withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId: "applicant-persisted-confirmed",
        fingerprint,
        updatedAt: "2026-08-27T12:00:00.000Z",
      }),
      storedConfirmation("LOC-PERSISTED", "Y1234567X"),
    );
    await store.save(persisted);
    const statusFile = appointmentStatusFile(
      directory,
      persisted.applicantId,
      fingerprint,
    );
    const before = await readFile(statusFile, "utf8");
    const state = runtimeState();
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: persisted.applicantId,
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state,
        statusStore: store,
      });

      await expect(handlers.onBeforeFinalSubmit()).resolves.toBeUndefined();
      expect(state.persistenceFailed).toBe(false);
      await expect(store.load(persisted.applicantId, fingerprint)).resolves.toEqual(persisted);
      await expect(readFile(statusFile, "utf8")).resolves.toBe(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("lets both parallel runOne attempts reach final submit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "parallel-submit-claim-run-one-"));
    const applicant = localApplicant("parallel-run-one", "X1234567L", true);
    const state = runtimeState();
    const activeDocument = {
      current: applicant.documentNumber,
      currentPhone: applicant.phone,
      replacementCount: 0,
      rotateAfterShadowBan: vi.fn(),
      recordAttemptOutcome: vi.fn(),
      forAttempt: (value: LocalApplicant) => value,
    };
    const record = {
      id: applicant.id,
      applicant,
      applicantFingerprint: applicantCaseFingerprint(applicant),
      activeDocument,
      targets: [{ province: "MADRID", acceptableOffices: [] }],
      targetIndex: 0,
      targetCount: 1,
      targetEligibleAt: [0],
      durableConfirmation: state,
      routing: { mode: "CREATE_NEW" as const },
    };
    const route = {
      id: "DIRECT",
      kind: "DIRECT" as const,
      fingerprint: () => "DIRECT",
      environment: (environment: NodeJS.ProcessEnv) => ({ ...environment }),
    };
    const settings = {
      networkMode: "DIRECT_ONLY" as const,
      proxyFile: null,
      threads: 2,
      routeCooldownSeconds: 300,
      cycleDelaySeconds: 0,
      protectedIds: [],
      persistentProfiles: true,
      maxPersistentProfiles: 15,
      onExitIpChange: "switch-profile" as const,
    };
    const runApplicant = vi.fn(async (
      _attemptApplicant: unknown,
      _target: unknown,
      _route: unknown,
      options: { readonly onBeforeFinalSubmit?: () => Promise<void> },
    ) => {
      await options.onBeforeFinalSubmit?.();
      return { outcome: "NO_SLOTS" as const };
    });
    try {
      const results = await Promise.all([
        runOne(
          record as never,
          { leaseId: "lease-1", route } as never,
          new AbortController().signal,
          null,
          settings as never,
          { disable: vi.fn(async () => undefined) } as never,
          new AppointmentStatusStore(directory),
          undefined,
          undefined,
          undefined,
          1,
          { runApplicantAttempt: runApplicant as never },
        ),
        runOne(
          record as never,
          { leaseId: "lease-2", route } as never,
          new AbortController().signal,
          null,
          settings as never,
          { disable: vi.fn(async () => undefined) } as never,
          new AppointmentStatusStore(directory),
          undefined,
          undefined,
          undefined,
          2,
          { runApplicantAttempt: runApplicant as never },
        ),
      ]);

      expect(results.map(({ outcome }) => outcome).sort()).toEqual([
        "NO_SLOTS",
        "NO_SLOTS",
      ]);
      expect(state.persistenceFailed).toBe(false);
      expect(record.routing).toEqual({ mode: "RECONCILE_UNKNOWN" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("clears RESULT_UNKNOWN only through the authoritative-empty transition", async () => {
    const directory = await mkdtemp(join(tmpdir(), "authoritative-empty-"));
    const store = new AppointmentStatusStore(directory);
    const initial = withAppointmentResultUnknown(createAppointmentStatusRecord({
      applicantId: "applicant-a",
      fingerprint,
      updatedAt: "2026-08-27T12:00:00.000Z",
    }), "2026-08-27T12:01:00.000Z");
    await store.save(initial);
    const state: DurableConfirmationRuntimeState = {
      appointmentStatus: await store.load("applicant-a", fingerprint),
      persistenceFailed: false,
    };
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: "applicant-a",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state,
        statusStore: store,
        clock: () => new Date("2026-08-27T12:02:00.000Z"),
      });

      await handlers.onAuthoritativeEmpty();

      await expect(store.load("applicant-a", fingerprint)).resolves.toMatchObject({
        appointment: { state: "NONE", confirmation: null },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("clears only the current unknown latch while preserving appointment history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "authoritative-empty-history-"));
    const store = new AppointmentStatusStore(directory);
    const applicant = localApplicant("history", "X1111111A", true);
    const base = withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId: applicant.id,
        fingerprint: applicantFingerprint(applicant),
        updatedAt: "2026-08-27T12:00:00.000Z",
      }),
      storedConfirmation("LOC-HISTORY", "X1111111A"),
    );
    const initial = withAppointmentResultUnknown(base, "2026-08-27T12:01:00.000Z");
    await store.save(initial);
    const state: DurableConfirmationRuntimeState = {
      appointmentStatus: await store.load(applicant.id, applicantFingerprint(applicant)),
      persistenceFailed: false,
    };
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: applicant.id,
        applicantFingerprint: applicantFingerprint(applicant),
        province: "MADRID",
        state,
        statusStore: store,
        clock: () => new Date("2026-08-27T12:02:00.000Z"),
      });

      await handlers.onAuthoritativeEmpty();

      await expect(store.load(applicant.id, applicantFingerprint(applicant))).resolves.toMatchObject({
        appointment: { state: "CONFIRMED" },
        appointments: [{ confirmation: { locator: "LOC-HISTORY" } }],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prioritizes pending PDF recovery over a continuous create-new restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "restart-pdf-priority-"));
    const store = new AppointmentStatusStore(directory);
    const applicant = {
      ...localApplicant("pending", "X1111111A", true),
      condition_continuos: true,
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-03",
        dailyTimeRanges: [],
      },
    };
    const fingerprintForApplicant = applicantFingerprint(applicant);
    const pending = withAppointmentResultUnknown(withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId: applicant.id,
        fingerprint: fingerprintForApplicant,
        updatedAt: "2026-08-27T12:00:00.000Z",
      }),
      storedConfirmation("LOC-PENDING", "X1111111A"),
    ), "2026-08-27T12:01:00.000Z");
    await store.save(pending);
    try {
      const work = await buildRestartSafeBatchWork([applicant], store);
      expect(work).toHaveLength(1);
      expect(work[0]).toMatchObject({
        routing: { mode: "RECOVER_EXISTING", locator: "LOC-PENDING" },
        confirmationPending: false,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("creates new work after a completed non-ideal continuous confirmation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "restart-non-ideal-"));
    const store = new AppointmentStatusStore(directory);
    const applicant = {
      ...localApplicant("non-ideal", "X1111111A", true),
      condition_continuos: true,
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-03",
        dailyTimeRanges: [],
      },
    };
    const fingerprintForApplicant = applicantFingerprint(applicant);
    const completed = withPdfStatus(withAppointmentConfirmation(
      createAppointmentStatusRecord({
        applicantId: applicant.id,
        fingerprint: fingerprintForApplicant,
        updatedAt: "2026-08-27T12:00:00.000Z",
      }),
      storedConfirmation("LOC-NON-IDEAL", "X1111111A"),
    ), {
      status: "SAVED",
      evidence: {
        uri: "file:///C:/receipts/non-ideal.pdf",
        sha256: `sha256:${"a".repeat(64)}`,
        byteLength: 123,
      },
      failureReason: null,
      updatedAt: "2026-08-27T12:05:00.000Z",
    });
    await store.save(completed);
    try {
      const work = await buildRestartSafeBatchWork([applicant], store);
      expect(work).toHaveLength(1);
      expect(work[0]).toMatchObject({
        routing: { mode: "CREATE_NEW" },
        confirmationPending: false,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a rotated-document crash fail-closed when the original document looks empty", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rotated-submit-latch-"));
    const store = new AppointmentStatusStore(directory);
    const state = runtimeState();
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: "applicant-a",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        route: "DIRECT",
        authoritativeEmptyMayCreate: false,
        state,
        statusStore: store,
        clock: () => new Date("2026-08-27T12:01:00.000Z"),
      });

      await handlers.onBeforeFinalSubmit();
      await expect(handlers.onAuthoritativeEmpty()).rejects.toThrow(
        "ROTATED_DOCUMENT_RECONCILIATION_REQUIRED",
      );

      await expect(store.load("applicant-a", fingerprint)).resolves.toMatchObject({
        latestAttempt: { reason: "ROTATED_DOCUMENT_RECONCILIATION_REQUIRED" },
        appointment: { state: "RESULT_UNKNOWN" },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("stores the full confirmation and rotated document before Discord without sending the document", async () => {
    const order: string[] = [];
    const saved: unknown[] = [];
    const save = vi.fn(async (record: unknown) => {
      order.push("save");
      saved.push(structuredClone(record));
    });
    const markConfirmed = vi.fn(async (_applicantId: string, message: string) => {
      order.push(`discord:${message}`);
    });
    const state = runtimeState();
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save },
      discord: { markConfirmed } as never,
      clock: () => new Date("2026-08-27T12:01:00.000Z"),
    });

    await handlers.onWebsiteConfirmed(confirmation, "Y1234567X");

    expect(order[0]).toBe("save");
    expect(saved[0]).toMatchObject({
      appointment: {
        state: "CONFIRMED",
        confirmation: {
          locator: "LOC-ROTATED",
          province: "MADRID",
          documentNumber: "Y1234567X",
        },
      },
      pdf: { status: "PENDING" },
      discord: { status: "PENDING" },
    });
    expect(markConfirmed).toHaveBeenCalledOnce();
    expect(JSON.stringify(markConfirmed.mock.calls)).not.toContain("Y1234567X");
    expect(state.appointmentStatus).toMatchObject({ discord: { status: "SENT" } });
  });

  it("disables the applicant immediately after confirmation persistence even when PDF publication fails", async () => {
    const state = runtimeState();
    const disable = vi.fn(async () => {
      expect(state.appointmentStatus).toMatchObject({
        appointment: { state: "CONFIRMED" },
        pdf: { status: "PENDING" },
      });
    });
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save: vi.fn(async () => undefined) },
      disableApplicant: disable,
      clock: () => new Date("2026-08-27T12:01:00.000Z"),
    });
    await handlers.onWebsiteConfirmed(confirmation, "Y1234567X");
    expect(disable).toHaveBeenCalledOnce();

    await handlers.onPostConfirmationFailure("PDF_EXPORT_FAILED");

    expect(state.appointmentStatus).toMatchObject({ pdf: { status: "FAILED" } });
    expect(handlers.canDisableApplicant()).toBe(true);
    const reDisable = vi.fn(async () => undefined);
    await expect(disableApplicantAfterDurableConfirmation({
      id: "applicant-a",
      applicantFingerprint: fingerprint,
      durableConfirmation: state,
    }, { disable: reDisable })).resolves.toBeUndefined();
    expect(reDisable).toHaveBeenCalledOnce();
  });

  it("keeps the applicant disabled when PDF succeeds but Discord attachment fails", async () => {
    const state = runtimeState();
    const disable = vi.fn(async () => undefined);
    const majorEvent = vi.fn(async () => undefined);
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save: vi.fn(async () => undefined) },
      discord: {
        markConfirmed: vi.fn(async () => undefined),
        attachApplicantPdf: vi.fn(async () => { throw new Error("discord down"); }),
        majorEvent,
      } as never,
      clock: () => new Date("2026-08-27T12:01:00.000Z"),
      disableApplicant: disable,
    });
    await handlers.onWebsiteConfirmed(confirmation, "Y1234567X");
    expect(disable).toHaveBeenCalledOnce();

    await expect(handlers.onPdfPublished({
      uri: "file:///C:/output/pdf/receipt.pdf",
      sha256: `sha256:${"b".repeat(64)}`,
      byteLength: 123,
    })).rejects.toThrow("discord down");
    await handlers.onPostConfirmationFailure("BOOKED_DISCORD_FAILED");

    expect(state.appointmentStatus).toMatchObject({
      pdf: { status: "SAVED" },
      discord: { status: "FAILED" },
    });
    expect(handlers.canDisableApplicant()).toBe(true);
    expect(disable).toHaveBeenCalledOnce();
    expect(majorEvent).toHaveBeenCalledWith(
      "applicant-a",
      "BOOKED_DISCORD_FAILED",
      expect.any(String),
      expect.objectContaining({ dedupeKey: "BOOKED_DISCORD_FAILED:applicant-a:LOC-ROTATED" }),
    );
  });

  it("blocks continuation until the current locator's PDF is durably saved", async () => {
    const state = runtimeState();
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      condition_continuos: true,
      appointmentWindow: {
        dateFrom: "2026-09-01",
        dateTo: "2026-09-03",
        dailyTimeRanges: [],
      },
      state,
      statusStore: { save: vi.fn(async () => undefined) },
      clock: () => new Date("2026-08-27T12:01:00.000Z"),
    } as never);

    await handlers.onWebsiteConfirmed({
      ...confirmation,
      locator: "LOC-CURRENT",
      date: "2026-09-08",
    }, "Y1234567X");
    expect(state.appointmentStatus?.appointments[0]?.pdf.status).toBe("PENDING");
    expect(handlers.canDisableApplicant()).toBe(false);

    await expect(handlers.onPostConfirmationFailure("PDF_EXPORT_FAILED"))
      .resolves.toBeUndefined();
    expect(state.appointmentStatus?.appointments[0]?.pdf.status).toBe("FAILED");
    expect(handlers.canDisableApplicant()).toBe(false);

    await handlers.onPdfPublished({
      uri: "file:///C:/output/pdf/current.pdf",
      sha256: `sha256:${"d".repeat(64)}`,
      byteLength: 123,
    });
    expect(state.appointmentStatus?.appointments[0]?.pdf.status).toBe("SAVED");
    expect(canContinueAfterConfirmedPdf(state, "LOC-CURRENT")).toBe(true);
    expect(canContinueAfterConfirmedPdf(state, "LOC-MISSING")).toBe(false);
  });

  it("flags durable persistence failure for action-required handling", async () => {
    const state = runtimeState();
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save: vi.fn(async () => { throw new Error("disk full"); }) },
    });

    await expect(
      handlers.onWebsiteConfirmed(confirmation, "Y1234567X"),
    ).rejects.toThrow("disk full");
    expect(state.persistenceFailed).toBe(true);
    expect(handlers.canDisableApplicant()).toBe(false);
  });

  it("marks a genuine atomic update failure as a persistence failure", async () => {
    const state = runtimeState();
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-update-failure",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: {
        save: vi.fn(async () => undefined),
        update: vi.fn(async () => { throw new Error("update disk full"); }),
      } as never,
    });

    await expect(handlers.onBeforeFinalSubmit()).rejects.toThrow("update disk full");
    expect(state.persistenceFailed).toBe(true);
  });
});

function localApplicant(
  id: string,
  documentNumber: string,
  enabled: boolean,
): LocalApplicant {
  return {
    id,
    enabled,
    fullName: `Applicant ${id}`,
    documentType: "NIE",
    documentNumber,
    email: `${id}@example.test`,
    phone: "+34123456789",
    nationality: "ESPAÑA",
    province: "MADRID",
    procedure: "toma_huellas",
  };
}

function applicantFingerprint(applicant: LocalApplicant): string {
  return applicantCaseFingerprint(applicant);
}

function storedConfirmation(
  locator: string,
  documentNumber: string,
  province = "MADRID",
) {
  return {
    locator,
    date: "2026-08-28",
    time: "10:30",
    office: "OFICINA A",
    procedure: "TOMA DE HUELLAS",
    province,
    confirmedAt: "2026-08-27T12:00:00.000Z",
    documentNumber,
  };
}
