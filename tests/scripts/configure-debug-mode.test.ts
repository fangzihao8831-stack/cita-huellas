import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, expect, test } from "vitest";

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = join(repositoryRoot, "scripts", "configure-debug-mode.ts");
const tsxPath = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");
const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

test("turns debug mode on and reports its status", async () => {
  const cwd = await workspace();

  const enabled = await run(cwd, "--on");
  const status = await run(cwd, "--status");

  expect(enabled.stdout).toContain("Debug 模式：已开启");
  expect(status.stdout).toContain("Debug 模式：已开启");
  expect(status.stdout).toContain("debug.local.json");
});

test("turns debug mode off", async () => {
  const cwd = await workspace();
  await run(cwd, "--on");

  const disabled = await run(cwd, "--off");

  expect(disabled.stdout).toContain("Debug 模式：已关闭");
});

async function run(cwd: string, argument: string) {
  return execFileAsync(process.execPath, [tsxPath, scriptPath, argument], { cwd });
}

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "debug-mode-script-"));
  workspaces.push(path);
  return path;
}
