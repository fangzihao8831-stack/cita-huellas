import { relative } from "node:path";

import {
  readDebugModeSettings,
  setDebugModeEnabled,
  type DebugModeSettings,
} from "../src/observability/debug-mode.js";

type Action = "ON" | "OFF" | "STATUS";

const workspaceRoot = process.cwd();
const arguments_ = parseArguments(process.argv.slice(2));
const settings = await applyAction(workspaceRoot, arguments_.action);

console.log("旧 verification 命令已统一到 Debug 模式。");
console.log(`Debug 模式：${settings.enabled ? "已开启" : "已关闭"}`);
console.log(`配置：${relative(workspaceRoot, "debug.local.json")}`);

async function applyAction(
  root: string,
  action: Action,
): Promise<DebugModeSettings> {
  if (action === "STATUS") return readDebugModeSettings(root);
  return setDebugModeEnabled(root, action === "ON");
}

function parseArguments(values: readonly string[]): {
  readonly action: Action;
} {
  let action: Action | null = null;
  for (const value of values) {
    if (value === "--on") {
      action = selectAction(action, "ON");
    } else if (value === "--off") {
      action = selectAction(action, "OFF");
    } else if (value === "--status") {
      action = selectAction(action, "STATUS");
    } else {
      throw new Error("UNKNOWN_ARGUMENT");
    }
  }
  if (action === null) throw new Error("VERIFICATION_STORAGE_ACTION_REQUIRED");
  return { action };
}

function selectAction(
  current: Action | null,
  next: Action,
): Action {
  if (current !== null) throw new Error("DUPLICATE_VERIFICATION_STORAGE_ACTION");
  return next;
}
