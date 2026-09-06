import { describe, expect, it } from "vitest";

import {
  existingCommandOutputPolicy,
  resolveExistingCommandInvocation,
} from "../../src/cli/local-command-execution.js";

describe("unified start command execution", () => {
  it("runs the batch execution layer directly on Windows without recursing through npm start", () => {
    const invocation = resolveExistingCommandInvocation("start", [], {
      platform: "win32",
      cwd: "C:\\workspace",
      comSpec: "C:\\Windows\\System32\\cmd.exe",
    });

    expect(invocation.executable).toBe(process.execPath);
    expect(invocation.arguments.join(" ")).toContain("run-live-batch.ts");
    expect(invocation.arguments.join(" ")).not.toContain("npm run start");
  });

  it("runs non-start menu actions directly through Node", () => {
    expect(resolveExistingCommandInvocation(
      "network:setup",
      ["--mode=smart-auto"],
      { platform: "linux", cwd: "/workspace" },
    )).toEqual({
      executable: process.execPath,
      arguments: [
        "--import",
        "tsx",
        "--import",
        expect.stringContaining("command-shutdown.ts"),
        expect.stringContaining("configure-network-mode.ts"),
        "--mode=smart-auto",
      ],
    });
  });

  it("runs every packaged menu action with compiled JavaScript and no npm or tsx", () => {
    const options = {
      platform: "win32" as const,
      cwd: "C:\\release",
      runtimeDirectory: "C:\\release\\dist\\scripts",
      nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
    };

    expect(resolveExistingCommandInvocation("start", [], options)).toEqual({
      executable: "C:\\Program Files\\nodejs\\node.exe",
      arguments: [
        "--import",
        expect.stringContaining("command-shutdown.js"),
        "C:\\release\\dist\\scripts\\run-live-batch.js",
      ],
    });
    expect(resolveExistingCommandInvocation(
      "network:setup",
      ["--mode=smart-auto"],
      options,
    )).toEqual({
      executable: "C:\\Program Files\\nodejs\\node.exe",
      arguments: [
        "--import",
        expect.stringContaining("command-shutdown.js"),
        "C:\\release\\dist\\scripts\\configure-network-mode.js",
        "--mode=smart-auto",
      ],
    });
    expect(resolveExistingCommandInvocation(
      "debug:off",
      [],
      options,
    )).toEqual({
      executable: "C:\\Program Files\\nodejs\\node.exe",
      arguments: [
        "--import",
        expect.stringContaining("command-shutdown.js"),
        "C:\\release\\dist\\scripts\\configure-debug-mode.js",
        "--off",
      ],
    });
  });

  it("forwards batch progress and failures for the start action", () => {
    expect(existingCommandOutputPolicy("start")).toEqual({
      stdout: "FORWARD",
      stderr: "FORWARD",
    });
    expect(existingCommandOutputPolicy("status:live")).toEqual({
      stdout: "CAPTURE",
      stderr: "DISCARD",
    });
    expect(existingCommandOutputPolicy("cancel:execute")).toEqual({
      stdout: "FORWARD",
      stderr: "FORWARD",
    });
    expect(existingCommandOutputPolicy("debug:status")).toEqual({
      stdout: "FORWARD",
      stderr: "DISCARD",
    });
  });
});
