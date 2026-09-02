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
  expect(packageScript).not.toContain('"verification:on"');
  expect(packageScript).not.toContain('"verification:off"');
  expect(packageScript).not.toContain('"verification:status"');
});

test("production install only prepares the CAPTCHA runtime", async () => {
  const packageJson = JSON.parse(
    await readFile(join(repositoryRoot, "package.json"), "utf8"),
  );

  expect(packageJson.scripts.postinstall).toBe("npm run captcha:setup");
  expect(packageJson.scripts).not.toHaveProperty("browser:install");
  expect(packageJson.scripts.postinstall).not.toContain("playwright");
  expect(packageJson.dependencies).toHaveProperty("playwright");
});

test("lite packaging does not install, copy, or promise a local browser", async () => {
  const packageScript = await readFile(
    join(repositoryRoot, "scripts", "package-lite.mjs"),
    "utf8",
  );

  expect(packageScript).not.toContain("verifyBrowserInstaller");
  expect(packageScript).not.toContain("browser:install");
  expect(packageScript).not.toContain("network.example.json");
  expect(packageScript).toContain('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"');
  expect(packageScript).toContain("PLAYWRIGHT_RUNTIME_MISSING");
  expect(packageScript).toContain('PYTHONUTF8: "1"');
  expect(packageScript).toContain(
    '"captcha:setup": "node scripts/setup-captcha-runtime.mjs"',
  );
  expect(packageScript).toContain("setup-captcha-runtime.mjs");
  expect(packageScript).toContain(".local-browsers");
  expect(packageScript).toContain("chrome-headless-shell");
  expect(packageScript).toContain("cwd: outputRoot");
});
