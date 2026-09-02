import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The production entry point stays plain ESM so it can run during npm postinstall.
// @ts-expect-error JavaScript setup entry point intentionally has no generated declarations.
import { setupCaptchaRuntime } from "../../scripts/setup-captcha-runtime.mjs";

type CommandResult = { status: number; stdout: string; stderr: string };
type RunCommand = (
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; input?: Buffer },
) => Promise<CommandResult>;

const roots: string[] = [];
const repositoryRoot = resolve(import.meta.dirname, "../..");
const expectedPackages = {
  Pillow: "12.3.0",
  onnxruntime: "1.27.0",
  numpy: "2.4.6",
  flatbuffers: "25.12.19",
  packaging: "26.2",
  protobuf: "7.35.1",
};

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("setupCaptchaRuntime", () => {
  it("skips rebuilding a healthy pinned Python 3.11 runtime", async () => {
    const root = fixtureRepository(true);
    const run = healthyRunner(root);

    const result = await setupCaptchaRuntime({ root, platform: "win32", run });

    expect(result).toEqual({ status: "ready", rebuilt: false });
    expect(run).not.toHaveBeenCalledWith("py", expect.anything(), expect.anything());
  });

  it("uses the dist resource layout when the setup script runs from a lite release", async () => {
    const root = fixtureRepository(true, "dist");
    const run = healthyRunner(root);

    await expect(setupCaptchaRuntime({ root, platform: "win32", run }))
      .resolves.toEqual({ status: "ready", rebuilt: false });

    expect(existsSync(join(root, "tools"))).toBe(false);
    expect(run).not.toHaveBeenCalledWith("py", expect.anything(), expect.anything());
  });

  it("builds and verifies a missing runtime in a sibling temporary directory", async () => {
    const root = fixtureRepository(false);
    const run = healthyRunner(root, { createVenv: true });

    const result = await setupCaptchaRuntime({ root, platform: "win32", run });

    expect(result).toEqual({ status: "ready", rebuilt: true });
    expect(run).toHaveBeenCalledWith(
      "py",
      ["-3.11", "--version"],
      expect.objectContaining({ cwd: root }),
    );
    expect(run).toHaveBeenCalledWith(
      "py",
      ["-3.11", "-m", "venv", expect.stringMatching(/\.venv\.setup-/)],
      expect.objectContaining({ cwd: root }),
    );
    expect(readFileSync(join(root, "tools/captcha-model/.venv/Scripts/python.exe"), "utf8"))
      .toBe("new-runtime");
  });

  it("preserves an existing runtime when replacement verification fails", async () => {
    const root = fixtureRepository(true);
    const python = join(root, "tools/captcha-model/.venv/Scripts/python.exe");
    writeFileSync(python, "old-runtime");
    const run = healthyRunner(root, { createVenv: true, failFixtureForOldRuntime: true, failNewRuntime: true });

    await expect(setupCaptchaRuntime({ root, platform: "win32", run }))
      .rejects.toThrow(/验证码运行环境安装失败/);

    expect(readFileSync(python, "utf8")).toBe("old-runtime");
    expect(readdirSync(join(root, "tools/captcha-model")))
      .not.toEqual(expect.arrayContaining([expect.stringMatching(/^\.venv\.setup-/)]));
  });

  it("rolls the old runtime back when the atomic replacement rename fails", async () => {
    const root = fixtureRepository(true);
    const python = join(root, "tools/captcha-model/.venv/Scripts/python.exe");
    writeFileSync(python, "old-runtime");
    const run = healthyRunner(root, { createVenv: true, failFixtureForOldRuntime: true });
    const rename = vi.fn((source: string, destination: string) => {
      if (source.includes(".venv.setup-") && destination.endsWith(".venv")) {
        throw new Error("simulated rename failure");
      }
      return renameSync(source, destination);
    });

    await expect(setupCaptchaRuntime({ root, platform: "win32", run, rename }))
      .rejects.toThrow(/验证码运行环境安装失败/);

    expect(readFileSync(python, "utf8")).toBe("old-runtime");
    expect(readdirSync(join(root, "tools/captcha-model")))
      .not.toEqual(expect.arrayContaining([expect.stringMatching(/^\.venv\.(?:setup|backup)-/)]));
  });

  it("rejects Python versions other than exactly 3.11 with a clear Chinese error", async () => {
    const root = fixtureRepository(false);
    const run = vi.fn<RunCommand>(async () => ({ status: 0, stdout: "Python 3.12.4\n", stderr: "" }));

    await expect(setupCaptchaRuntime({ root, platform: "win32", run }))
      .rejects.toThrow(/需要 Python 3\.11/);
  });

  it("reclaims a setup lock left by a process that no longer exists", async () => {
    const root = fixtureRepository(true);
    const lock = join(root, ".venv.setup.lock.json");
    writeFileSync(lock, JSON.stringify({ pid: 999_999, token: "stale" }));
    const run = healthyRunner(root);

    await expect(setupCaptchaRuntime({
      root,
      platform: "win32",
      run,
      lockFile: lock,
      isProcessAlive: () => false,
    })).resolves.toEqual({ status: "ready", rebuilt: false });

    expect(readdirSync(root)).not.toContain(".venv.setup.lock.json");
  });
});

function fixtureRepository(withVenv: boolean, layout = ""): string {
  const root = mkdtempSync(join(tmpdir(), "captcha-setup-test-"));
  roots.push(root);
  const assetRoot = layout === "" ? root : join(root, layout);
  for (const relative of [
    "tools/captcha-model/model/common.onnx",
    "tools/captcha-model/model/charset-beta.json",
    "tools/captcha-model/model/manifest.json",
    "tools/captcha-model/requirements.txt",
    "tests/fixtures/verification/3rp8n.png",
    "tests/fixtures/verification/manifest.json",
    "scripts/recognize-verification.py",
  ]) {
    const target = join(assetRoot, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(repositoryRoot, relative)));
  }
  if (withVenv) {
    const python = join(assetRoot, "tools/captcha-model/.venv/Scripts/python.exe");
    mkdirSync(dirname(python), { recursive: true });
    writeFileSync(python, "healthy-runtime");
  }
  return root;
}

function healthyRunner(
  root: string,
  options: { createVenv?: boolean; failFixtureForOldRuntime?: boolean; failNewRuntime?: boolean } = {},
) {
  const run = vi.fn<RunCommand>(async (command, args): Promise<CommandResult> => {
    if (command === "py" && args.join(" ") === "-3.11 --version") {
      return ok("Python 3.11.9\n");
    }
    if (command === "py" && args.slice(0, 3).join(" ") === "-3.11 -m venv") {
      const python = join(args[3]!, "Scripts/python.exe");
      mkdirSync(dirname(python), { recursive: true });
      writeFileSync(python, "new-runtime");
      return ok();
    }
    if (args.join(" ").includes("-m pip install")) return ok();
    if (args.join(" ") === "--version") return ok("Python 3.11.9\n");
    if (args.some((value) => value.includes("importlib.metadata"))) return ok(JSON.stringify(expectedPackages));
    if (args.some((value) => value.endsWith("recognize-verification.py"))) {
      const isNew = command.includes(".venv.setup-");
      const isOld = command.includes(join(".venv", "Scripts"));
      if ((isNew && options.failNewRuntime) || (isOld && options.failFixtureForOldRuntime)) {
        return { status: 2, stdout: "", stderr: "model failed" };
      }
      const fixtureRoot = existsSync(join(root, "tests/fixtures/verification"))
        ? join(root, "tests/fixtures/verification")
        : join(root, "dist/tests/fixtures/verification");
      const manifest = JSON.parse(readFileSync(join(fixtureRoot, "manifest.json"), "utf8"));
      return ok(JSON.stringify(manifest.samples[0].expected));
    }
    return ok();
  });
  return run;
}

function ok(stdout = ""): CommandResult {
  return { status: 0, stdout, stderr: "" };
}
