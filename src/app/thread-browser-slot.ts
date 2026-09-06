import type { RunContextBinding, RunBoundBrowserContext } from "../runtime/run-browser-context.js";
import type { LiveNetworkRouteLease } from "../network/live-network-route-pool.js";
import type { AdsPowerLiveRuntimeOwner } from "../browser/adspower/adspower-live-context.js";
import type { OpenedLiveBrowserRuntime } from "./live-browser.js";
import type { RetainedLiveBrowser } from "./live-browser-retention.js";

/** The small runtime surface a worker slot needs after CDP startup. */
export type ThreadBrowserSlotRuntime = Pick<
  AdsPowerLiveRuntimeOwner,
  "openRun" | "resetForReuse" | "close"
> & Partial<Pick<
  AdsPowerLiveRuntimeOwner,
  "adsPowerProfileId" | "discardForRejection" | "rejectionCleanupComplete"
>>;

export interface ThreadBrowserSlotOpenedRuntime {
  readonly session: RunBoundBrowserContext | unknown;
  readonly runtime: ThreadBrowserSlotRuntime;
}

export interface ThreadBrowserSlotOptions {
  /** Persist the route owner as soon as a Profile is bound to this slot. */
  readonly onRuntimeBound?: (slot: ThreadBrowserSlot) => void | Promise<void>;
}

/**
 * One worker's resident browser and route. A slot never changes workers or
 * routes; healthy applicants are rebound inside the same AdsPower context.
 */
export class ThreadBrowserSlot {
  readonly workerId: number;
  readonly routeLease: LiveNetworkRouteLease;
  #runtime: ThreadBrowserSlotRuntime | null = null;
  #closed = false;
  #closePromise: Promise<void> | null = null;
  #operationTail: Promise<void> = Promise.resolve();
  #primaryFailure: Error | null = null;
  #pendingCleanupOwner: RetainedLiveBrowser | null = null;
  #pendingDiscardForRejection = false;
  #cleanupUncertain = false;
  readonly #onRuntimeBound: ((slot: ThreadBrowserSlot) => void | Promise<void>) | undefined;

  public constructor(
    workerId: number,
    routeLease: LiveNetworkRouteLease,
    options: ThreadBrowserSlotOptions = {},
  ) {
    if (!Number.isSafeInteger(workerId) || workerId < 1) {
      throw new Error("INVALID_WORKER_ID");
    }
    this.workerId = workerId;
    this.routeLease = routeLease;
    this.#onRuntimeBound = options.onRuntimeBound;
  }

  public get runtime(): ThreadBrowserSlotRuntime | null {
    return this.#runtime;
  }

  public get adsPowerProfileId(): string | null {
    const profileId = this.#runtime?.adsPowerProfileId;
    return typeof profileId === "string" && profileId.trim() !== ""
      ? profileId
      : null;
  }

  public get closed(): boolean {
    return this.#closed;
  }

  /** The first lifecycle failure observed by this slot, if any. */
  public get primaryFailure(): Error | null {
    return this.#primaryFailure;
  }

  /** A partial owner that could not be entered in the global pending registry. */
  public get pendingCleanupOwner(): RetainedLiveBrowser | null {
    return this.#pendingCleanupOwner;
  }

  /** True when opening failed without a durable, reachable cleanup owner. */
  public get cleanupUncertain(): boolean {
    return this.#cleanupUncertain;
  }

  /** Open the first run, or bind a new run in the resident browser. */
  public async run(
    binding: RunContextBinding,
    open: () => Promise<OpenedLiveBrowserRuntime | ThreadBrowserSlotOpenedRuntime>,
  ): Promise<ThreadBrowserSlotOpenedRuntime> {
    return this.#enqueue(async () => {
      if (this.#closed) throw new Error("THREAD_BROWSER_SLOT_CLOSED");
      if (this.#runtime !== null) {
        try {
          const session = await this.#runtime.openRun(binding);
          if (this.#closed) throw new Error("THREAD_BROWSER_SLOT_CLOSED");
          return { session, runtime: this.#runtime };
        } catch (error) {
          // A failed rebind makes the resident context unsafe.  Close the
          // complete slot, but keep the rebind error as the primary failure if
          // remote stop/release reports a secondary error.
          this.#primaryFailure = asError(error);
          this.#closed = true;
          if (this.#closePromise === null) {
            try {
              await this.#closeRuntime();
            } catch (cleanupError) {
              preservePrimaryError(error, cleanupError);
            }
          }
          throw error;
        }
      }
      let opened: OpenedLiveBrowserRuntime | ThreadBrowserSlotOpenedRuntime;
      try {
        opened = await open();
      } catch (error) {
        this.#pendingCleanupOwner = pendingCleanupOwner(error);
        this.#cleanupUncertain = hasCleanupUncertainty(error);
        this.#primaryFailure = asError(error);
        this.#closed = true;
        throw error;
      }
      if (opened.runtime === null || typeof opened.runtime !== "object") {
        this.#closed = true;
        throw new Error("THREAD_BROWSER_SLOT_RUNTIME_MISSING");
      }
      this.#runtime = this.#instrumentRuntime(opened.runtime as ThreadBrowserSlotRuntime);
      try {
        await this.#onRuntimeBound?.(this);
      } catch (error) {
        // An owner journal failure must not leave a live browser unbound. The
        // slot becomes terminal and attempts to close the runtime before the
        // error reaches the coordinator.
        this.#primaryFailure = asError(error);
        this.#closed = true;
        if (this.#closePromise === null) {
          try {
            await this.#closeRuntime();
          } catch (cleanupError) {
            preservePrimaryError(error, cleanupError);
          }
        }
        throw error;
      }
      if (this.#closed) throw new Error("THREAD_BROWSER_SLOT_CLOSED");
      return {
        session: opened.session,
        runtime: this.#runtime,
      };
    });
  }

  /**
   * End the current applicant run. A reset failure closes the whole slot so a
   * later applicant can never inherit a partially cleaned page or binding.
   */
  public async resetForReuse(): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#closed) throw new Error("THREAD_BROWSER_SLOT_CLOSED");
      if (this.#runtime === null) return;
      try {
        await this.#runtime.resetForReuse();
      } catch (error) {
        this.#primaryFailure = asError(error);
        this.#closed = true;
        if (this.#closePromise === null) {
          try {
            await this.#closeRuntime();
          } catch (cleanupError) {
            preservePrimaryError(error, cleanupError);
          }
        }
        throw error;
      }
    });
  }

  /** Close the resident browser and make this slot permanently unusable. */
  public close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    const operation = this.#enqueue(async () => this.#closeRuntime());
    this.#closePromise = operation.catch((error) => {
      if (this.#primaryFailure !== null) {
        preservePrimaryError(error, this.#primaryFailure);
      }
      this.#closePromise = null;
      throw error;
    });
    return this.#closePromise;
  }

  async #closeRuntime(): Promise<void> {
    let firstError: unknown;
    if (this.#pendingDiscardForRejection && this.#runtime !== null) {
      const discardForRejection = this.#runtime.discardForRejection;
      if (typeof discardForRejection === "function") {
        try {
          await discardForRejection();
        } catch (error) {
          firstError = error;
        }
      } else {
        firstError = new Error("THREAD_BROWSER_SLOT_REJECTION_DISCARD_UNAVAILABLE");
      }
    }
    let runtimeCloseError: unknown;
    try {
      await this.#runtime?.close();
    } catch (error) {
      runtimeCloseError = error;
      firstError = error;
    }
    if (runtimeCloseError === undefined && this.#runtime?.rejectionCleanupComplete === true) {
      // A runtime close may itself perform the rejection-aware retry. Once
      // that runtime reports delete and lease release as proven, the earlier
      // transient discard failure is only a warning, not route uncertainty.
      this.#pendingDiscardForRejection = false;
      firstError = undefined;
    }
    if (this.#pendingCleanupOwner !== null) {
      try {
        await this.#pendingCleanupOwner.close();
        this.#pendingCleanupOwner = null;
        this.#cleanupUncertain = false;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (this.#cleanupUncertain && this.#pendingCleanupOwner === null) {
      firstError ??= new Error("THREAD_BROWSER_SLOT_CLEANUP_UNCERTAIN");
    }
    if (firstError !== undefined) throw firstError;
  }

  #instrumentRuntime(runtime: ThreadBrowserSlotRuntime): ThreadBrowserSlotRuntime {
    const discardForRejection = runtime.discardForRejection;
    if (typeof discardForRejection !== "function") return runtime;
    const instrumented: ThreadBrowserSlotRuntime = {
      ...runtime,
      discardForRejection: async (): Promise<void> => {
        this.#pendingDiscardForRejection = true;
        await discardForRejection.call(runtime);
        this.#pendingDiscardForRejection = false;
      },
    };
    Object.defineProperty(instrumented, "rejectionCleanupComplete", {
      configurable: true,
      enumerable: true,
      get: () => runtime.rejectionCleanupComplete,
    });
    return instrumented;
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#operationTail.then(operation, operation);
    this.#operationTail = result.then(() => undefined, () => undefined);
    return result;
  }
}

function pendingCleanupOwner(value: unknown): RetainedLiveBrowser | null {
  if (!(value instanceof Error)) return null;
  const owner = (value as Error & { readonly pendingCleanupOwner?: unknown })
    .pendingCleanupOwner;
  if (typeof owner !== "object" || owner === null) return null;
  return typeof (owner as RetainedLiveBrowser).close === "function"
    ? owner as RetainedLiveBrowser
    : null;
}

function hasCleanupUncertainty(value: unknown): boolean {
  if (!(value instanceof Error)) return false;
  try {
    return (value as Error & { readonly cleanupUncertain?: unknown })
      .cleanupUncertain === true;
  } catch {
    return false;
  }
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function preservePrimaryError(primary: unknown, cleanupError: unknown): void {
  if (!(primary instanceof Error)) return;
  try {
    if (primary.cause === undefined) {
      Object.defineProperty(primary, "cause", {
        value: cleanupError,
        configurable: true,
      });
    } else {
      const target = primary as Error & { readonly cleanupCause?: unknown };
      if (target.cleanupCause === undefined) {
        Object.defineProperty(primary, "cleanupCause", {
          value: cleanupError,
          configurable: true,
        });
      }
    }
  } catch {
    // A sealed error still remains the primary error; callers can report the
    // slot cleanup failure independently.
  }
}
