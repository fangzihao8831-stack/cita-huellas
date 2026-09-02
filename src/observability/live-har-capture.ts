import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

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
  const debug = await (debugModeState === undefined
    ? readDebugModeState(workspaceRoot)
    : Promise.resolve(debugModeState));
  if (debug.enabled) await writeHarUnavailableRecord(workspaceRoot, runId);
  return {};
}

/** The supported debug artifacts do not include a HAR for an AdsPower CDP run. */
export const LIVE_HAR_UNAVAILABLE_REASON = "ADSPOWER_CDP_HAR_UNAVAILABLE" as const;

export interface LiveHarUnavailableRecord {
  readonly schemaVersion: 1;
  readonly event: "DEBUG_ARTIFACT_UNAVAILABLE";
  readonly artifact: "HAR";
  readonly reason: typeof LIVE_HAR_UNAVAILABLE_REASON;
  readonly runIdHash: string;
}

export function createLiveHarUnavailableRecord(
  runId: string,
): LiveHarUnavailableRecord {
  return Object.freeze({
    schemaVersion: 1,
    event: "DEBUG_ARTIFACT_UNAVAILABLE",
    artifact: "HAR",
    reason: LIVE_HAR_UNAVAILABLE_REASON,
    runIdHash: `sha256:${createHash("sha256").update(runId, "utf8").digest("hex")}`,
  });
}

async function writeHarUnavailableRecord(
  workspaceRoot: string,
  runId: string,
): Promise<void> {
  try {
    const directory = resolve(workspaceRoot, "reports", "debug-artifacts");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const record = createLiveHarUnavailableRecord(runId);
    await writeFile(
      resolve(directory, `${record.runIdHash.slice(7)}.json`),
      `${JSON.stringify(record)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // Debug artifacts remain best-effort and must not change the booking flow.
  }
}
