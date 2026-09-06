import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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

test("lite build keeps every command but omits modules unused by its entry points", async () => {
  for (const command of [
    "cita", "configure-debug-mode", "configure-network-mode",
    "execute-cancellation", "inspect-live-status", "run-live-batch",
  ]) {
    await expect(access(join(buildRoot, "scripts", `${command}.js`)))
      .resolves.toBeUndefined();
  }
  await expect(access(join(buildRoot, "src", "interaction", "verification-text-recognizer.js")))
    .resolves.toBeUndefined();
  await expect(access(join(buildRoot, "src", "scout", "province-scout.js")))
    .rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(join(buildRoot, "src", "privacy", "sensitive-scanner.js")))
    .rejects.toMatchObject({ code: "ENOENT" });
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

test.runIf(process.platform === "win32")(
  "the generated lite release runs CAPTCHA setup and its ZIP has no browser artifact",
  async () => {
    const outputRoot = await mkdtemp(join(tmpdir(), "cita-lite-package-test-"));
    const archivePath = join(outputRoot, "cita-huellas-assistant-lite.zip");
    const releaseDirectory = join(outputRoot, "cita-huellas-assistant-lite");
    const packageScript = join(repositoryRoot, "scripts", "package-lite.mjs");

    try {
      await execFileAsync(process.execPath, [
        packageScript,
        "--output-root",
        outputRoot,
        "--archive-path",
        archivePath,
      ], {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
          PYTHONUTF8: "1",
        },
        maxBuffer: 16 * 1024 * 1024,
      });

      const setup = await execFileAsync(
        process.execPath,
        ["scripts/setup-captcha-runtime.mjs"],
        {
          cwd: releaseDirectory,
          env: {
            ...process.env,
            PYTHONDONTWRITEBYTECODE: "1",
            PYTHONUTF8: "1",
          },
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      expect(`${setup.stdout}\n${setup.stderr}`).toContain(
        "验证码运行环境已就绪",
      );

      const archive = await execFileAsync(
        "tar.exe",
        ["-tf", basename(archivePath)],
        { cwd: outputRoot, maxBuffer: 16 * 1024 * 1024 },
      );
      expect(archive.stdout).toContain(
        "cita-huellas-assistant-lite/dist/tools/captcha-model/requirements.txt",
      );
      expect(archive.stdout).toContain(
        "cita-huellas-assistant-lite/dist/tests/fixtures/verification/manifest.json",
      );
      expect(archive.stdout).not.toMatch(
        /(?:^|\/)(?:\.local-browsers|ms-playwright|chromium-[^/]+|chrome-headless-shell-[^/]+|chrome-(?:win|linux|mac)[^/]*)\//i,
      );
    } finally {
      await rm(outputRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  },
  120_000,
);
