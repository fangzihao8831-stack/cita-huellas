import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageOptions = parsePackageOptions(process.argv.slice(2));
const outputRoot = resolve(packageOptions.outputRoot ?? join(workspace, "output"));
const buildRoot = resolve(workspace, "tmp", "lite-build");
const releaseName = "cita-huellas-assistant-lite";
const releaseDirectory = resolve(outputRoot, releaseName);
const archivePath = resolve(
  packageOptions.archivePath ?? join(outputRoot, `${releaseName}.zip`),
);
const reportPath = resolve(outputRoot, `${releaseName}.report.json`);
const runtimeRoot = join(releaseDirectory, "dist");
const modelRoot = resolve(workspace, "tools", "captcha-model");
const fixtureManifestPath = resolve(
  workspace,
  "tests",
  "fixtures",
  "verification",
  "manifest.json",
);

await main();

function parsePackageOptions(arguments_) {
  const options = {};
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    const separator = argument.indexOf("=");
    const name = separator === -1 ? argument : argument.slice(0, separator);
    if (name !== "--output-root" && name !== "--archive-path") {
      throw new Error(`UNKNOWN_PACKAGE_OPTION:${argument}`);
    }
    const value = separator === -1 ? arguments_[++index] : argument.slice(separator + 1);
    if (typeof value !== "string" || value === "" || value.startsWith("--")) {
      throw new Error(`MISSING_PACKAGE_OPTION_VALUE:${name}`);
    }
    const key = name === "--output-root" ? "outputRoot" : "archivePath";
    if (options[key] !== undefined) {
      throw new Error(`DUPLICATE_PACKAGE_OPTION:${name}`);
    }
    options[key] = value;
  }
  return options;
}

async function main() {
  requireSafeGeneratedPath(buildRoot, resolve(workspace, "tmp"), "lite-build");
  requireSafeGeneratedPath(
    releaseDirectory,
    outputRoot,
    releaseName,
  );
  requireSafeGeneratedPath(
    archivePath,
    outputRoot,
    `${releaseName}.zip`,
  );
  requireSafeGeneratedPath(
    reportPath,
    outputRoot,
    `${releaseName}.report.json`,
  );

  await mkdir(outputRoot, { recursive: true });
  await rm(buildRoot, { recursive: true, force: true });
  await rm(releaseDirectory, { recursive: true, force: true });
  await rm(archivePath, { force: true });
  await rm(reportPath, { force: true });

  await compileRuntime();
  await mkdir(runtimeRoot, { recursive: true });
  await cp(buildRoot, runtimeRoot, { recursive: true });
  await copyRuntimeAssets();
  await writeReleasePackage();
  await installProductionNodeDependencies();
  await buildPythonRuntime();
  await verifyModelAssets();
  await verifyCaptchaFixture();
  await verifyCompiledCaptchaBridge();
  await verifyMenu();
  await verifyReleaseContents();

  const manifest = await createFileManifest(releaseDirectory, [
    "PACKAGE-MANIFEST.json",
  ]);
  await writeJson(
    join(releaseDirectory, "PACKAGE-MANIFEST.json"),
    {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      files: manifest,
    },
  );

  const releaseMetrics = await measureTree(releaseDirectory);
  const nodeMetrics = await measureTree(
    join(releaseDirectory, "node_modules"),
  );
  const pythonMetrics = await measureTree(
    join(runtimeRoot, "tools", "captcha-model"),
  );
  await createArchive();
  const archive = await stat(archivePath);
  const archiveSha256 = await hashFile(archivePath);
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    releaseDirectory,
    archivePath,
    archiveBytes: archive.size,
    archiveMiB: roundMiB(archive.size),
    archiveSha256,
    release: releaseMetrics,
    nodeRuntime: nodeMetrics,
    verificationRuntime: pythonMetrics,
  };
  await writeJson(reportPath, report);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

async function compileRuntime() {
  const tsc = resolve(
    workspace,
    "node_modules",
    "typescript",
    "bin",
    "tsc",
  );
  await run(process.execPath, [
    tsc,
    "-p",
    resolve(workspace, "tsconfig.lite.json"),
  ], {
    cwd: workspace,
  });
}

async function copyRuntimeAssets() {
  const runtimeScripts = join(runtimeRoot, "scripts");
  const runtimeModel = join(runtimeRoot, "tools", "captcha-model");
  const runtimeFixtures = join(
    runtimeRoot,
    "tests",
    "fixtures",
    "verification",
  );
  const releaseScripts = join(releaseDirectory, "scripts");
  await mkdir(runtimeScripts, { recursive: true });
  await mkdir(runtimeModel, { recursive: true });
  await mkdir(runtimeFixtures, { recursive: true });
  await mkdir(releaseScripts, { recursive: true });
  await copyFile(
    resolve(workspace, "scripts", "start-adspower-reuse.ps1"),
    join(runtimeScripts, "start-adspower-reuse.ps1"),
  );
  await copyFile(
    resolve(workspace, "scripts", "setup-captcha-runtime.mjs"),
    join(releaseScripts, "setup-captcha-runtime.mjs"),
  );
  await copyFile(
    resolve(workspace, "scripts", "recognize-verification.py"),
    join(runtimeScripts, "recognize-verification.py"),
  );
  await cp(
    join(modelRoot, "model"),
    join(runtimeModel, "model"),
    { recursive: true },
  );
  await copyFile(
    join(modelRoot, "requirements.txt"),
    join(runtimeModel, "requirements.txt"),
  );
  await copyFile(
    join(modelRoot, "README.md"),
    join(runtimeModel, "README.md"),
  );
  await cp(
    resolve(workspace, "tests", "fixtures", "verification"),
    runtimeFixtures,
    { recursive: true },
  );

  for (const name of [
    "README.md",
    ".env.example",
  ]) {
    await copyFile(resolve(workspace, name), join(releaseDirectory, name));
  }
  await mkdir(join(releaseDirectory, "docs"), { recursive: true });
  await copyFile(
    resolve(workspace, "docs", "DEVELOPER_COMMANDS.md"),
    join(releaseDirectory, "docs", "DEVELOPER_COMMANDS.md"),
  );
}

async function writeReleasePackage() {
  const sourcePackage = JSON.parse(
    await readFile(resolve(workspace, "package.json"), "utf8"),
  );
  const sourceLock = JSON.parse(
    await readFile(resolve(workspace, "package-lock.json"), "utf8"),
  );
  const dependencies = {};
  for (const name of Object.keys(sourcePackage.dependencies ?? {}).sort()) {
    const locked = sourceLock.packages?.[`node_modules/${name}`]?.version;
    if (typeof locked !== "string" || locked === "") {
      throw new Error(`LOCKED_RUNTIME_DEPENDENCY_MISSING:${name}`);
    }
    dependencies[name] = locked;
  }
  const releasePackage = {
    name: sourcePackage.name,
    version: sourcePackage.version,
    private: true,
    type: "module",
    engines: {
      node: ">=24",
    },
    scripts: {
      postinstall: "npm run captcha:setup",
      "captcha:setup": "node scripts/setup-captcha-runtime.mjs",
      start: "node dist/scripts/cita.js",
      "status:live": "node dist/scripts/inspect-live-status.js",
      "network:setup": "node dist/scripts/configure-network-mode.js",
      "debug:on": "node dist/scripts/configure-debug-mode.js --on",
      "debug:off": "node dist/scripts/configure-debug-mode.js --off",
      "debug:status": "node dist/scripts/configure-debug-mode.js --status",
      "cancel:execute":
        "node dist/scripts/execute-cancellation.js",
    },
    dependencies,
    ...(sourcePackage.overrides === undefined
      ? {}
      : { overrides: sourcePackage.overrides }),
  };
  await writeJson(join(releaseDirectory, "package.json"), releasePackage);
}

async function installProductionNodeDependencies() {
  const npmCli = resolve(
    dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  const environment = {
    ...process.env,
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
  };
  await run(process.execPath, [
    npmCli,
    "install",
    "--package-lock-only",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ], {
    cwd: releaseDirectory,
    env: environment,
  });
  await run(process.execPath, [
    npmCli,
    "ci",
    "--omit=dev",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ], {
    cwd: releaseDirectory,
    env: environment,
  });
  await pruneNodeBuildFiles(join(releaseDirectory, "node_modules"));

  for (const forbidden of ["tsx", "typescript", "vitest", "@playwright/test"]) {
    if (await exists(join(releaseDirectory, "node_modules", forbidden))) {
      throw new Error(`DEVELOPMENT_DEPENDENCY_PACKAGED:${forbidden}`);
    }
  }
  if (!await exists(join(
    releaseDirectory,
    "node_modules",
    "@napi-rs",
    "canvas",
  ))) {
    throw new Error("PDF_CANVAS_RUNTIME_MISSING");
  }
  if (!await exists(join(
    releaseDirectory,
    "node_modules",
    "playwright",
    "package.json",
  ))) {
    throw new Error("PLAYWRIGHT_RUNTIME_MISSING");
  }
  if (await hasBrowserArtifact(join(releaseDirectory, "node_modules"))) {
    throw new Error("BUNDLED_BROWSER_DETECTED");
  }
}

async function pruneNodeBuildFiles(nodeModules) {
  const filesToRemove = [];
  await walk(nodeModules, async (path, entry) => {
    if (entry.isDirectory()) {
      return true;
    }
    if (
      entry.name.endsWith(".map") ||
      entry.name.endsWith(".d.ts") ||
      entry.name.endsWith(".d.ts.map")
    ) {
      filesToRemove.push(path);
    }
    return true;
  });
  for (const path of filesToRemove) {
    await rm(path, { force: true });
  }
}

async function buildPythonRuntime() {
  if (process.platform !== "win32") {
    throw new Error("LITE_PACKAGE_REQUIRES_WINDOWS");
  }
  const runtimeModelRoot = join(
    runtimeRoot,
    "tools",
    "captcha-model",
  );
  const virtualEnvironment = join(runtimeModelRoot, ".venv");
  const sitePackages = join(
    virtualEnvironment,
    "Lib",
    "site-packages",
  );
  const pythonEnvironment = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PYTHONUTF8: "1",
  };
  await run("py", [
    "-3.11",
    "-m",
    "venv",
    "--without-pip",
    virtualEnvironment,
  ], {
    cwd: workspace,
    env: pythonEnvironment,
  });
  await run("py", [
    "-3.11",
    "-m",
    "pip",
    "install",
    "--no-cache-dir",
    "--no-compile",
    "--only-binary=:all:",
    "--target",
    sitePackages,
    "-r",
    join(runtimeModelRoot, "requirements.txt"),
  ], {
    cwd: workspace,
    env: pythonEnvironment,
  });
  await prunePythonBuildFiles(sitePackages);

  const python = join(virtualEnvironment, "Scripts", "python.exe");
  await run(python, [
    "-I",
    "-B",
    "-c",
    [
      "import flatbuffers",
      "import numpy",
      "import onnxruntime",
      "import packaging",
      "import PIL",
      "import google.protobuf",
    ].join(";"),
  ], {
    cwd: runtimeModelRoot,
    env: pythonEnvironment,
  });
}

async function prunePythonBuildFiles(sitePackages) {
  const directoriesToRemove = [];
  const filesToRemove = [];
  await walk(sitePackages, async (path, entry) => {
    if (entry.isDirectory()) {
      if (
        entry.name === "__pycache__" ||
        entry.name === "tests" ||
        entry.name === "test"
      ) {
        directoriesToRemove.push(path);
        return false;
      }
      return true;
    }
    if (entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) {
      filesToRemove.push(path);
    }
    return true;
  });
  for (const path of directoriesToRemove.sort(
    (left, right) => right.length - left.length,
  )) {
    await rm(path, { recursive: true, force: true });
  }
  for (const path of filesToRemove) {
    await rm(path, { force: true });
  }
}

async function verifyModelAssets() {
  const runtimeModelRoot = join(
    runtimeRoot,
    "tools",
    "captcha-model",
  );
  const manifest = JSON.parse(
    await readFile(join(runtimeModelRoot, "model", "manifest.json"), "utf8"),
  );
  for (const item of [manifest.model, manifest.charset]) {
    if (
      typeof item?.file !== "string" ||
      typeof item?.sha256 !== "string"
    ) {
      throw new Error("MODEL_MANIFEST_INVALID");
    }
    const path = join(runtimeModelRoot, "model", item.file);
    const info = await stat(path);
    if (
      item.bytes !== undefined &&
      info.size !== item.bytes
    ) {
      throw new Error(`MODEL_ASSET_SIZE_MISMATCH:${item.file}`);
    }
    if (await hashFile(path) !== item.sha256) {
      throw new Error(`MODEL_ASSET_HASH_MISMATCH:${item.file}`);
    }
  }
  const charset = JSON.parse(
    await readFile(
      join(runtimeModelRoot, "model", manifest.charset.file),
      "utf8",
    ),
  );
  if (
    !Array.isArray(charset) ||
    charset.length !== manifest.charset.entries
  ) {
    throw new Error("MODEL_CHARSET_LENGTH_MISMATCH");
  }
}

async function verifyCaptchaFixture() {
  const manifest = JSON.parse(
    await readFile(fixtureManifestPath, "utf8"),
  );
  if (
    manifest.schemaVersion !== 1 ||
    !Array.isArray(manifest.samples) ||
    manifest.samples.length === 0
  ) {
    throw new Error("VERIFICATION_FIXTURE_MANIFEST_INVALID");
  }
  const python = join(
    runtimeRoot,
    "tools",
    "captcha-model",
    ".venv",
    "Scripts",
    "python.exe",
  );
  const script = join(
    runtimeRoot,
    "scripts",
    "recognize-verification.py",
  );
  for (const sample of manifest.samples) {
    const fixture = resolve(
      workspace,
      "tests",
      "fixtures",
      "verification",
      sample.file,
    );
    const bytes = await readFile(fixture);
    if (sha256(bytes) !== sample.sha256) {
      throw new Error(`VERIFICATION_FIXTURE_HASH_MISMATCH:${sample.file}`);
    }
    const result = await run(python, [script], {
      cwd: join(runtimeRoot, "tools", "captcha-model"),
      env: {
        ...process.env,
        CAPTCHA_MODEL_EVAL_DIR: "",
        PYTHONDONTWRITEBYTECODE: "1",
      },
      input: bytes,
    });
    if (
      JSON.stringify(JSON.parse(result.stdout.trim())) !==
        JSON.stringify(sample.expected)
    ) {
      throw new Error(`VERIFICATION_FIXTURE_OUTPUT_MISMATCH:${sample.file}`);
    }
  }
}

async function verifyCompiledCaptchaBridge() {
  const manifest = JSON.parse(
    await readFile(fixtureManifestPath, "utf8"),
  );
  const sample = manifest.samples[0];
  const fixture = await readFile(resolve(
    workspace,
    "tests",
    "fixtures",
    "verification",
    sample.file,
  ));
  const modulePath = join(
    runtimeRoot,
    "src",
    "interaction",
    "verification-text-recognizer.js",
  );
  const module = await import(
    `${pathToFileURL(modulePath).href}?package-check=${Date.now()}`
  );
  const previousModelDirectory = process.env.CAPTCHA_MODEL_EVAL_DIR;
  delete process.env.CAPTCHA_MODEL_EVAL_DIR;
  try {
    const result = await module.recognizeVerificationText(fixture, {
      log: () => undefined,
      timeoutMs: 60_000,
    });
    const expected = {
      answer: sample.expected.selected.text,
      confidence: sample.expected.selected.confidence,
      selectedPass: sample.expected.selected_pass,
      raw: sample.expected.raw,
      "stretch_1.15": sample.expected["stretch_1.15"],
      accepted: sample.expected.accepted,
      review: sample.expected.review,
    };
    if (JSON.stringify(result) !== JSON.stringify(expected)) {
      throw new Error("COMPILED_VERIFICATION_BRIDGE_MISMATCH");
    }
  } finally {
    if (previousModelDirectory === undefined) {
      delete process.env.CAPTCHA_MODEL_EVAL_DIR;
    } else {
      process.env.CAPTCHA_MODEL_EVAL_DIR = previousModelDirectory;
    }
  }
}

async function verifyMenu() {
  const npmCli = resolve(
    dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  const isolationRoot = await mkdtemp(
    join(tmpdir(), "cita-lite-menu-check-"),
  );
  try {
    for (const directory of [
      "appdata",
      "home",
      "localappdata",
      "npm-cache",
      "pip-cache",
      "pycache",
      "temp",
    ]) {
      await mkdir(join(isolationRoot, directory), { recursive: true });
    }
    const result = await run(process.execPath, [
      npmCli,
      "start",
    ], {
      cwd: releaseDirectory,
      env: isolatedRuntimeEnvironment(isolationRoot),
      input: Buffer.from("0\n", "utf8"),
    });
    const expected = [
      "=== Cita Huellas 中文入口 ===",
      "1. 开始运行",
      "2. 查看状态",
      "3. 集中设置",
      "4. 取消预约",
      "0. 退出",
      "已退出。",
    ];
    if (!expected.every((value) => result.stdout.includes(value))) {
      throw new Error("PACKAGED_CHINESE_MENU_MISMATCH");
    }
  } finally {
    requireSafeTemporaryDirectory(
      isolationRoot,
      "cita-lite-menu-check-",
    );
    await rm(isolationRoot, { recursive: true, force: true });
  }
}

async function verifyReleaseContents() {
  const paths = (await listFiles(releaseDirectory))
    .map((path) => relative(releaseDirectory, path).replaceAll("\\", "/"));
  const forbiddenPrefixes = [
    "tests/",
    "coverage/",
    "reports/",
    "tmp/",
    "test-results/",
    ".mypy_cache/",
    ".ruff_cache/",
    ".playwright-mcp/",
    ".agents/",
    ".codex/",
    "prototypes/",
    ".git/",
  ];
  const forbiddenNames = [
    ".env",
    "applicant.local.json",
    "network.local.json",
    "verification.local.json",
    "proxies.local.txt",
    "state.sqlite",
  ];
  const violation = paths.find((path) =>
    forbiddenPrefixes.some((prefix) => path.startsWith(prefix)) ||
    forbiddenNames.includes(basename(path).toLocaleLowerCase("en")) ||
    /(?:^|\/)__pycache__(?:\/|$)/i.test(path) ||
    hasBrowserArtifactPath(path) ||
    /\.(?:pyc|pyo|sqlite|sqlite3|db|key)$/i.test(path)
  );
  if (violation !== undefined) {
    throw new Error(`FORBIDDEN_RELEASE_FILE:${violation}`);
  }
  if (
    paths.some((path) => path.endsWith(".ts") || path.endsWith(".map"))
  ) {
    throw new Error("SOURCE_OR_SOURCE_MAP_PACKAGED");
  }
}

async function hasBrowserArtifact(root) {
  let found = false;
  await walk(root, async (path, entry) => {
    if (hasBrowserArtifactPath(relative(root, path).replaceAll("\\", "/"))) {
      found = true;
      return false;
    }
    return entry.isDirectory();
  });
  return found;
}

function hasBrowserArtifactPath(path) {
  return /(?:^|\/)(?:\.local-browsers|ms-playwright|chromium-[^/]+|chrome-headless-shell-[^/]+|chrome-(?:win|linux|mac)[^/]*)(?:\/|$)/i
    .test(path);
}

async function createArchive() {
  const archiveFileName = basename(archivePath);
  await run("tar.exe", [
    "-a",
    "-c",
    "-f",
    archiveFileName,
    releaseName,
  ], {
    cwd: outputRoot,
  });
  const listing = await run("tar.exe", ["-tf", archiveFileName], {
    cwd: outputRoot,
  });
  if (!listing.stdout.includes(`${releaseName}/package.json`)) {
    throw new Error("ARCHIVE_VERIFICATION_FAILED");
  }
}

async function createFileManifest(root, excludedRelativePaths) {
  const excluded = new Set(excludedRelativePaths);
  const files = await listFiles(root);
  const rows = [];
  for (const path of files) {
    const relativePath = relative(root, path).replaceAll("\\", "/");
    if (excluded.has(relativePath)) continue;
    const information = await stat(path);
    rows.push({
      path: relativePath,
      bytes: information.size,
      sha256: await hashFile(path),
    });
  }
  return rows.sort((left, right) => left.path.localeCompare(right.path, "en"));
}

async function listFiles(root) {
  const files = [];
  await walk(root, async (path, entry) => {
    if (entry.isFile()) files.push(path);
    return true;
  });
  return files;
}

async function walk(root, visit) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    const descend = await visit(path, entry);
    if (entry.isDirectory() && descend !== false) {
      await walk(path, visit);
    }
  }
}

async function measureTree(root) {
  const files = await listFiles(root);
  let bytes = 0;
  for (const path of files) bytes += (await stat(path)).size;
  return {
    path: root,
    files: files.length,
    bytes,
    mib: roundMiB(bytes),
  };
}

async function hashFile(path) {
  return sha256(await readFile(path));
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function roundMiB(bytes) {
  return Math.round(bytes / (1024 * 1024) * 1000) / 1000;
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function requireSafeGeneratedPath(path, parent, expectedBaseName) {
  const resolvedPath = resolve(path);
  const resolvedParent = resolve(parent);
  const fromParent = relative(resolvedParent, resolvedPath);
  if (
    basename(resolvedPath) !== expectedBaseName ||
    fromParent === "" ||
    isAbsolute(fromParent) ||
    fromParent.startsWith("..")
  ) {
    throw new Error(`UNSAFE_GENERATED_PATH:${resolvedPath}`);
  }
}

function requireSafeTemporaryDirectory(path, expectedPrefix) {
  const resolvedPath = resolve(path);
  const resolvedTemporaryRoot = resolve(tmpdir());
  if (
    dirname(resolvedPath) !== resolvedTemporaryRoot ||
    !basename(resolvedPath).startsWith(expectedPrefix)
  ) {
    throw new Error(`UNSAFE_TEMPORARY_PATH:${resolvedPath}`);
  }
}

function isolatedRuntimeEnvironment(root) {
  const environment = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !/^(?:BOOKING|CAPTCHA|CITA|DISCORD|LIVE)(?:_|$)/i.test(name)
    ) {
      environment[name] = value;
    }
  }
  return {
    ...environment,
    APPDATA: join(root, "appdata"),
    HOME: join(root, "home"),
    LOCALAPPDATA: join(root, "localappdata"),
    USERPROFILE: join(root, "home"),
    TEMP: join(root, "temp"),
    TMP: join(root, "temp"),
    npm_config_cache: join(root, "npm-cache"),
    PIP_CACHE_DIR: join(root, "pip-cache"),
    PYTHONPYCACHEPREFIX: join(root, "pycache"),
  };
}

function run(command, arguments_, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, arguments_, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      const result = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (code === 0) {
        resolvePromise(result);
        return;
      }
      rejectPromise(new Error(
        [
          `COMMAND_FAILED:${command}`,
          `code=${String(code)}`,
          `signal=${String(signal)}`,
          result.stderr.trim().slice(-4_000),
        ].filter((value) => value !== "").join("\n"),
      ));
    });
    if (options.input === undefined) child.stdin.end();
    else child.stdin.end(options.input);
  });
}
