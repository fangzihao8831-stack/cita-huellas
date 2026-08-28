import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "vitest";

import {
  debugModeStateFromUnifiedSettings,
  readDebugModeState,
  readDebugModeSettings,
  setDebugModeEnabled,
} from "../../src/observability/debug-mode.js";

test("creates an authoritative batch debug snapshot from unified settings", () => {
  expect(debugModeStateFromUnifiedSettings(true)).toEqual({ configured: true, enabled: true });
  expect(debugModeStateFromUnifiedSettings(false)).toEqual({ configured: true, enabled: false });
});

const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

test("defaults to normal mode when no local debug config exists", async () => {
  const workspaceRoot = await workspace();

  await expect(readDebugModeSettings(workspaceRoot)).resolves.toEqual({
    enabled: false,
  });
});

test("distinguishes an absent config from an explicitly disabled config", async () => {
  const workspaceRoot = await workspace();

  await expect(readDebugModeState(workspaceRoot)).resolves.toEqual({
    configured: false,
    enabled: false,
  });

  await setDebugModeEnabled(workspaceRoot, false);

  await expect(readDebugModeState(workspaceRoot)).resolves.toEqual({
    configured: true,
    enabled: false,
  });
});

test("persists debug mode in the workspace local config", async () => {
  const workspaceRoot = await workspace();

  await expect(setDebugModeEnabled(workspaceRoot, true)).resolves.toEqual({
    enabled: true,
  });
  await expect(readDebugModeSettings(workspaceRoot)).resolves.toEqual({
    enabled: true,
  });
  await expect(
    JSON.parse(await readFile(join(workspaceRoot, "debug.local.json"), "utf8")),
  ).toEqual({ enabled: true });
});

test("reports a damaged debug config instead of silently using normal mode", async () => {
  const workspaceRoot = await workspace();
  await writeFile(join(workspaceRoot, "debug.local.json"), "{broken", "utf8");

  await expect(readDebugModeSettings(workspaceRoot)).rejects.toThrow(
    "INVALID_DEBUG_MODE_CONFIG",
  );
});

test.each([true, false])(
  "does not overwrite a damaged debug config when setting enabled to %s",
  async (enabled) => {
    const workspaceRoot = await workspace();
    const configPath = join(workspaceRoot, "debug.local.json");
    await writeFile(configPath, "{broken", "utf8");

    await expect(setDebugModeEnabled(workspaceRoot, enabled)).rejects.toThrow(
      "INVALID_DEBUG_MODE_CONFIG",
    );
    await expect(readFile(configPath, "utf8")).resolves.toBe("{broken");
  },
);

test("rejects debug configs with an invalid enabled value", async () => {
  const workspaceRoot = await workspace();
  await writeFile(
    join(workspaceRoot, "debug.local.json"),
    JSON.stringify({ enabled: "yes" }),
    "utf8",
  );

  await expect(readDebugModeSettings(workspaceRoot)).rejects.toThrow(
    "INVALID_DEBUG_MODE_CONFIG",
  );
});

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "debug-mode-"));
  workspaces.push(path);
  return path;
}
