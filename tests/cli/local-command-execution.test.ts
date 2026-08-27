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

    expect(invocation.executable).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(invocation.arguments.join(" ")).toContain("run-live-batch.ts");
    expect(invocation.arguments.join(" ")).not.toContain("npm run start");
  });

  it("keeps non-start menu actions on their existing npm commands", () => {
    expect(resolveExistingCommandInvocation(
      "network:setup",
      ["--mode=smart-auto"],
      { platform: "linux", cwd: "/workspace" },
    )).toEqual({
      executable: "npm",
      arguments: [
        "run",
        "network:setup",
        "--",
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
        "C:\\release\\dist\\scripts\\configure-debug-mode.js",
        "--off",
      ],
    });
  });

  it("keeps old verification commands as aliases for the unified debug mode", () => {
    const options = {
      platform: "win32" as const,
      cwd: "C:\\release",
      runtimeDirectory: "C:\\release\\dist\\scripts",
      nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
    };

    expect(resolveExistingCommandInvocation(
      "verification:on",
      [],
      options,
    )).toEqual({
      executable: "C:\\Program Files\\nodejs\\node.exe",
      arguments: [
        "C:\\release\\dist\\scripts\\configure-debug-mode.js",
        "--on",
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
    expect(existingCommandOutputPolicy("verification:status")).toEqual({
      stdout: "FORWARD",
      stderr: "DISCARD",
    });
  });
});
