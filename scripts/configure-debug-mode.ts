import { relative, resolve } from "node:path";

import {
  loadUnifiedSettings,
  writeUnifiedSettings,
  type UnifiedSettingsSnapshot,
} from "../src/config/unified-settings.js";
import { SETTINGS_FILE_NAME } from "../src/config/unified-settings-definitions.js";

type Action = "ON" | "OFF" | "STATUS";

const workspaceRoot = resolve(process.cwd());
const action = parseAction(process.argv.slice(2));
const settings = await applyAction(workspaceRoot, action);

console.log(`Debug 模式：${settings.enabled ? "已开启" : "已关闭"}`);
console.log(`配置：${relative(workspaceRoot, resolve(workspaceRoot, SETTINGS_FILE_NAME))}`);

async function applyAction(
  root: string,
  action: Action,
): Promise<Readonly<{ enabled: boolean }>> {
  const current = await loadUnifiedSettings(root);
  if (action === "STATUS") return Object.freeze({ enabled: current.debug });
  const next: UnifiedSettingsSnapshot = {
    ...current,
    debug: action === "ON",
  };
  await writeUnifiedSettings(root, next);
  return Object.freeze({ enabled: next.debug });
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
