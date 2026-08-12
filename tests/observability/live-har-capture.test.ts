import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { liveHarContextOptions } from "../../src/observability/live-har-capture.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

describe("liveHarContextOptions", () => {
  it("does nothing unless diagnostic HAR capture is explicitly enabled", async () => {
    const workspace = await temporaryWorkspace();

    await expect(liveHarContextOptions(workspace, "run-sensitive", {}))
      .resolves.toEqual({});
  });

  it("records a full embedded HAR under the ignored reports directory", async () => {
    const workspace = await temporaryWorkspace();

    const options = await liveHarContextOptions(
      workspace,
      "run-sensitive",
      { CITA_HAR_CAPTURE: "1" },
    );

    expect(options.recordHar).toMatchObject({
      content: "embed",
      mode: "full",
    });
    expect(options.recordHar?.path).toMatch(
      /reports[\\/]network-har[\\/][a-f0-9]{64}\.har$/,
    );
    expect(String(options.recordHar?.path)).not.toContain("run-sensitive");
    await expect(stat(join(workspace, "reports", "network-har")))
      .resolves.toMatchObject({});
  });

  it("rejects ambiguous enablement values", async () => {
    const workspace = await temporaryWorkspace();

    await expect(liveHarContextOptions(
      workspace,
      "run-sensitive",
      { CITA_HAR_CAPTURE: "yes" },
    )).rejects.toThrow("CITA_HAR_CAPTURE_INVALID");
  });
});

async function temporaryWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cita-har-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
