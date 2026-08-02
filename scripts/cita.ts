import { spawn } from "node:child_process";
import { dirname, extname } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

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

try {
  await runChineseCli({
    ask: (question) => prompt.question(question),
    write: (message) => console.log(message),
    execute: runExistingCommand,
    loadConfigurationSummary: () =>
      loadLocalConfigurationSummary(process.cwd()),
  });
} catch {
  console.error("程序运行失败，请检查配置后重试。");
  process.exitCode = 1;
} finally {
  prompt.close();
}

async function runExistingCommand(
  command: ExistingCommand,
  commandArguments: readonly string[] = [],
  environment?: Readonly<Record<string, string>>,
): Promise<void> {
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
  prompt.pause();
  try {
    let statusOutput = "";
    await new Promise<void>((resolve, reject) => {
      const child = spawn(invocation.executable, invocation.arguments, {
        cwd: process.cwd(),
        env: { ...process.env, ...environment },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stdout.on("data", (chunk: Buffer) => {
        if (outputPolicy.stdout === "FORWARD") {
          stdout.write(chunk);
        } else if (
          outputPolicy.stdout === "CAPTURE" &&
          statusOutput.length < 65_536
        ) {
          statusOutput += chunk.toString("utf8");
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (outputPolicy.stderr === "FORWARD") {
          process.stderr.write(chunk);
        }
      });
      child.once("error", () => reject(new Error("COMMAND_START_FAILED")));
      child.once("exit", (code, signal) => {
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
    if (command === "status:live") {
      printSafeStatus(statusOutput);
    } else {
      console.log("命令已执行完成。");
    }
  } finally {
    prompt.resume();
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
