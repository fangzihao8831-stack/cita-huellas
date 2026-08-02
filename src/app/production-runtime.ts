import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import type { Browser, BrowserContextOptions, LaunchOptions } from "playwright";

import type {
  AdapterDurabilityRuntime,
  AdapterRunLimits,
} from "../adapters/index.js";
import { parseRunUntilCheckpoint } from "../adapters/index.js";
import {
  createStableLiveBrowserContextOptions,
  createStableLiveBrowserLaunchOptions,
  PUBLIC_ENTRY_URL,
} from "../browser/index.js";
import { BaselineGuard } from "../booking/index.js";
import {
  ErrorKind,
  PageState,
  RunOutcome,
  type BookingCase,
} from "../domain/index.js";
import {
  ErrorClassifier,
  type ErrorEvidence,
} from "../errors/index.js";
import {
  FileInteractionEventSource,
  HmacSha256InteractionEventVerifier,
  ProductionInteractionProvider,
  SqliteInteractionCheckpointStore,
  SqliteInteractionEventStore,
  type InteractionEventSource,
} from "../interaction/index.js";
import { SqliteLeaseRepository } from "../lease/index.js";
import type { PageChangeObserver } from "../observability/index.js";
import { SubmitCoordinator } from "../orchestration/index.js";
import { proxyResponds } from "../network/index.js";
import { SqliteReceiptTaskStore } from "../receipt/index.js";
import {
  RunBoundBrowserContext,
  createFingerprintedRunContext,
  type BrowserActionSleep,
  LIVE_BROWSER_CLOSE_DELAY_MS,
  waitBeforeLiveBrowserClose,
} from "../runtime/index.js";
import { SqliteScheduleStore } from "../scheduler/index.js";
import { KeyReferenceResolver } from "../security/encrypted-json-store.js";
import type { LiveEnvironment, LivePreparation } from "../security/live-input-gate.js";
import {
  PersistentBookingCaseContractMismatchError,
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../storage/index.js";
import { SqliteCheckpointStore } from "../workflow/index.js";
import { createProductionAdapterDurability } from "./adapter-durability-runtime.js";
import {
  createDefaultLiveSiteDependencies,
  resolveDefaultReceiptDirectory,
} from "./default-live-site.js";
import {
  ProductionNoSlotsError,
  ProductionRunCoordinator,
  ProductionSiteActionRequiredError,
  type ProductionRunCoordinatorDependencies,
  type ProductionRunResult,
} from "./production-runner.js";
import {
  launchInteractiveChrome,
  type InteractiveChromeOptions,
} from "./interactive-chrome.js";
import {
  deriveProductionSubkeys,
  type ProductionSubkeys,
} from "./production-subkeys.js";

export {
  deriveProductionSubkeys,
  type ProductionSubkeys,
} from "./production-subkeys.js";

export const PRODUCTION_DEPENDENCY_CATEGORIES = [
  "ADAPTER_FACTORY",
  "INTERACTION_EVENT_SOURCE",
  "RECEIPT_INPUT",
  "RECEIPT_RECOVERY",
  "SITE_NAVIGATOR",
] as const;

export type ProductionDependencyCategory =
  (typeof PRODUCTION_DEPENDENCY_CATEGORIES)[number];

export type ProductionRuntimeExecution =
  | { readonly kind: "RUN_RESULT"; readonly result: ProductionRunResult }
  | {
      readonly kind: "DEPENDENCY_MISSING";
      readonly missingDependencies: readonly ProductionDependencyCategory[];
    }
  | {
      readonly kind: "GATE_OUTCOME";
      readonly outcome:
        | RunOutcome.LIVE_INPUT_INVALID
        | RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING;
    };

export interface ProductionRuntime {
  run(
    preparation: Extract<LivePreparation, { readonly outcome: null }>,
    environment: NodeJS.ProcessEnv,
  ): Promise<ProductionRuntimeExecution>;
  waitUntilOperatorStops?(): Promise<void>;
  close(): Promise<void>;
}

type CoordinatorAdapterInput = Parameters<
  ProductionRunCoordinatorDependencies["createAdapter"]
>[0];

export type ProductionRuntimeAdapterFactoryInput = Omit<
  CoordinatorAdapterInput,
  "session"
> & {
  readonly session: RunBoundBrowserContext;
  readonly durability: AdapterDurabilityRuntime;
};

export interface ProductionRuntimeSiteDependencies {
  readonly navigate: (input: {
    readonly bookingCase: BookingCase;
    readonly session: RunBoundBrowserContext;
  }) => Promise<void>;
  readonly authoritativeLookup: ProductionRunCoordinatorDependencies["authoritativeLookup"];
  readonly adapterFactory: (
    input: ProductionRuntimeAdapterFactoryInput,
  ) => ReturnType<ProductionRunCoordinatorDependencies["createAdapter"]>;
  readonly receiptInputFor: ProductionRunCoordinatorDependencies["receiptInputFor"];
  readonly receiptRecoveryTask: ProductionRunCoordinatorDependencies["receiptRecoveryTask"];
  readonly captureErrorEvidence?: (input: {
    readonly bookingCase: BookingCase;
    readonly session: RunBoundBrowserContext;
  }) => Promise<ErrorEvidence | null>;
}

export interface DefaultProductionRuntimeOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly workspaceRoot?: string;
  readonly dataPath?: string;
  /** Override only for an explicitly controlled fixture or test deployment. */
  readonly publicEntryUrl?: string;
  /** Encrypted receipt artifacts remain outside the workspace by default. */
  readonly receiptDirectory?: string;
  readonly site?: Partial<ProductionRuntimeSiteDependencies>;
  readonly interactionEventSource?: InteractionEventSource;
  readonly launchBrowser?: () => Promise<Browser>;
  readonly clock?: () => Date;
  readonly runIdFactory?: () => string;
  readonly workerIdFactory?: () => string;
  readonly attemptIdFactory?: () => string;
  readonly leaseTtlMs?: number;
  readonly adapterLimits?: AdapterRunLimits;
  readonly browserActionDelayMs?: number;
  readonly browserActionSleep?: BrowserActionSleep;
  /** Keep the visible browser open before cleanup; fixtures may explicitly disable it. */
  readonly browserCloseDelayMs?: number;
  readonly pageChangeObserver?: PageChangeObserver;
}

export interface ResolveProductionDataPathOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
}

const DEFAULT_LEASE_TTL_MS = 5 * 60_000;
const DEFAULT_ADAPTER_LIMITS: AdapterRunLimits = Object.freeze({
  maxTransitions: 40,
  deadlineMs: 120_000,
  maxStateDwellMs: 30_000,
  maxNoProgress: 3,
});

export const DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS = Object.freeze(
  createStableLiveBrowserLaunchOptions(),
);

export const DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS: BrowserContextOptions =
  Object.freeze(createStableLiveBrowserContextOptions());

/** Builds a fail-closed proxy configuration without retaining credentials in the server URL. */
export function resolveLiveBrowserLaunchOptions(
  environment: NodeJS.ProcessEnv = process.env,
): LaunchOptions {
  const rawProxy = environment.CITA_PROXY_URL?.trim();
  if (environment.CITA_FORCE_DIRECT === "1") {
    if (rawProxy || environment.CITA_REQUIRE_PROXY === "1") {
      throw new Error("LIVE_NETWORK_ROUTE_CONFLICT");
    }
    return {
      ...DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS,
      args: [
        ...(DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS.args ?? []),
        "--no-proxy-server",
      ],
    };
  }
  if (!rawProxy) {
    if (environment.CITA_REQUIRE_PROXY === "1") {
      throw new Error("LIVE_PROXY_REQUIRED");
    }
    return { ...DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS };
  }

  try {
    const proxy = new URL(rawProxy);
    if (
      !["http:", "https:"].includes(proxy.protocol) ||
      !proxy.hostname ||
      (proxy.pathname !== "" && proxy.pathname !== "/") ||
      proxy.search ||
      proxy.hash
    ) throw new Error("invalid proxy URL");
    return {
      ...DEFAULT_LIVE_BROWSER_LAUNCH_OPTIONS,
      proxy: {
        server: `${proxy.protocol}//${proxy.host}`,
        username: decodeURIComponent(proxy.username),
        password: decodeURIComponent(proxy.password),
      },
    };
  } catch {
    throw new Error("LIVE_PROXY_CONFIGURATION_INVALID");
  }
}

export function resolveDefaultProductionDataPath(
  options: ResolveProductionDataPathOptions,
): string {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = resolve(options.homeDirectory ?? homedir());
  const workspace = resolve(options.workspaceRoot);
  const candidates: string[] = [];
  if (platform === "win32") {
    if (environment.LOCALAPPDATA) candidates.push(environment.LOCALAPPDATA);
    if (environment.APPDATA) candidates.push(environment.APPDATA);
    candidates.push(join(home, "AppData", "Local"));
  } else if (platform === "darwin") {
    candidates.push(join(home, "Library", "Application Support"));
  } else {
    if (environment.XDG_DATA_HOME) candidates.push(environment.XDG_DATA_HOME);
    candidates.push(join(home, ".local", "share"));
  }
  const base = candidates
    .map((candidate) => resolve(candidate))
    .find((candidate) => !isWithin(workspace, candidate));
  if (!base) throw new Error("external app-data directory is unavailable");
  return join(base, "cita-huellas-assistant", "state.sqlite");
}

class StaticProductionRuntime implements ProductionRuntime {
  public constructor(private readonly execution: ProductionRuntimeExecution) {}
  public async run(): Promise<ProductionRuntimeExecution> {
    return this.execution;
  }
  public async close(): Promise<void> {}
}

class ComposedProductionRuntime implements ProductionRuntime {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private readonly retainedSessions = new Set<RunBoundBrowserContext>();
  private closed = false;

  public constructor(
    private readonly site: ProductionRuntimeSiteDependencies,
    private readonly source: InteractionEventSource,
    private readonly resolver: KeyReferenceResolver,
    private readonly stateKey: Buffer,
    private readonly receiptKey: Buffer,
    private readonly leases: SqliteLeaseRepository,
    private readonly cases: SqliteBookingCaseRepository,
    private readonly runs: SqliteBookingRunRepository,
    private readonly checkpoints: SqliteCheckpointStore,
    private readonly interactionCheckpoints: SqliteInteractionCheckpointStore,
    private readonly interactionEvents: SqliteInteractionEventStore,
    private readonly scheduler: SqliteScheduleStore,
    private readonly receipts: SqliteReceiptTaskStore,
    private readonly launchBrowser: () => Promise<Browser>,
    private readonly clock: () => Date,
    private readonly runIdFactory: () => string,
    private readonly workerIdFactory: () => string,
    private readonly attemptIdFactory: () => string,
    private readonly leaseTtlMs: number,
    private readonly adapterLimits: AdapterRunLimits,
    private readonly browserCloseDelayMs: number,
  ) {}

  public async run(
    preparation: Extract<LivePreparation, { readonly outcome: null }>,
    environment: NodeJS.ProcessEnv,
  ): Promise<ProductionRuntimeExecution> {
    if (this.closed) throw new Error("production runtime is closed");
    let bookingCase: BookingCase;
    try {
      bookingCase = await this.cases.importOrLoadContract(
        preparation.bookingCase,
      );
    } catch (error) {
      if (error instanceof PersistentBookingCaseContractMismatchError) {
        return { kind: "GATE_OUTCOME", outcome: RunOutcome.LIVE_INPUT_INVALID };
      }
      return { kind: "GATE_OUTCOME", outcome: RunOutcome.LIVE_INPUT_INVALID };
    }

    const interactionProvider = new ProductionInteractionProvider({
      source: this.source,
      heartbeat: async (runId, workerId, leaseVersion) => {
        const run = await this.runs.get(runId);
        if (!run) throw new Error("interaction run is unavailable");
        await this.leases.heartbeat({
          bookingCaseId: run.bookingCaseId,
          runId,
          workerId,
          leaseVersion,
          now: clockEpoch(this.clock),
          ttlMs: this.leaseTtlMs,
        });
      },
      integrityVerifier: new HmacSha256InteractionEventVerifier((keyId) =>
        this.resolver.resolve(keyId),
      ),
      eventStore: this.interactionEvents,
      assertFence: async (checkpoint, observedAt) => {
        const run = await this.runs.get(checkpoint.runId);
        if (!run) throw new Error("interaction run is unavailable");
        await this.leases.assertFence(
          {
            bookingCaseId: run.bookingCaseId,
            runId: checkpoint.runId,
            workerId: checkpoint.workerId,
            leaseVersion: checkpoint.leaseVersion,
          },
          observedAt.getTime(),
        );
      },
      clock: this.clock,
    });

    const coordination = new SubmitCoordinator(this.runs);
    const coordinator = new ProductionRunCoordinator({
      liveInputGate: {
        prepare: async () => ({
          outcome: null,
          bookingCase: structuredClone(bookingCase),
        }),
      },
      interactionProvider,
      leases: this.leases,
      initializeRun: async ({ run, fence, now }) => {
        await this.runs.insert(run, fence, now);
      },
      createFreshContext: async (binding) => {
        const browser = await this.getBrowser();
        const session = await createFingerprintedRunContext(
          browser,
          binding,
          DEFAULT_LIVE_BROWSER_CONTEXT_OPTIONS,
          { closeDelayMs: this.browserCloseDelayMs },
        );
        try {
          await this.site.navigate({
            bookingCase: structuredClone(bookingCase),
            session,
          });
          return session;
        } catch (error) {
          if (error instanceof ProductionSiteActionRequiredError) {
            this.retainedSessions.add(session);
            throw new ProductionSiteActionRequiredError(
              true,
              false,
              error.errorKind,
            );
          }
          let contextClosed = false;
          try {
            await session.close();
            contextClosed = true;
          } catch {
            contextClosed = false;
          }
          if (error instanceof ProductionNoSlotsError) {
            throw new ProductionNoSlotsError(true, contextClosed);
          }
          throw error;
        }
      },
      authoritativeLookup: this.site.authoritativeLookup,
      baselineGuard: new BaselineGuard(),
      coordination,
      createAdapter: (input) => {
        if (!(input.session instanceof RunBoundBrowserContext)) {
          throw new Error("production adapter requires its run-bound context");
        }
        const session = input.session;
        const durability = createProductionAdapterDurability({
          fence: input.fence,
          leaseTtlMs: this.leaseTtlMs,
          lease: this.leases,
          checkpoints: this.checkpoints,
          interactions: this.interactionCheckpoints,
          transitions: this.runs,
          captureErrorEvidence: () =>
            this.site.captureErrorEvidence?.({
              bookingCase: structuredClone(input.bookingCase),
              session,
            }) ?? Promise.resolve(null),
          transitionError: async (evidence) => {
            const reading = clockReading(this.clock);
            const errorKind = new ErrorClassifier().classify(evidence).kind;
            await this.runs.transitionAdapterActionRequired({
              fence: input.fence,
              at: reading.iso,
              now: reading.epochMs,
              errorKind,
            });
            return {
              outcome: RunOutcome.ACTION_REQUIRED,
              finalState: PageState.SITE_ERROR,
              transitions: 0,
              lastMarker: null,
              reason: "SITE_ERROR_EVIDENCE",
            };
          },
          clock: this.clock,
        });
        return this.site.adapterFactory({ ...input, session, durability });
      },
      receiptInputFor: this.site.receiptInputFor,
      receiptRecoveryTask: this.site.receiptRecoveryTask,
      retryScheduler: this.scheduler,
      runIdFactory: this.runIdFactory,
      workerIdFactory: this.workerIdFactory,
      attemptIdFactory: this.attemptIdFactory,
      clock: this.clock,
      leaseTtlMs: this.leaseTtlMs,
      adapterLimits: this.adapterLimits,
      transitionSiteActionRequired: async ({ fence, at, now, errorKind }) => {
        await this.runs.transitionAdapterActionRequired({
          fence,
          at,
          now,
          errorKind,
        });
      },
      retainSiteActionSession: async (session) => {
        if (!(session instanceof RunBoundBrowserContext)) {
          throw new Error("retained session must be run-bound");
        }
        this.retainedSessions.add(session);
      },
    });
    const result = await coordinator.run(environment as LiveEnvironment);
    return { kind: "RUN_RESULT", result };
  }

  public async waitUntilOperatorStops(): Promise<void> {
    if (this.closed || this.retainedSessions.size === 0) return;
    const browser = this.browser ?? await this.browserPromise;
    if (!browser?.isConnected()) return;
    await new Promise<void>((resolvePromise) => {
      let settled = false;
      const stop = (): void => {
        if (settled) return;
        settled = true;
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        browser.off("disconnected", stop);
        resolvePromise();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      browser.once("disconnected", stop);
    });
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const failures: unknown[] = [];
    for (const session of this.retainedSessions) {
      try {
        await session.close();
      } catch (error) {
        failures.push(error);
      }
    }
    this.retainedSessions.clear();
    if (this.browserPromise !== null) {
      try {
        const browser = await this.browserPromise;
        this.browser = browser;
      } catch {
        // A failed launch has no browser handle to close.
      }
    }
    if (this.browser !== null) {
      try {
        if (this.browserCloseDelayMs > 0) {
          await waitBeforeLiveBrowserClose(this.browserCloseDelayMs);
        }
        await this.browser.close();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const handle of [
      this.receipts,
      this.scheduler,
      this.interactionEvents,
      this.interactionCheckpoints,
      this.checkpoints,
      this.runs,
      this.cases,
      this.leases,
    ]) {
      try {
        handle.close();
      } catch (error) {
        failures.push(error);
      }
    }
    this.stateKey.fill(0);
    this.receiptKey.fill(0);
    if (failures.length > 0) throw new Error("production runtime cleanup failed");
  }

  private async getBrowser(): Promise<Browser> {
    if (this.closed) throw new Error("production runtime is closed");
    this.browserPromise ??= this.launchBrowser();
    try {
      this.browser = await this.browserPromise;
      return this.browser;
    } catch (error) {
      this.browserPromise = null;
      throw error;
    }
  }
}

export async function createDefaultProductionRuntime(
  options: DefaultProductionRuntimeOptions = {},
): Promise<ProductionRuntime> {
  const environment = options.environment ?? process.env;
  let runUntil;
  try {
    runUntil = parseRunUntilCheckpoint(environment.CITA_RUN_UNTIL);
  } catch {
    return new StaticProductionRuntime({
      kind: "GATE_OUTCOME",
      outcome: RunOutcome.LIVE_INPUT_INVALID,
    });
  }
  const workspaceRoot = resolve(options.workspaceRoot ?? process.cwd());
  let source: InteractionEventSource;
  try {
    source =
      options.interactionEventSource ??
      (await FileInteractionEventSource.create(
        environment.INTERACTION_PROVIDER_URI ?? "",
        { workspaceRoot },
      ));
  } catch {
    return new StaticProductionRuntime({
      kind: "GATE_OUTCOME",
      outcome: RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING,
    });
  }

  const resolver = new KeyReferenceResolver(environment);
  let masterKey: Buffer | undefined;
  let keys: ProductionSubkeys;
  try {
    masterKey = await resolver.resolve("env:BOOKING_CASE_KEY");
    keys = deriveProductionSubkeys(masterKey);
  } catch {
    return new StaticProductionRuntime({
      kind: "GATE_OUTCOME",
      outcome: RunOutcome.LIVE_INPUT_INVALID,
    });
  } finally {
    masterKey?.fill(0);
  }

  let dataPath: string;
  try {
    dataPath = resolve(
      options.dataPath ??
        resolveDefaultProductionDataPath({ environment, workspaceRoot }),
    );
    await assertExternalDataPath(dataPath, workspaceRoot);
    await mkdir(dirname(dataPath), { recursive: true, mode: 0o700 });
  } catch {
    keys.state.fill(0);
    keys.receipt.fill(0);
    return new StaticProductionRuntime({
      kind: "GATE_OUTCOME",
      outcome: RunOutcome.LIVE_INPUT_INVALID,
    });
  }

  const opened: Array<{ close(): void }> = [];
  try {
    const leases = push(opened, new SqliteLeaseRepository(dataPath));
    const cases = push(
      opened,
      new SqliteBookingCaseRepository(dataPath, keys.state),
    );
    const runs = push(
      opened,
      new SqliteBookingRunRepository(dataPath, keys.state),
    );
    const checkpoints = push(opened, new SqliteCheckpointStore(dataPath));
    const interactionCheckpoints = push(
      opened,
      new SqliteInteractionCheckpointStore(dataPath, {
        encryptionKey: keys.state,
      }),
    );
    const interactionEvents = push(
      opened,
      new SqliteInteractionEventStore(dataPath, {
        encryptionKey: keys.state,
      }),
    );
    const scheduler = push(
      opened,
      new SqliteScheduleStore(dataPath, {
        encryptionKey: keys.state,
        ...(options.clock === undefined ? {} : { clock: options.clock }),
      }),
    );
    const receipts = push(
      opened,
      new SqliteReceiptTaskStore(dataPath, keys.receipt, {
        bookingStateEncryptionKey: keys.state,
      }),
    );
    const clock = options.clock ?? (() => new Date());
    const completeSite = {
      ...createDefaultLiveSiteDependencies({
        publicEntryUrl: options.publicEntryUrl ?? PUBLIC_ENTRY_URL,
        usingProxy: environment.CITA_REQUIRE_PROXY === "1",
        ...(environment.CITA_REQUIRE_PROXY === "1" &&
          environment.CITA_PROXY_URL !== undefined
          ? {
              proxyResponsivenessCheck: () =>
                proxyResponds(environment.CITA_PROXY_URL!, { timeoutMs: 2_000 }),
            }
          : {}),
        workspaceRoot,
        receiptDirectory: resolve(
          options.receiptDirectory ?? resolveDefaultReceiptDirectory(dataPath),
        ),
        clock,
        cases,
        runs,
        receipts,
        receiptEncryptionKey: keys.receipt,
        ...(environment.CAPTCHA_MODEL_EVAL_DIR === undefined
          ? {}
          : {
              verificationModelEvalDir:
                environment.CAPTCHA_MODEL_EVAL_DIR,
            }),
        verificationLog: (message) => console.info(message),
        ...(options.pageChangeObserver === undefined
          ? {}
          : { pageChangeObserver: options.pageChangeObserver }),
        ...(options.browserActionDelayMs === undefined
          ? {}
          : { actionDelayMs: options.browserActionDelayMs }),
        ...(options.browserActionSleep
          ? { actionSleep: options.browserActionSleep }
          : {}),
        ...(runUntil === null ? {} : { runUntil }),
      }),
      ...omitUndefined(options.site),
    } as ProductionRuntimeSiteDependencies;
    const missing = missingDependencies(completeSite);
    if (missing.length > 0) {
      closeHandles(opened);
      keys.state.fill(0);
      keys.receipt.fill(0);
      return new StaticProductionRuntime({
        kind: "DEPENDENCY_MISSING",
        missingDependencies: missing,
      });
    }
    const leaseTtlMs = positiveDuration(
      options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
      "leaseTtlMs",
    );
    const browserCloseDelayMs = nonNegativeDuration(
      options.browserCloseDelayMs ?? LIVE_BROWSER_CLOSE_DELAY_MS,
      "browserCloseDelayMs",
    );
    return new ComposedProductionRuntime(
      completeSite,
      source,
      resolver,
      keys.state,
      keys.receipt,
      leases,
      cases,
      runs,
      checkpoints,
      interactionCheckpoints,
      interactionEvents,
      scheduler,
      receipts,
      options.launchBrowser ?? (() => launchHeadedChrome({}, environment)),
      clock,
      options.runIdFactory ?? randomUUID,
      options.workerIdFactory ?? randomUUID,
      options.attemptIdFactory ?? randomUUID,
      leaseTtlMs,
      options.adapterLimits ?? DEFAULT_ADAPTER_LIMITS,
      browserCloseDelayMs,
    );
  } catch {
    closeHandles(opened);
    keys.state.fill(0);
    keys.receipt.fill(0);
    return new StaticProductionRuntime({
      kind: "GATE_OUTCOME",
      outcome: RunOutcome.LIVE_INPUT_INVALID,
    });
  }
}

function omitUndefined<T extends Record<string, unknown>>(
  value: T | undefined,
): Partial<T> {
  if (value === undefined) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

function closeHandles(handles: Array<{ close(): void }>): void {
  for (const handle of handles.reverse()) {
    try {
      handle.close();
    } catch {
      // Continue closing every partially constructed handle.
    }
  }
}

export async function launchHeadedChrome(
  interactive: InteractiveChromeOptions = {},
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Browser> {
  return launchInteractiveChrome(
    resolveLiveBrowserLaunchOptions(environment),
    interactive,
  );
}

function missingDependencies(
  site: Partial<ProductionRuntimeSiteDependencies> | undefined,
): ProductionDependencyCategory[] {
  const missing: ProductionDependencyCategory[] = [];
  if (!site?.adapterFactory) missing.push("ADAPTER_FACTORY");
  if (!site?.receiptInputFor) missing.push("RECEIPT_INPUT");
  if (!site?.receiptRecoveryTask) missing.push("RECEIPT_RECOVERY");
  if (!site?.navigate || !site.authoritativeLookup) missing.push("SITE_NAVIGATOR");
  return missing;
}

function push<T extends { close(): void }>(
  values: Array<{ close(): void }>,
  value: T,
): T {
  values.push(value);
  return value;
}

function positiveDuration(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeDuration(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function clockEpoch(clock: () => Date): number {
  return clockReading(clock).epochMs;
}

function clockReading(clock: () => Date): {
  readonly epochMs: number;
  readonly iso: string;
} {
  const date = clock();
  const epochMs = date.getTime();
  if (!Number.isFinite(epochMs)) throw new TypeError("clock returned an invalid Date");
  return { epochMs, iso: date.toISOString() };
}

async function assertExternalDataPath(
  path: string,
  workspaceRoot: string,
): Promise<void> {
  if (isWithin(workspaceRoot, path)) throw new Error("data path is in workspace");
  const workspaceReal = await realpath(workspaceRoot);
  if (existsSync(path)) {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error("data path is not a regular file");
    }
    if (isWithin(workspaceReal, await realpath(path))) {
      throw new Error("data path resolves into workspace");
    }
    return;
  }
  let ancestor = dirname(path);
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error("data parent is unavailable");
    ancestor = parent;
  }
  if (isWithin(workspaceReal, await realpath(ancestor))) {
    throw new Error("data parent resolves into workspace");
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const normalizedParent = normalizePath(parent);
  const normalizedCandidate = normalizePath(candidate);
  const path = relative(normalizedParent, normalizedCandidate);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function normalizePath(path: string): string {
  const value = resolve(path);
  return process.platform === "win32" ? value.toLowerCase() : value;
}
