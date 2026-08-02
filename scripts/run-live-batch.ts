import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import { parseRunUntilCheckpoint, type RunUntilCheckpoint } from "../src/adapters/run-until-policy.js";
import { runApplicantAttempt } from "../src/app/applicant-attempt.js";
import { createLiveBatchReporter } from "../src/app/live-batch-reporter.js";
import { createRunUntilBatchPolicy } from "../src/app/run-until-batch-policy.js";
import { limitStartCases, parseStartCaseLimit } from "../src/app/start-case-limit.js";
import { advanceLiveTarget } from "../src/app/live-target-cycle.js";
import {
  BatchAlreadyRunningError,
  acquireBatchRunLock,
} from "../src/batch/batch-run-lock.js";
import {
  FatalBatchAttemptError,
  LiveBatchCoordinator,
  type BatchAttemptResult,
} from "../src/batch/live-batch-coordinator.js";
import {
  createLiveNetworkRoutes,
  liveNetworkModeIncludesDirect,
  liveNetworkModeUsesProxy,
} from "../src/network/live-network-route.js";
import { LiveNetworkRoutePool } from "../src/network/live-network-route-pool.js";
import { parseLiveNetworkSettings } from "../src/network/live-network-settings.js";
import type { LiveNetworkRouteLease } from "../src/network/live-network-route-pool.js";
import { ApplicantStatusStore } from "../src/security/applicant-status-store.js";
import { applicantCaseFingerprint } from "../src/security/applicant-case-fingerprint.js";
import {
  applicantTargets,
  readLocalApplicants,
  type ApplicantTarget,
  type LocalApplicant,
} from "../src/security/local-applicant-source.js";

interface BatchApplicantRecord {
  readonly id: string;
  readonly applicant: LocalApplicant;
  readonly applicantFingerprint: string;
  readonly targets: readonly ApplicantTarget[];
  targetIndex: number;
  readonly targetCount: number;
  readonly targetEligibleAt: number[];
}

const workspace = process.cwd();
const sourcePath = resolve(workspace, "applicant.local.json");
const reporterOutput = {
  isTTY: process.stdout.isTTY === true,
  writeOutput: (line: string) => console.log(line),
  writeError: (line: string) => console.error(line),
};
let reporter = createLiveBatchReporter({
  environment: {},
  ...reporterOutput,
});

let batchLock: Awaited<ReturnType<typeof acquireBatchRunLock>> | null = null;
try {
  loadWorkspaceEnvironment(join(workspace, ".env"));
  reporter = createLiveBatchReporter({
    environment: process.env,
    ...reporterOutput,
  });
  const localAppData = requireEnvironment("LOCALAPPDATA");
  const runUntil = parseRunUntilCheckpoint(process.env.CITA_RUN_UNTIL);
  const statusStore = new ApplicantStatusStore(sourcePath);
  batchLock = await acquireBatchRunLock(join(
    localAppData,
    "cita-huellas-assistant",
    "live",
    "batch-run.lock",
  ));
  await runBatch(statusStore, runUntil);
} catch (error) {
  reporter.failed(batchFailureReason(error));
  process.exitCode = 1;
} finally {
  await batchLock?.release();
}

async function runBatch(
  statusStore: ApplicantStatusStore,
  runUntil: RunUntilCheckpoint | null,
): Promise<void> {
  const caseLimit = parseStartCaseLimit(process.env.CITA_CASE_LIMIT);
  const source = await readLocalApplicants(sourcePath);
  const enabled = limitStartCases(
    source.applicants.filter(({ enabled: isEnabled }) => isEnabled),
    caseLimit,
  );
  if (enabled.length === 0) {
    writeBatchComplete({
      stopped: false,
      confirmedCount: 0,
      remainingCount: 0,
      routesExhausted: false,
      routes: [],
    });
    return;
  }

  const settings = parseLiveNetworkSettings(JSON.parse(
    await readFile(resolve(workspace, "network.local.json"), "utf8"),
  ));
  const proxies = liveNetworkModeUsesProxy(settings.networkMode)
    ? await readProxyEntries(settings.proxyFile)
    : [];
  const routes = createLiveNetworkRoutes(proxies, {
    includeDirect: liveNetworkModeIncludesDirect(settings.networkMode),
    proxyType: settings.proxyType,
  });
  const routePool = new LiveNetworkRoutePool(routes, {
    cooldownMs: settings.routeCooldownSeconds * 1_000,
  });
  const runPolicy = createRunUntilBatchPolicy(runUntil, settings.threads);
  const applicants: BatchApplicantRecord[] = enabled.map((applicant) => {
    const targets = applicantTargets(applicant);
    return {
      id: applicant.id,
      applicant,
      applicantFingerprint: applicantCaseFingerprint(applicant),
      targets,
      targetIndex: 0,
      targetCount: targets.length,
      targetEligibleAt: targets.map(() => 0),
    };
  });

  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const coordinator = new LiveBatchCoordinator<BatchApplicantRecord>({
      threads: runPolicy.threads,
      cycleDelayMs: settings.cycleDelaySeconds * 1_000,
      routePool,
      runAttempt: async (applicant, routeLease, signal) => {
        const attempt = await runOne(applicant, routeLease, signal, runUntil);
        if (attempt.outcome === "STOPPED_AT_CHECKPOINT") {
          abort.abort("run-until stop completed");
        }
        const now = Date.now();
        return advanceLiveTarget(
          applicant,
          attempt,
          now,
          now + settings.cycleDelaySeconds * 1_000,
        );
      },
      disableApplicant: runPolicy.disableConfirmedApplicant
        ? ({ id, applicantFingerprint }) =>
          statusStore.disable(id, applicantFingerprint)
        : async () => undefined,
      event: (event) => reporter.batchEvent(event),
    });
    const result = await coordinator.run(applicants, abort.signal);
    writeBatchComplete({
      stopped: result.stopped,
      confirmedCount: result.confirmedApplicantIds.length,
      remainingCount: result.remainingApplicantIds.length,
      routesExhausted: result.routesExhausted,
      routes: routePool.snapshot(),
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function runOne(
  applicant: BatchApplicantRecord,
  routeLease: LiveNetworkRouteLease,
  signal: AbortSignal,
  runUntil: RunUntilCheckpoint | null,
): Promise<BatchAttemptResult> {
  const target = applicant.targets[applicant.targetIndex];
  if (target === undefined) throw new FatalBatchAttemptError("INVALID_TARGET_INDEX");
  try {
    return await runApplicantAttempt(
      applicant.applicant,
      target,
      routeLease.route,
      {
        signal,
        workspaceRoot: workspace,
        environment: process.env,
        ...(process.env.CAPTCHA_MODEL_EVAL_DIR === undefined
          ? {}
          : { verificationModelEvalDir: process.env.CAPTCHA_MODEL_EVAL_DIR }),
        verificationLog: (line) => reporter.structuredLine(line),
        ...(runUntil === null ? {} : { runUntil }),
      },
    );
  } catch (error) {
    if (error instanceof FatalBatchAttemptError) throw error;
    return { outcome: "OTHER_FAILURE" };
  }
}

async function readProxyEntries(file: string | null): Promise<string[]> {
  if (file === null) return [];
  const path = resolve(workspace, file);
  const fromWorkspace = relative(workspace, path);
  if (isAbsolute(fromWorkspace) || fromWorkspace.startsWith("..")) {
    throw new Error("PROXY_FILE_OUTSIDE_WORKSPACE");
  }
  const contents = await readFile(path, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    },
  );
  return contents.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function writeBatchComplete(value: {
  readonly stopped: boolean;
  readonly confirmedCount: number;
  readonly remainingCount: number;
  readonly routesExhausted: boolean;
  readonly routes: readonly unknown[];
}): void {
  reporter.complete(value);
}

function batchFailureReason(error: unknown): string {
  if (error instanceof BatchAlreadyRunningError) return error.message;
  if (error instanceof FatalBatchAttemptError) return error.message;
  if (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)) {
    return error.message;
  }
  return "BATCH_INTERNAL_ERROR";
}

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name}_REQUIRED`);
  return value;
}

function loadWorkspaceEnvironment(path: string): void {
  try {
    process.loadEnvFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
