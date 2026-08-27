import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import type { BrowserContextOptions } from "playwright";

import {
  readDebugModeState,
  type DebugModeState,
} from "./debug-mode.js";

type HarContextOptions = Pick<BrowserContextOptions, "recordHar">;

/**
 * A retryable HAR launch failure is deliberately explicit.  In particular,
 * the caller must have proved that no BrowserContext from the failed launch
 * remains alive before the same persistent userDataDir may be opened again.
 */
export class LiveHarInitializationError extends Error {
  public readonly contextClosed: boolean;

  public constructor(cause: unknown, contextClosed: boolean) {
    super("LIVE_HAR_INITIALIZATION_FAILED", { cause });
    this.name = "LiveHarInitializationError";
    this.contextClosed = contextClosed;
  }
}

/**
 * Enables local, ignored HAR diagnostics for a live attempt. The run id is
 * hashed so it is not exposed in the file name. Playwright finalizes the HAR
 * only when the owning isolated or persistent browser context closes.
 */
export async function liveHarContextOptions(
  workspaceRoot: string,
  runId: string,
  _environment: NodeJS.ProcessEnv = process.env,
  debugModeState?: DebugModeState,
): Promise<HarContextOptions> {
  const debug = debugModeState ?? await readDebugModeState(workspaceRoot);
  if (!debug.enabled) return {};
  if (runId.trim() === "") throw new Error("LIVE_HAR_RUN_ID_INVALID");

  const outputDirectory = resolve(workspaceRoot, "reports", "network-har");
  try {
    await mkdir(outputDirectory, { recursive: true });
  } catch {
    return {};
  }
  const runRef = createHash("sha256").update(runId, "utf8").digest("hex");
  return {
    recordHar: {
      path: resolve(outputDirectory, `${runRef}.har`),
      content: "embed",
      mode: "full",
    },
  };
}

/** Retries context creation without HAR when Playwright cannot initialize it. */
export async function createContextWithHarFallback<T>(
  options: BrowserContextOptions,
  create: (options: BrowserContextOptions) => Promise<T>,
): Promise<T> {
  try {
    return await create(options);
  } catch (error) {
    if (
      options.recordHar === undefined ||
      !(error instanceof LiveHarInitializationError) ||
      !error.contextClosed
    ) throw error;
    const { recordHar: _recordHar, ...fallbackOptions } = options;
    return create(fallbackOptions);
  }
}
