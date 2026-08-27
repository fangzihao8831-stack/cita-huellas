import { relative, resolve } from "node:path";

import {
  readDebugModeSettings,
  setDebugModeEnabled,
  type DebugModeSettings,
} from "../src/observability/debug-mode.js";

type Action = "ON" | "OFF" | "STATUS";

const workspaceRoot = resolve(process.cwd());
const action = parseAction(process.argv.slice(2));
const settings = await applyAction(workspaceRoot, action);

console.log(`Debug 模式：${settings.enabled ? "已开启" : "已关闭"}`);
console.log(`配置：${relative(workspaceRoot, resolve(workspaceRoot, "debug.local.json"))}`);

async function applyAction(
  root: string,
  action: Action,
): Promise<DebugModeSettings> {
  if (action === "STATUS") return readDebugModeSettings(root);
  return setDebugModeEnabled(root, action === "ON");
}

function parseAction(values: readonly string[]): Action {
  if (values.length !== 1) throw new Error("DEBUG_MODE_ACTION_REQUIRED");
  switch (values[0]) {
    case "--on":
      return "ON";
    case "--off":
      return "OFF";
    case "--status":
      return "STATUS";
    default:
      throw new Error("UNKNOWN_DEBUG_MODE_ARGUMENT");
  }
}
