import type { BrowserContextOptions } from "playwright";

import {
  readDebugModeState,
  type DebugModeState,
} from "./debug-mode.js";

/**
 * Playwright cannot enable `recordHar` on the default context supplied by an
 * AdsPower CDP connection. Keep this API for callers that build diagnostics,
 * but never return a misleading context-creation option.
 */
export async function liveHarContextOptions(
  workspaceRoot: string,
  runId: string,
  _environment: NodeJS.ProcessEnv = process.env,
  debugModeState?: DebugModeState,
): Promise<Pick<BrowserContextOptions, never>> {
  if (typeof workspaceRoot !== "string" || workspaceRoot.trim() === "") {
    throw new Error("LIVE_HAR_WORKSPACE_INVALID");
  }
  if (typeof runId !== "string" || runId.trim() === "") {
    throw new Error("LIVE_HAR_RUN_ID_INVALID");
  }
  // Read the debug snapshot so the function remains consistent with the
  // existing diagnostics gate. HAR itself is unavailable over AdsPower CDP.
  await (debugModeState === undefined
    ? readDebugModeState(workspaceRoot)
    : Promise.resolve(debugModeState));
  return {};
}

/** The supported debug artifacts do not include a HAR for an AdsPower CDP run. */
export const LIVE_HAR_UNAVAILABLE_REASON = "ADSPOWER_CDP_HAR_UNAVAILABLE" as const;
