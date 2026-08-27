import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LiveHarInitializationError,
  createContextWithHarFallback,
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
    expect(enabled.recordHar).toMatchObject({ content: "embed", mode: "full" });
    expect(enabled.recordHar?.path).toMatch(
      /reports[\\/]network-har[\\/][a-f0-9]{64}\.har$/,
    );
    expect(String(enabled.recordHar?.path)).not.toContain("run-debug");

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

    expect(options.recordHar).toMatchObject({ content: "embed", mode: "full" });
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

  it("retries context creation without HAR when Playwright cannot initialize it", async () => {
    const create = vi.fn()
      .mockRejectedValueOnce(new LiveHarInitializationError(
        new Error("HAR initialization failed"),
        true,
      ))
      .mockResolvedValueOnce("live-context");

    await expect(createContextWithHarFallback({
      viewport: { width: 1280, height: 720 },
      recordHar: {
        path: "reports/network-har/run.har",
        content: "embed",
        mode: "full",
      },
    }, create)).resolves.toBe("live-context");

    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]?.[0]).toEqual({
      viewport: { width: 1280, height: 720 },
    });
  });

  it("does not retry an ambiguous HAR failure or a failure with a live context", async () => {
    const ambiguous = vi.fn().mockRejectedValue(new Error("HAR initialization failed"));
    await expect(createContextWithHarFallback({
      recordHar: { path: "run.har" },
    }, ambiguous)).rejects.toThrow("HAR initialization failed");
    expect(ambiguous).toHaveBeenCalledOnce();

    const live = vi.fn().mockRejectedValue(new LiveHarInitializationError(
      new Error("HAR initialization failed"),
      false,
    ));
    await expect(createContextWithHarFallback({
      recordHar: { path: "run.har" },
    }, live)).rejects.toBeInstanceOf(LiveHarInitializationError);
    expect(live).toHaveBeenCalledOnce();
  });

  it("does not hide a context creation failure when HAR is not configured", async () => {
    const failure = new Error("browser context failed");
    const create = vi.fn().mockRejectedValue(failure);

    await expect(createContextWithHarFallback({}, create)).rejects.toBe(failure);
    expect(create).toHaveBeenCalledOnce();
  });
});

async function temporaryWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cita-har-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
