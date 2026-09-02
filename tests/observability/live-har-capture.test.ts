import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  liveHarContextOptions,
} from "../../src/observability/live-har-capture.js";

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

  it("ignores the legacy HAR environment switch in normal mode", async () => {
    const workspace = await temporaryWorkspace();

    const options = await liveHarContextOptions(
      workspace,
      "run-sensitive",
      { CITA_HAR_CAPTURE: "1" },
    );

    expect(options).toEqual({});
    await expect(stat(join(workspace, "reports", "network-har")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not parse legacy HAR environment values in normal mode", async () => {
    const workspace = await temporaryWorkspace();

    await expect(liveHarContextOptions(
      workspace,
      "run-sensitive",
      { CITA_HAR_CAPTURE: "yes" },
    )).resolves.toEqual({});
  });

  it("uses debug mode as the authority when debug.local.json exists", async () => {
    const workspace = await temporaryWorkspace();
    await writeFile(
      join(workspace, "debug.local.json"),
      `${JSON.stringify({ enabled: true })}\n`,
    );

    const enabled = await liveHarContextOptions(
      workspace,
      "run-debug",
      { CITA_HAR_CAPTURE: "0" },
    );
    expect(enabled).toEqual({});

    await writeFile(
      join(workspace, "debug.local.json"),
      `${JSON.stringify({ enabled: false })}\n`,
    );
    await expect(liveHarContextOptions(
      workspace,
      "run-normal",
      { CITA_HAR_CAPTURE: "1" },
    )).resolves.toEqual({});
  });

  it("uses a supplied attempt snapshot without rereading changed config", async () => {
    const workspace = await temporaryWorkspace();
    await writeFile(join(workspace, "debug.local.json"), '{"enabled":false}\n');

    const options = await liveHarContextOptions(
      workspace,
      "run-snapshot",
      {},
      { configured: true, enabled: true },
    );

    expect(options).toEqual({});
  });

  it("continues without HAR when its output directory cannot be created", async () => {
    const workspace = await temporaryWorkspace();
    await writeFile(join(workspace, "reports"), "blocks diagnostics");

    await expect(liveHarContextOptions(
      workspace,
      "run-debug",
      {},
      { configured: true, enabled: true },
    )).resolves.toEqual({});
  });

});

async function temporaryWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cita-har-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
