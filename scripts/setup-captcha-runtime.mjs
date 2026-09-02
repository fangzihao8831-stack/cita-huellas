import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE_QUERY = [
  "-I",
  "-c",
  "import importlib.metadata as m,json; print(json.dumps({n:m.version(n) for n in ['Pillow','onnxruntime','numpy','flatbuffers','packaging','protobuf']}))",
];

export async function setupCaptchaRuntime(options = {}) {
  const root = resolve(options.root ?? dirname(dirname(fileURLToPath(import.meta.url))));
  const layout = resolveCaptchaLayout(root);
  const rootKey = createHash("sha256").update(root.toLowerCase()).digest("hex").slice(0, 16);
  const lockFile = options.lockFile ?? join(tmpdir(), `cita-huellas-captcha-${rootKey}.lock.json`);
  const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  acquireSetupLock(lockFile, lockToken, options.isProcessAlive ?? isProcessAlive);
  try {
    return await setupCaptchaRuntimeLocked({ ...options, root, ...layout });
  } finally {
    releaseSetupLock(lockFile, lockToken);
  }
}

function resolveCaptchaLayout(root) {
  const candidates = [
    {
      modelDir: join(root, "tools", "captcha-model"),
      fixtureDir: join(root, "tests", "fixtures", "verification"),
      recognizerFile: join(root, "scripts", "recognize-verification.py"),
    },
    {
      modelDir: join(root, "dist", "tools", "captcha-model"),
      fixtureDir: join(root, "dist", "tests", "fixtures", "verification"),
      recognizerFile: join(root, "dist", "scripts", "recognize-verification.py"),
    },
  ];
  const layout = candidates.find((candidate) =>
    existsSync(join(candidate.modelDir, "requirements.txt")) &&
    existsSync(join(candidate.modelDir, "model", "manifest.json")) &&
    existsSync(join(candidate.fixtureDir, "manifest.json")) &&
    existsSync(candidate.recognizerFile)
  );
  if (!layout) {
    throw new Error("验证码运行环境资源不完整，请确认模型、标注样本和识别脚本已安装。");
  }
  return layout;
}

function acquireSetupLock(lockFile, token, checkProcess) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(
        lockFile,
        JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }),
        { encoding: "utf8", flag: "wx" },
      );
      return;
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "EEXIST") throw error;
      let owner;
      try {
        owner = JSON.parse(readFileSync(lockFile, "utf8"));
      } catch {
        owner = null;
      }
      if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && checkProcess(owner.pid)) {
        throw new Error("另一个验证码环境安装正在运行，请等待它结束后重试。");
      }
      rmSync(lockFile, { force: true });
    }
  }
  throw new Error("无法取得验证码环境安装锁，请稍后重试。");
}

function releaseSetupLock(lockFile, token) {
  try {
    const owner = JSON.parse(readFileSync(lockFile, "utf8"));
    if (owner.token === token) rmSync(lockFile, { force: true });
  } catch {
    // A missing or replaced lock is not owned by this process and must be left alone.
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && error.code === "EPERM");
  }
}

async function setupCaptchaRuntimeLocked(options) {
  const root = options.root;
  const modelDir = options.modelDir;
  const fixtureDir = options.fixtureDir;
  const recognizerFile = options.recognizerFile;
  const platform = options.platform ?? process.platform;
  const run = options.run ?? runCommand;
  const rename = options.rename ?? renameSync;
  const finalVenv = join(modelDir, ".venv");

  if (await runtimeIsHealthy({
    root,
    modelDir,
    fixtureDir,
    recognizerFile,
    venv: finalVenv,
    run,
  })) {
    console.log("[captcha:setup] 验证码运行环境已就绪，无需重复安装。");
    return { status: "ready", rebuilt: false };
  }
  if (platform !== "win32") {
    throw new Error("验证码运行环境自动安装目前仅支持 Windows。");
  }

  const launcher = await run("py", ["-3.11", "--version"], { cwd: root });
  const launcherVersion = `${launcher.stdout}\n${launcher.stderr}`.trim();
  if (launcher.status !== 0 || !/^Python 3\.11\.\d+(?:\s|$)/.test(launcherVersion)) {
    throw new Error(
      "需要 Python 3.11。请先安装 Python 3.11，并确认命令 py -3.11 --version 可用。",
    );
  }

  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const temporaryVenv = join(modelDir, `.venv.setup-${suffix}`);
  const backupVenv = join(modelDir, `.venv.backup-${suffix}`);
  try {
    ensureOk(
      await run("py", ["-3.11", "-m", "venv", temporaryVenv], { cwd: root }),
      "创建 Python 3.11 虚拟环境失败",
    );
    const temporaryPython = pythonPath(temporaryVenv);
    ensureOk(
      await run(
        temporaryPython,
        ["-I", "-m", "pip", "install", "--disable-pip-version-check", "-r", join(modelDir, "requirements.txt")],
        { cwd: root },
      ),
      "安装验证码依赖失败",
    );
    if (!(await runtimeIsHealthy({
      root,
      modelDir,
      fixtureDir,
      recognizerFile,
      venv: temporaryVenv,
      run,
    }))) {
      throw new Error("新建的验证码运行环境未通过模型和样本验证");
    }

    let oldRuntimeBackedUp = false;
    if (existsSync(finalVenv)) {
      rename(finalVenv, backupVenv);
      oldRuntimeBackedUp = true;
    }
    try {
      rename(temporaryVenv, finalVenv);
    } catch (error) {
      if (oldRuntimeBackedUp && !existsSync(finalVenv)) {
        try {
          rename(backupVenv, finalVenv);
          oldRuntimeBackedUp = false;
        } catch (rollbackError) {
          throw new Error(
            `替换失败，旧环境保留在 ${backupVenv}；自动恢复也失败：${errorMessage(rollbackError)}`,
          );
        }
      }
      throw error;
    }
    if (oldRuntimeBackedUp) {
      try {
        rmSync(backupVenv, { recursive: true, force: true });
      } catch (cleanupError) {
        console.warn(`[captcha:setup] 新环境已启用，但旧环境清理失败：${errorMessage(cleanupError)}`);
      }
    }
    console.log("[captcha:setup] 验证码运行环境安装并验证完成。");
    return { status: "ready", rebuilt: true };
  } catch (error) {
    throw new Error(`验证码运行环境安装失败：${errorMessage(error)}`);
  } finally {
    rmSync(temporaryVenv, { recursive: true, force: true });
  }
}

async function runtimeIsHealthy({
  root,
  modelDir,
  fixtureDir,
  recognizerFile,
  venv,
  run,
}) {
  const python = pythonPath(venv);
  if (!existsSync(python)) return false;
  try {
    const version = await run(python, ["--version"], { cwd: root });
    if (version.status !== 0 || !/^Python 3\.11\.\d+(?:\s|$)/.test(`${version.stdout}\n${version.stderr}`.trim())) {
      return false;
    }
    const requirements = parseRequirements(join(modelDir, "requirements.txt"));
    const packages = await run(python, PACKAGE_QUERY, { cwd: root });
    if (packages.status !== 0) return false;
    const installed = JSON.parse(packages.stdout);
    if (Object.entries(requirements).some(([name, expected]) => installed[name] !== expected)) return false;

    verifyModelArtifacts(modelDir);
    const sampleManifest = JSON.parse(readFileSync(join(fixtureDir, "manifest.json"), "utf8"));
    const sample = sampleManifest.samples?.[0];
    if (!sample || sha256(join(fixtureDir, sample.file)) !== sample.sha256) return false;
    const recognition = await run(
      python,
      ["-I", "-B", recognizerFile],
      {
        cwd: modelDir,
        env: {
          ...process.env,
          CAPTCHA_MODEL_EVAL_DIR: modelDir,
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
        },
        input: readFileSync(join(fixtureDir, sample.file)),
      },
    );
    return recognition.status === 0 && deepEqualJson(recognition.stdout, sample.expected);
  } catch {
    return false;
  }
}

function verifyModelArtifacts(modelDir) {
  const manifest = JSON.parse(readFileSync(join(modelDir, "model", "manifest.json"), "utf8"));
  for (const key of ["model", "charset"]) {
    const record = manifest[key];
    if (!record || typeof record.file !== "string" || !Number.isSafeInteger(record.bytes) || typeof record.sha256 !== "string") {
      throw new Error(`模型清单中的 ${key} 记录不完整`);
    }
    const file = join(modelDir, "model", record.file);
    if (statSync(file).size !== record.bytes || sha256(file) !== record.sha256) {
      throw new Error(`${key} 文件与模型清单不一致`);
    }
  }
}

function parseRequirements(path) {
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, version, extra] = line.split("==");
        if (!name || !version || extra !== undefined) throw new Error("requirements.txt 必须锁定精确版本");
        return [name, version];
      }),
  );
}

function pythonPath(venv) {
  return join(venv, "Scripts", "python.exe");
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function deepEqualJson(raw, expected) {
  try {
    return JSON.stringify(JSON.parse(raw)) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

function ensureOk(result, message) {
  if (result.status !== 0) throw new Error(`${message}${result.stderr.trim() ? `：${result.stderr.trim()}` : ""}`);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function runCommand(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.error.message };
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  setupCaptchaRuntime().catch((error) => {
    console.error(`[captcha:setup] ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
