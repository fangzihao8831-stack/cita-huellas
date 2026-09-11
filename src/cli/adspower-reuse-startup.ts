import type { ExistingCommand } from "./chinese-entry.js";

interface StartupOptions {
  readonly command: ExistingCommand;
  readonly platform: NodeJS.Platform;
  readonly scriptDirectory: string;
  readonly signal: AbortSignal;
  readonly run?: (executable: string, args: readonly string[], signal: AbortSignal) => Promise<{ stdout: string; stderr: string }>;
}

export async function prepareAdsPowerReuseStartup(options: StartupOptions): Promise<void> {
  options.signal.throwIfAborted();
  // Every live attempt currently uses AdsPower. Network mode is independent
  // (DIRECT/PROXY), and configuration/status menu actions need no browser.
  if (options.command !== "start" || options.platform !== "win32") return;
  try {
    const result = await (options.run ?? runLauncher)("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
      win32.join(options.scriptDirectory, "start-adspower-reuse.ps1"),
    ], options.signal);
    options.signal.throwIfAborted();
    if (!result.stdout.split(/\r?\n/).includes("ADSPOWER_REUSE_BRIDGE_READY")) {
      throw new Error("ADSPOWER_REUSE_NOT_READY");
    }
  } catch (error) {
    options.signal.throwIfAborted();
    const stderr = typeof error === "object" && error !== null && "stderr" in error &&
      typeof error.stderr === "string" ? error.stderr : "";
    if (stderr.includes("ADSPOWER_REUSE_RESTART_REQUIRED")) {
      throw new Error("请先关闭正在运行的 Profile，并退出 AdsPower（包括托盘），然后重新选择开始。程序不会强制关闭它。");
    }
    throw new Error("AdsPower 复用通道准备失败，请确认客户端已安装并能正常登录，然后重新选择开始。");
  }
}

async function runLauncher(executable: string, args: readonly string[], signal: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return promisify(execFile)(executable, [...args], {
    windowsHide: true, signal, timeout: 105_000, maxBuffer: 16_384,
    encoding: "utf8",
  });
}
import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";
