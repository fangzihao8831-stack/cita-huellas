import { join } from "node:path";
import { pathToFileURL } from "node:url";
import "./command-shutdown.js";

import type { ExistingCommand } from "./chinese-entry.js";

export interface ExistingCommandInvocation {
  readonly executable: string;
  readonly arguments: readonly string[];
}

export interface ExistingCommandOutputPolicy {
  readonly stdout: "FORWARD" | "CAPTURE" | "DISCARD";
  readonly stderr: "FORWARD" | "DISCARD";
}

export interface ExistingCommandRuntimeOptions {
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  readonly comSpec?: string;
  readonly runtimeDirectory?: string;
  readonly nodeExecutable?: string;
}

export function existingCommandOutputPolicy(
  command: ExistingCommand,
): ExistingCommandOutputPolicy {
  return command === "start" || command === "cancel:execute"
    ? { stdout: "FORWARD", stderr: "FORWARD" }
    : command === "status:live"
    ? { stdout: "CAPTURE", stderr: "DISCARD" }
    : command.startsWith("debug:")
    ? { stdout: "FORWARD", stderr: "DISCARD" }
    : { stdout: "DISCARD", stderr: "DISCARD" };
}

export function resolveExistingCommandInvocation(
  command: ExistingCommand,
  commandArguments: readonly string[],
  options: ExistingCommandRuntimeOptions,
): ExistingCommandInvocation {
  if (options.runtimeDirectory !== undefined) {
    const executable = options.nodeExecutable?.trim();
    if (executable === undefined || executable === "") {
      throw new Error("COMPILED_NODE_EXECUTABLE_REQUIRED");
    }
    const compiled = compiledCommand(command);
    return {
      executable,
      arguments: [
        "--import",
        pathToFileURL(join(options.runtimeDirectory, "../src/cli/command-shutdown.js")).href,
        join(options.runtimeDirectory, compiled.script),
        ...compiled.arguments,
        ...commandArguments,
      ],
    };
  }

  const compiled = compiledCommand(command);
  return {
    executable: options.nodeExecutable ?? process.execPath,
    arguments: [
      "--import", "tsx",
      "--import", pathToFileURL(join(options.cwd, "src/cli/command-shutdown.ts")).href,
      join(options.cwd, "scripts", compiled.script.replace(/\.js$/, ".ts")),
      ...compiled.arguments,
      ...commandArguments,
    ],
  };
}

function compiledCommand(command: ExistingCommand): {
  readonly script: string;
  readonly arguments: readonly string[];
} {
  switch (command) {
    case "start":
      return { script: "run-live-batch.js", arguments: [] };
    case "status:live":
      return { script: "inspect-live-status.js", arguments: [] };
    case "network:setup":
      return { script: "configure-network-mode.js", arguments: [] };
    case "debug:on":
      return {
        script: "configure-debug-mode.js",
        arguments: ["--on"],
      };
    case "debug:off":
      return {
        script: "configure-debug-mode.js",
        arguments: ["--off"],
      };
    case "debug:status":
      return {
        script: "configure-debug-mode.js",
        arguments: ["--status"],
      };
    case "cancel:execute":
      return { script: "execute-cancellation.js", arguments: [] };
  }
}
