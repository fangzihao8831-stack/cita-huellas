import { spawn } from "node:child_process";
import { dirname, extname } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { superviseChildShutdown } from "../src/cli/child-shutdown.js";
import { prepareAdsPowerReuseStartup } from "../src/cli/adspower-reuse-startup.js";

import {
  runChineseCli,
  type ExistingCommand,
} from "../src/cli/chinese-entry.js";
import { loadLocalConfigurationSummary } from "../src/cli/local-configuration-summary.js";
import {
  existingCommandOutputPolicy,
  resolveExistingCommandInvocation,
} from "../src/cli/local-command-execution.js";

const currentScriptPath = fileURLToPath(import.meta.url);
const compiledRuntimeDirectory = extname(currentScriptPath) === ".js"
  ? dirname(currentScriptPath)
  : null;
const prompt = createInterface({ input: stdin, output: stdout });
const shutdown = new AbortController();
const stop = () => {
  if (shutdown.signal.aborted) return;
  console.log("Stopping workers and closing browsers…");
  shutdown.abort();
  prompt.close();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
prompt.on("SIGINT", stop);

try {
  await runChineseCli({
    ask: (question) => {
      shutdown.signal.throwIfAborted();
      return prompt.question(question, { signal: shutdown.signal });
    },
    write: (message) => { if (!shutdown.signal.aborted) console.log(message); },
    execute: runExistingCommand,
    loadConfigurationSummary: () =>
      loadLocalConfigurationSummary(process.cwd()),
  });
} catch {
  if (!shutdown.signal.aborted) {
    console.error("程序运行失败，请检查配置后重试。");
    process.exitCode = 1;
  }
} finally {
  prompt.close();
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  prompt.off("SIGINT", stop);
}

async function runExistingCommand(
  command: ExistingCommand,
  commandArguments: readonly string[] = [],
  environment?: Readonly<Record<string, string>>,
): Promise<void> {
  shutdown.signal.throwIfAborted();
  try {
    await prepareAdsPowerReuseStartup({
      command, platform: process.platform, scriptDirectory: dirname(currentScriptPath),
      signal: shutdown.signal,
    });
  } catch (error) {
    if (!shutdown.signal.aborted && error instanceof Error) console.error(error.message);
    throw error;
  }
  const invocation = resolveExistingCommandInvocation(
    command,
    commandArguments,
    {
      platform: process.platform,
      cwd: process.cwd(),
      ...(process.env.ComSpec === undefined
        ? {}
        : { comSpec: process.env.ComSpec }),
      ...(compiledRuntimeDirectory === null
        ? {}
        : {
            runtimeDirectory: compiledRuntimeDirectory,
            nodeExecutable: process.execPath,
          }),
    },
  );
  const outputPolicy = existingCommandOutputPolicy(command);
  // Keep reading terminal input so raw-mode Ctrl+C reaches readline's SIGINT.
  {
    let statusOutput = "";
    await new Promise<void>((resolve, reject) => {
      const child = spawn(invocation.executable, invocation.arguments, {
        cwd: process.cwd(),
        env: { ...process.env, ...environment, CITA_MANAGED_CHILD: "1" },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      });
      superviseChildShutdown(child, shutdown.signal);
      child.stdout!.on("data", (chunk: Buffer) => {
        if (outputPolicy.stdout === "FORWARD") {
          stdout.write(chunk);
        } else if (
          outputPolicy.stdout === "CAPTURE" &&
          statusOutput.length < 65_536
        ) {
          statusOutput += chunk.toString("utf8");
        }
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        if (outputPolicy.stderr === "FORWARD") {
          process.stderr.write(chunk);
        }
      });
      child.once("error", () => reject(new Error("COMMAND_START_FAILED")));
      child.once("close", (code, signal) => {
        if (code === 0) {
          resolve();
          return;
        }
        reject(new Error(
          signal === null
            ? `COMMAND_EXIT_${code ?? "UNKNOWN"}`
            : "COMMAND_STOPPED",
        ));
      });
    });
    shutdown.signal.throwIfAborted();
    if (command === "status:live") {
      printSafeStatus(statusOutput);
    } else {
      console.log("命令已执行完成。");
    }
  }
}

function printSafeStatus(output: string): void {
  const status = lastJsonObject(output);
  if (status === null) {
    console.log("状态已读取，未找到可显示的汇总信息。");
    return;
  }
  console.log("当前状态：");
  console.log(`- 申请数量：${safeCount(status.applicantCount)}`);
  console.log(`- 等待运行：${safeCount(status.enabledCount)}`);
  console.log(`- 已停用：${safeCount(status.disabledCount)}`);
}

function lastJsonObject(value: string): Readonly<Record<string, unknown>> | null {
  const lines = value.split(/\r?\n/).reverse();
  for (const line of lines) {
    const candidate = line.trim();
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) return parsed as Readonly<Record<string, unknown>>;
    } catch {
      continue;
    }
  }
  return null;
}

function safeCount(value: unknown): string {
  return typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0
    ? String(value)
    : "未知";
}
