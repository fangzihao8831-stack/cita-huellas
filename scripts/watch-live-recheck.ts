import { spawn } from "node:child_process";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  rm,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import { PUBLIC_ENTRY_URL } from "../src/browser/index.js";
import {
  createLiveNetworkRoutes,
  isLiveAppointmentEntryResponse,
  isLiveRouteRetryOutcome,
  isSmartLiveNetworkMode,
  liveNetworkModeIncludesDirect,
  liveNetworkModeUsesProxy,
  DEFAULT_LIVE_NETWORK_SETTINGS,
  parseLiveNetworkSettings,
  parseLiveNetworkMode,
  type LiveNetworkSettings,
  type LiveNetworkMode,
  type LiveNetworkRoute,
} from "../src/network/index.js";

const PROBE_BODY_LIMIT_BYTES = 1024 * 1024;
const RETRY_DELAY_MS = 60_000;
const AVAILABILITY_POLL_MS = 120_000;
const ROUTE_CHECK_TIMEOUT_MS = 20_000;
const ROUTE_CHECK_ATTEMPTS = 2;
const PREFLIGHT_TIMEOUT_MS = 12_000;
const PREFLIGHT_CONCURRENCY = 3;
const HTTP_STATUS_MARKER = "__CITA_HTTP_STATUS_9E36B7__=";

interface LiveSummary {
  readonly allExpected?: boolean;
  readonly entryOutcome?: string | null;
  readonly reportPath?: string;
  readonly skipped?: readonly { readonly outcome?: string }[];
  readonly availabilityFoundAt?: string | null;
  readonly results?: readonly {
    readonly province?: string;
    readonly outcome?: string;
    readonly deepestState?: string;
    readonly availabilityFoundAt?: string | null;
  }[];
}

interface WatchOptions {
  readonly provinces: string;
  readonly proxies: readonly string[];
  readonly networkMode: LiveNetworkMode;
  readonly monitorAvailability: boolean;
}

const workspace = process.cwd();
const outputDirectory = resolve(workspace, "reports", "live-recheck");
const statusPath = resolve(outputDirectory, "status.json");
const logPath = resolve(outputDirectory, "watch.log");
const lockPath = resolve(outputDirectory, "watch.lock");
const monitorHistoryPath = resolve(outputDirectory, "availability-monitor.jsonl");
const availabilityFoundPath = resolve(outputDirectory, "availability-found.json");
const rawArguments = process.argv.slice(2);
let options = await parseArguments(rawArguments);
let currentOptionsSignature = watchOptionsSignature(options);
const startedAt = new Date();
const attempted = new Set<string>();
const attemptedRouteIds: string[] = [];
let lock: FileHandle | null = null;
let stopping = false;
let runAttempts = 0;
let smartPoolSignature: string | null = null;
let smartEligibleFingerprints: ReadonlySet<string> | null = null;

await mkdir(outputDirectory, { recursive: true });
lock = await acquireLock();
if (lock === null) {
  console.log(JSON.stringify({ schemaVersion: 1, alreadyRunning: true, statusPath }));
  process.exit(0);
}

const stop = (): void => {
  stopping = true;
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  while (!stopping) {
    const refreshedOptions = await parseArguments(rawArguments);
    const refreshedSignature = watchOptionsSignature(refreshedOptions);
    if (refreshedSignature !== currentOptionsSignature) {
      options = refreshedOptions;
      currentOptionsSignature = refreshedSignature;
      attempted.clear();
      attemptedRouteIds.length = 0;
      smartPoolSignature = null;
      smartEligibleFingerprints = null;
    }
    const allRoutes = await loadRoutes();
    const smartMode = isSmartLiveNetworkMode(options.networkMode);
    let routes = allRoutes;
    if (smartMode) {
      const currentPoolSignature = routePoolSignature(allRoutes);
      if (
        smartEligibleFingerprints === null ||
        currentPoolSignature !== smartPoolSignature
      ) {
        attempted.clear();
        attemptedRouteIds.length = 0;
        smartPoolSignature = currentPoolSignature;
        smartEligibleFingerprints = await preflightRoutes(allRoutes);
      }
      routes = allRoutes.filter((route) =>
        smartEligibleFingerprints?.has(route.fingerprint()) === true
      );
      if (routes.length === 0) {
        await recordStatus("NO_WORKING_ROUTE", {
          checkedRouteCount: allRoutes.length,
          nextCheckAt: new Date(Date.now() + retryDelayMs()).toISOString(),
        });
        await delay(retryDelayMs());
        smartEligibleFingerprints = null;
        continue;
      }
    }

    const route = routes.find((candidate) => !attempted.has(candidate.fingerprint()));
    if (!route) {
      const directOnly = options.networkMode === "DIRECT_ONLY";
      await recordStatus(
        smartMode
          ? "WAITING_TO_RECHECK_ROUTES"
          : directOnly
            ? "WAITING_TO_RETRY_DIRECT"
            : "WAITING_FOR_NEW_ROUTE",
        {
          attemptedRoutes: attemptedRouteIds,
          nextCheckAt: new Date(Date.now() + retryDelayMs()).toISOString(),
        },
      );
      await delay(retryDelayMs());
      if (smartMode || directOnly) {
        attempted.clear();
        attemptedRouteIds.length = 0;
      }
      if (smartMode) smartEligibleFingerprints = null;
      continue;
    }

    const routeEnvironment = route.environment(process.env);
    let reachable = smartMode;
    if (!smartMode) {
      for (
        let probeAttempt = 1;
        probeAttempt <= ROUTE_CHECK_ATTEMPTS;
        probeAttempt += 1
      ) {
        await recordStatus("CHECKING_ROUTE", {
          currentRoute: route.id,
          probeAttempt,
          attemptedRoutes: attemptedRouteIds,
        });
        reachable = await probeEntry(
          route,
          routeEnvironment,
          ROUTE_CHECK_TIMEOUT_MS,
          "ENTRY_PROBE",
        );
        if (reachable) break;
        if (probeAttempt < ROUTE_CHECK_ATTEMPTS) {
          await recordStatus("WAITING_AFTER_ERROR", {
            currentRoute: route.id,
            nextCheckAt: new Date(Date.now() + retryDelayMs()).toISOString(),
          });
          await delay(retryDelayMs());
        }
      }
    }

    if (!reachable) {
      rememberAttempt(route);
      await recordStatus("ROUTE_UNAVAILABLE", {
        currentRoute: route.id,
        attemptedRoutes: attemptedRouteIds,
      });
      continue;
    }

    const attemptStartedAt = Date.now();
    runAttempts += 1;
    await recordStatus("RUNNING_RECHECK", {
      currentRoute: route.id,
      runAttempts,
      attemptedRoutes: attemptedRouteIds,
    });
    const result = await runLiveCheck(routeEnvironment);
    const summary = parseSummary(result.output);
    if (options.monitorAvailability) {
      const availabilityFound = await recordAvailabilityMonitorAttempt({
        attemptStartedAt,
        route,
        result,
        summary,
      });
      if (availabilityFound) {
        process.exitCode = 0;
        break;
      }
      const nextAttemptAt = Math.max(
        Date.now(),
        attemptStartedAt + AVAILABILITY_POLL_MS,
      );
      await recordStatus(monitorWaitingState(summary), {
        currentRoute: route.id,
        runAttempts,
        outcome: monitorOutcome(summary, result.exitCode),
        reportPath: summary?.reportPath ?? null,
        nextCheckAt: new Date(nextAttemptAt).toISOString(),
      });
      await delay(Math.max(0, nextAttemptAt - Date.now()));
      attempted.clear();
      attemptedRouteIds.length = 0;
      smartPoolSignature = null;
      smartEligibleFingerprints = null;
      continue;
    }
    if (result.exitCode === 0 && summary?.allExpected === true) {
      await recordStatus("COMPLETE", {
        currentRoute: route.id,
        runAttempts,
        reportPath: summary.reportPath ?? null,
        attemptedRoutes: attemptedRouteIds,
      });
      console.log(JSON.stringify({
        schemaVersion: 1,
        complete: true,
        route: route.id,
        reportPath: summary.reportPath ?? null,
        statusPath,
      }));
      process.exitCode = 0;
      break;
    }

    if (isTransientFailure(summary)) {
      rememberAttempt(route);
      await recordStatus("ROUTE_FAILED", {
        currentRoute: route.id,
        runAttempts,
        reportPath: summary?.reportPath ?? null,
        attemptedRoutes: attemptedRouteIds,
      });
      continue;
    }

    await recordStatus("NEEDS_AGENT", {
      currentRoute: route.id,
      runAttempts,
      reportPath: summary?.reportPath ?? null,
      exitCode: result.exitCode,
      attemptedRoutes: attemptedRouteIds,
    });
    process.exitCode = 1;
    break;
  }

  if (stopping) {
    await recordStatus("STOPPED", { runAttempts, attemptedRoutes: attemptedRouteIds });
  }
} finally {
  await lock.close().catch(() => undefined);
  await rm(lockPath, { force: true }).catch(() => undefined);
}

async function loadRoutes(): Promise<readonly LiveNetworkRoute[]> {
  const usesProxy = liveNetworkModeUsesProxy(options.networkMode);
  const entries = usesProxy ? options.proxies : [];
  const includeDirect = liveNetworkModeIncludesDirect(options.networkMode);
  if (!includeDirect && entries.length === 0) return [];
  return createLiveNetworkRoutes(entries, {
    includeDirect,
  });
}

async function loadProxyEntries(proxyFile: string): Promise<string[]> {
  const path = resolve(workspace, proxyFile);
  const pathFromWorkspace = relative(workspace, path);
  if (isAbsolute(pathFromWorkspace) || pathFromWorkspace.startsWith("..")) {
    throw new Error("PROXY_FILE_OUTSIDE_WORKSPACE");
  }
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return [];
    throw error;
  }
  return contents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

async function acquireLock(): Promise<FileHandle | null> {
  try {
    const handle = await open(lockPath, "wx", 0o600);
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: startedAt.toISOString() }));
    return handle;
  } catch (error) {
    if (!isNodeError(error) || error.code !== "EEXIST") throw error;
  }

  const existingPid = await readFile(lockPath, "utf8")
    .then((value) => (JSON.parse(value) as { pid?: unknown }).pid)
    .catch(() => null);
  if (typeof existingPid === "number" && processExists(existingPid)) return null;
  await rm(lockPath, { force: true });
  const handle = await open(lockPath, "wx", 0o600);
  await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: startedAt.toISOString() }));
  return handle;
}

async function probeEntry(
  route: LiveNetworkRoute,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
  event: "ENTRY_PROBE" | "ENTRY_PREFLIGHT",
): Promise<boolean> {
  const result = await runProcess(
    process.platform === "win32" ? "curl.exe" : "curl",
    [
      "-sS",
      "--location",
      "--max-redirs",
      "3",
      "--compressed",
      "--max-filesize",
      String(PROBE_BODY_LIMIT_BYTES),
      "--connect-timeout",
      String(Math.min(8, timeoutMs / 1_000)),
      "--max-time",
      String(timeoutMs / 1_000),
      "--noproxy",
      route.kind === "DIRECT" ? "*" : "",
      "--user-agent",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138 Safari/537.36",
      "--header",
      "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "--write-out",
      `\n${HTTP_STATUS_MARKER}%{http_code}\n`,
      PUBLIC_ENTRY_URL,
    ],
    environment,
    false,
    PROBE_BODY_LIMIT_BYTES * 2,
  );
  const parsed = parseProbeOutput(result.output);
  const appReady = result.exitCode === 0 &&
    isLiveAppointmentEntryResponse(parsed.body, parsed.httpStatus);
  const transportReady = result.exitCode === 0 &&
    parsed.httpStatus >= 200 && parsed.httpStatus < 400;
  const browserReady = appReady || (route.kind === "DIRECT" && transportReady);
  await appendEvent(event, {
    route: route.id,
    appReady,
    browserReady,
    status: parsed.status,
    exitCode: result.exitCode,
  });
  return browserReady;
}

async function preflightRoutes(
  routes: readonly LiveNetworkRoute[],
): Promise<ReadonlySet<string>> {
  await recordStatus("PREFLIGHTING_ROUTES", {
    routeCount: routes.length,
    routes: routes.map(({ id }) => id),
  });
  const results = await mapWithConcurrency(
    routes,
    PREFLIGHT_CONCURRENCY,
    async (route) => ({
      route,
      appReady: await probeEntry(
        route,
        route.environment(process.env),
        PREFLIGHT_TIMEOUT_MS,
        "ENTRY_PREFLIGHT",
      ),
    }),
  );
  const working = results.filter(({ appReady }) => appReady).map(({ route }) => route);
  await recordStatus("PREFLIGHT_COMPLETE", {
    checkedRouteCount: routes.length,
    workingRouteCount: working.length,
    workingRoutes: working.map(({ id }) => id),
  });
  return new Set(working.map((route) => route.fingerprint()));
}

function parseProbeOutput(output: string): {
  readonly body: string;
  readonly httpStatus: number;
  readonly status: string;
} {
  const pattern = new RegExp(`${HTTP_STATUS_MARKER}(\\d{3})`, "g");
  let match: RegExpExecArray | null;
  let lastMatch: RegExpExecArray | null = null;
  while ((match = pattern.exec(output)) !== null) lastMatch = match;
  if (lastMatch === null || lastMatch.index === undefined) {
    return { body: output, httpStatus: 0, status: "000" };
  }
  const status = lastMatch[1] ?? "000";
  return {
    body: output.slice(0, lastMatch.index),
    httpStatus: Number(status),
    status,
  };
}

function routePoolSignature(routes: readonly LiveNetworkRoute[]): string {
  return routes.map((route) => route.fingerprint()).join("\u0000");
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      results[index] = await mapper(values[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, worker),
  );
  return results;
}

async function runLiveCheck(
  environment: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; output: string }> {
  const liveEnvironment = {
    ...environment,
    CITA_RETRY_DELAY_MS: String(retryDelayMs()),
    ...(options.monitorAvailability
      ? {
          CITA_NAVIGATION_ATTEMPTS: "1",
          CITA_STOP_ON_AVAILABILITY: "1",
        }
      : {}),
  };
  return runProcess(
    process.execPath,
    [
      resolve(workspace, "node_modules", "tsx", "dist", "cli.mjs"),
      resolve(workspace, "scripts", "check-live-random-provinces.ts"),
      `--provinces=${options.provinces}`,
    ],
    liveEnvironment,
    true,
  );
}

async function runProcess(
  executable: string,
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv,
  persistOutput: boolean,
  outputLimitBytes = 256 * 1024,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(executable, [...arguments_], {
      cwd: workspace,
      env: environment,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let resolved = false;
    const finish = (exitCode: number): void => {
      if (resolved) return;
      resolved = true;
      resolvePromise({ exitCode, output });
    };
    const consume = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      output = `${output}${text}`.slice(-outputLimitBytes);
      if (persistOutput) void appendFile(logPath, text, "utf8");
    };
    child.stdout.on("data", consume);
    child.stderr.on("data", consume);
    child.once("error", (error) => {
      void appendEvent("PROCESS_ERROR", { category: error.name });
      finish(-1);
    });
    child.once("close", (code) => finish(code ?? -1));
  });
}

function parseSummary(output: string): LiveSummary | null {
  for (const line of output.split(/\r?\n/).reverse()) {
    try {
      const value = JSON.parse(line) as LiveSummary;
      if (typeof value === "object" && value !== null && "allExpected" in value) {
        return value;
      }
    } catch {
      // Keep looking for the final bounded JSON summary.
    }
  }
  return null;
}

function monitorOutcome(summary: LiveSummary | null, exitCode: number): string {
  const result = summary?.results?.[0];
  if (typeof result?.outcome === "string" && result.outcome.length > 0) {
    return result.outcome;
  }
  if (typeof summary?.entryOutcome === "string" && summary.entryOutcome.length > 0) {
    return summary.entryOutcome;
  }
  return exitCode === 0 ? "UNKNOWN_SUCCESS" : `PROCESS_EXIT_${exitCode}`;
}

function monitorWaitingState(summary: LiveSummary | null): string {
  const outcome = monitorOutcome(summary, 0);
  if (outcome === "NO_SLOTS") return "NO_SLOTS_WAITING";
  if (
    outcome === "CAPTCHA_OR_INTERACTION_REACHED" ||
    outcome === "INTERACTION_REQUIRED"
  ) return "INTERACTION_WAITING_RETRY";
  if (isTransientFailure(summary)) return "ROUTE_RETRY_PENDING";
  return "MONITOR_RETRY_PENDING";
}

async function recordAvailabilityMonitorAttempt(input: {
  readonly attemptStartedAt: number;
  readonly route: LiveNetworkRoute;
  readonly result: { readonly exitCode: number; readonly output: string };
  readonly summary: LiveSummary | null;
}): Promise<boolean> {
  const provinceResult = input.summary?.results?.[0];
  const rawFoundAt = input.summary?.availabilityFoundAt ??
    provinceResult?.availabilityFoundAt ?? null;
  const availabilityFoundAt = typeof rawFoundAt === "string" &&
      Number.isFinite(Date.parse(rawFoundAt))
    ? new Date(rawFoundAt).toISOString()
    : null;
  const record = {
    schemaVersion: 1,
    attempt: runAttempts,
    attemptedAt: new Date(input.attemptStartedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    province: provinceResult?.province ?? options.provinces,
    route: input.route.id,
    exitCode: input.result.exitCode,
    outcome: monitorOutcome(input.summary, input.result.exitCode),
    deepestState: provinceResult?.deepestState ?? null,
    availabilityFoundAt,
    reportPath: input.summary?.reportPath ?? null,
    submitted: false,
  };
  await appendFile(monitorHistoryPath, `${JSON.stringify(record)}\n`, "utf8");
  if (availabilityFoundAt === null) return false;

  const found = {
    schemaVersion: 1,
    province: record.province,
    foundAt: availabilityFoundAt,
    detectedByAttempt: runAttempts,
    route: input.route.id,
    reportPath: record.reportPath,
    submitted: false,
    finalSubmitAllowed: false,
  };
  await writeFile(availabilityFoundPath, JSON.stringify(found, null, 2), "utf8");
  await recordStatus("AVAILABILITY_FOUND", found);
  console.log(JSON.stringify({
    availabilityFound: true,
    ...found,
    statusPath,
    availabilityFoundPath,
  }));
  return true;
}

function isTransientFailure(summary: LiveSummary | null): boolean {
  if (summary?.entryOutcome === "ENTRY_UNREACHABLE_OR_CHANGED") return true;
  const skipped = summary?.skipped ?? [];
  return skipped.length > 0 && skipped.every(({ outcome }) =>
    typeof outcome === "string" && isLiveRouteRetryOutcome(outcome)
  );
}

function rememberAttempt(route: LiveNetworkRoute): void {
  attempted.add(route.fingerprint());
  if (!attemptedRouteIds.includes(route.id)) attemptedRouteIds.push(route.id);
}

async function recordStatus(
  state: string,
  details: Readonly<Record<string, unknown>>,
): Promise<void> {
  await writeFile(statusPath, JSON.stringify({
    schemaVersion: 1,
    state,
    pid: process.pid,
    startedAt: startedAt.toISOString(),
    updatedAt: new Date().toISOString(),
    provinces: options.provinces.split(","),
    finalSubmitAllowed: false,
    networkMode: options.networkMode,
    ...details,
  }, null, 2), "utf8");
  await appendEvent("STATUS", { state, ...details });
}

async function appendEvent(event: string, details: Readonly<Record<string, unknown>>): Promise<void> {
  await appendFile(logPath, `${JSON.stringify({
    at: new Date().toISOString(),
    event,
    ...details,
  })}\n`, "utf8");
}

async function parseArguments(arguments_: readonly string[]): Promise<WatchOptions> {
  let provincesOverride: string | null = null;
  let proxyFileOverride: string | null = null;
  let networkModeOverride: LiveNetworkMode | null = null;
  let monitorAvailability = false;
  let configFile = "network.local.json";
  for (const argument of arguments_) {
    if (argument.startsWith("--provinces=")) {
      provincesOverride = validateProvinces(argument.slice("--provinces=".length));
    } else if (argument.startsWith("--proxy-file=")) {
      const value = argument.slice("--proxy-file=".length).trim();
      if (!value) throw new Error("INVALID_PROXY_FILE");
      proxyFileOverride = value;
    } else if (argument.startsWith("--config=")) {
      const value = argument.slice("--config=".length).trim();
      if (!value) throw new Error("INVALID_NETWORK_CONFIG_FILE");
      configFile = value;
    } else if (argument.startsWith("--network-mode=")) {
      if (networkModeOverride !== null) throw new Error("DUPLICATE_NETWORK_MODE");
      networkModeOverride = parseLiveNetworkMode(argument.slice("--network-mode=".length));
    } else if (argument === "--proxy-only") {
      if (networkModeOverride !== null) throw new Error("DUPLICATE_NETWORK_MODE");
      networkModeOverride = "PROXY_ONLY";
    } else if (argument === "--direct-first") {
      if (networkModeOverride !== null) throw new Error("DUPLICATE_NETWORK_MODE");
      networkModeOverride = "DIRECT_THEN_PROXY";
    } else if (argument === "--monitor-availability") {
      if (monitorAvailability) throw new Error("DUPLICATE_MONITOR_AVAILABILITY");
      monitorAvailability = true;
    } else {
      throw new Error("UNKNOWN_ARGUMENT");
    }
  }
  const local = await loadLocalNetworkConfiguration(configFile);
  const proxyFile = proxyFileOverride ?? local.proxyFile;
  const proxies = proxyFile === null ? [] : await loadProxyEntries(proxyFile);
  const provinces = provincesOverride ?? await loadEnabledApplicantProvinces();
  if (monitorAvailability && provinces.split(",").length !== 1) {
    throw new Error("MONITOR_REQUIRES_ONE_PROVINCE");
  }
  return {
    provinces,
    proxies,
    networkMode: networkModeOverride ?? local.networkMode,
    monitorAvailability,
  };
}

async function loadLocalNetworkConfiguration(
  configFile: string,
): Promise<LiveNetworkSettings> {
  const path = resolve(workspace, configFile);
  const pathFromWorkspace = relative(workspace, path);
  if (isAbsolute(pathFromWorkspace) || pathFromWorkspace.startsWith("..")) {
    throw new Error("NETWORK_CONFIG_OUTSIDE_WORKSPACE");
  }
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT" && configFile === "network.local.json") {
      return DEFAULT_LIVE_NETWORK_SETTINGS;
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("INVALID_NETWORK_CONFIG");
  }
  return parseLiveNetworkSettings(value);
}

function watchOptionsSignature(value: WatchOptions): string {
  return JSON.stringify(value);
}

async function loadEnabledApplicantProvinces(): Promise<string> {
  let value: unknown;
  try {
    value = JSON.parse(
      await readFile(resolve(workspace, "applicant.local.json"), "utf8"),
    );
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new Error("APPLICANT_FILE_REQUIRED");
    }
    throw error;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("INVALID_APPLICANT_CONFIG");
  }
  const applicants = (value as Record<string, unknown>).applicants;
  if (!Array.isArray(applicants)) throw new Error("INVALID_APPLICANT_CONFIG");
  const provinces: string[] = [];
  for (const applicant of applicants) {
    if (typeof applicant !== "object" || applicant === null || Array.isArray(applicant)) {
      throw new Error("INVALID_APPLICANT_CONFIG");
    }
    const record = applicant as Record<string, unknown>;
    if (typeof record.enabled !== "boolean") throw new Error("INVALID_APPLICANT_CONFIG");
    if (!record.enabled) continue;
    if (typeof record.province !== "string" || !record.province.trim()) {
      throw new Error("INVALID_APPLICANT_CONFIG");
    }
    const province = record.province.trim();
    if (!provinces.some((item) =>
      item.toLocaleLowerCase("es") === province.toLocaleLowerCase("es")
    )) provinces.push(province);
  }
  if (provinces.length === 0) throw new Error("ENABLED_APPLICANT_REQUIRED");
  return validateProvinces(provinces.join(","));
}

function validateProvinces(value: string): string {
  const provinces = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (
    provinces.length < 1 ||
    provinces.length > 5 ||
    provinces.some((item) => !/^[\p{L} -]+$/u.test(item))
  ) throw new Error("INVALID_PROVINCES_ARGUMENT");
  return provinces.join(",");
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === "EPERM";
  }
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function retryDelayMs(): number {
  return options.monitorAvailability ? AVAILABILITY_POLL_MS : RETRY_DELAY_MS;
}
