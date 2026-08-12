import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import type { BrowserContextOptions } from "playwright";

type HarContextOptions = Pick<BrowserContextOptions, "recordHar">;

/**
 * Enables local, ignored HAR diagnostics for a live attempt. The run id is
 * hashed so it is not exposed in the file name. Playwright finalizes the HAR
 * when the isolated browser context closes.
 */
export async function liveHarContextOptions(
  workspaceRoot: string,
  runId: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<HarContextOptions> {
  const enabled = environment.CITA_HAR_CAPTURE;
  if (enabled === undefined || enabled === "" || enabled === "0") return {};
  if (enabled !== "1") throw new Error("CITA_HAR_CAPTURE_INVALID");
  if (runId.trim() === "") throw new Error("LIVE_HAR_RUN_ID_INVALID");

  const outputDirectory = resolve(workspaceRoot, "reports", "network-har");
  await mkdir(outputDirectory, { recursive: true });
  const runRef = createHash("sha256").update(runId, "utf8").digest("hex");
  return {
    recordHar: {
      path: resolve(outputDirectory, `${runRef}.har`),
      content: "embed",
      mode: "full",
    },
  };
}
