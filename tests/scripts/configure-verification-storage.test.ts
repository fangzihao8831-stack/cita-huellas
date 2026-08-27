import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, expect, test } from "vitest";

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = join(
  repositoryRoot,
  "scripts",
  "configure-verification-storage.ts",
);
const tsxPath = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");
const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

test("legacy verification command enables the unified debug mode", async () => {
  const cwd = await workspace();

  const enabled = await run(cwd, "--on");
  const settings = JSON.parse(
    await readFile(join(cwd, "debug.local.json"), "utf8"),
  );

  expect(settings).toEqual({ enabled: true });
  expect(enabled.stdout).toContain("已统一到 Debug 模式");
  expect(enabled.stdout).toContain("Debug 模式：已开启");
});

test("legacy verification status reports the authoritative debug mode", async () => {
  const cwd = await workspace();
  await run(cwd, "--off");

  const status = await run(cwd, "--status");

  expect(status.stdout).toContain("已统一到 Debug 模式");
  expect(status.stdout).toContain("Debug 模式：已关闭");
  expect(status.stdout).not.toContain("verification 临时保存：已开启");
});

async function run(cwd: string, argument: string) {
  return execFileAsync(process.execPath, [tsxPath, scriptPath, argument], { cwd });
}

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "verification-alias-script-"));
  workspaces.push(path);
  return path;
}
