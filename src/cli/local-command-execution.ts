import { join } from "node:path";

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
    : command.startsWith("debug:") || command.startsWith("verification:")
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
        join(options.runtimeDirectory, compiled.script),
        ...compiled.arguments,
        ...commandArguments,
      ],
    };
  }

  const directBatch = command === "start";
  if (options.platform === "win32") {
    return {
      executable: options.comSpec ?? "cmd.exe",
      arguments: directBatch
        ? [
            "/d",
            "/s",
            "/c",
            join("node_modules", ".bin", "tsx.cmd"),
            join("scripts", "run-live-batch.ts"),
          ]
        : [
            "/d",
            "/s",
            "/c",
            "npm",
            "run",
            command,
            ...(commandArguments.length === 0
              ? []
              : ["--", ...commandArguments]),
          ],
    };
  }
  return {
    executable: directBatch
      ? join(options.cwd, "node_modules", ".bin", "tsx")
      : "npm",
    arguments: directBatch
      ? [join("scripts", "run-live-batch.ts")]
      : [
          "run",
          command,
          ...(commandArguments.length === 0
            ? []
            : ["--", ...commandArguments]),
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
    case "verification:on":
      return {
        script: "configure-debug-mode.js",
        arguments: ["--on"],
      };
    case "debug:off":
    case "verification:off":
      return {
        script: "configure-debug-mode.js",
        arguments: ["--off"],
      };
    case "debug:status":
    case "verification:status":
      return {
        script: "configure-debug-mode.js",
        arguments: ["--status"],
      };
    case "cancel:execute":
      return { script: "execute-cancellation.js", arguments: [] };
  }
}
