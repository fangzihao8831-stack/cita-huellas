import { relative } from "node:path";

import {
  VerificationStorage,
  type VerificationStorageSettings,
} from "../src/interaction/verification-storage.js";

type Action = "ON" | "OFF" | "STATUS";

const workspaceRoot = process.cwd();
const arguments_ = parseArguments(process.argv.slice(2));
const storage = new VerificationStorage({ workspaceRoot });
const settings = await applyAction(storage, arguments_);

console.log(`verification 临时保存：${settings.enabled ? "已开启" : "已关闭"}`);
console.log(`目录：${settings.directory}`);
console.log(`配置：${relative(workspaceRoot, "verification.local.json")}`);

async function applyAction(
  target: VerificationStorage,
  input: {
    readonly action: Action;
    readonly directory?: string;
  },
): Promise<VerificationStorageSettings> {
  if (input.action === "STATUS") return target.settings();
  return target.setEnabled(
    input.action === "ON",
    input.directory,
  );
}

function parseArguments(values: readonly string[]): {
  readonly action: Action;
  readonly directory?: string;
} {
  let action: Action | null = null;
  let directory: string | undefined;
  for (const value of values) {
    if (value === "--on") {
      action = selectAction(action, "ON");
    } else if (value === "--off") {
      action = selectAction(action, "OFF");
    } else if (value === "--status") {
      action = selectAction(action, "STATUS");
    } else if (value.startsWith("--directory=")) {
      const candidate = value.slice("--directory=".length).trim();
      if (!candidate) throw new Error("VERIFICATION_DIRECTORY_REQUIRED");
      directory = candidate;
    } else {
      throw new Error("UNKNOWN_ARGUMENT");
    }
  }
  if (action === null) throw new Error("VERIFICATION_STORAGE_ACTION_REQUIRED");
  if (action !== "ON" && directory !== undefined) {
    throw new Error("VERIFICATION_DIRECTORY_ONLY_ALLOWED_WITH_ON");
  }
  return {
    action,
    ...(directory === undefined ? {} : { directory }),
  };
}

function selectAction(
  current: Action | null,
  next: Action,
): Action {
  if (current !== null) throw new Error("DUPLICATE_VERIFICATION_STORAGE_ACTION");
  return next;
}
