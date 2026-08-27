import { execFile } from "node:child_process";
import { access, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, expect, test } from "vitest";

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const buildRoot = join(repositoryRoot, "tmp", "lite-build");

beforeAll(async () => {
  await rm(buildRoot, { recursive: true, force: true });
  const tscPath = join(repositoryRoot, "node_modules", "typescript", "bin", "tsc");
  await execFileAsync(process.execPath, [tscPath, "-p", "tsconfig.lite.json"], {
    cwd: repositoryRoot,
  });
});

afterAll(async () => {
  await rm(buildRoot, { recursive: true, force: true });
});

test("lite build includes the debug mode command", async () => {
  await expect(
    access(join(buildRoot, "scripts", "configure-debug-mode.js")),
  ).resolves.toBeUndefined();
});

test("lite release package exposes all debug mode commands", async () => {
  const packageScript = await readFile(
    join(repositoryRoot, "scripts", "package-lite.mjs"),
    "utf8",
  );

  expect(packageScript).toContain(
    '"debug:on": "node dist/scripts/configure-debug-mode.js --on"',
  );
  expect(packageScript).toContain(
    '"debug:off": "node dist/scripts/configure-debug-mode.js --off"',
  );
  expect(packageScript).toContain(
    '"debug:status": "node dist/scripts/configure-debug-mode.js --status"',
  );
  expect(packageScript).toContain(
    '"verification:on": "node dist/scripts/configure-debug-mode.js --on"',
  );
  expect(packageScript).toContain(
    '"verification:off": "node dist/scripts/configure-debug-mode.js --off"',
  );
  expect(packageScript).toContain(
    '"verification:status": "node dist/scripts/configure-debug-mode.js --status"',
  );
});
