import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";

import {
  DEFAULT_LIVE_NETWORK_SETTINGS,
  formatLiveProxyType,
  liveNetworkModeUsesProxy,
  parseLiveNetworkSettings,
  parseLiveNetworkMode,
  parseLiveProxyType,
  serializeLiveNetworkSettings,
  type LiveNetworkSettings,
  type LiveNetworkMode,
  type LiveProxyType,
} from "../src/network/index.js";

interface Choice {
  readonly key: string;
  readonly mode: LiveNetworkMode;
  readonly label: string;
  readonly description: string;
}

const choices: readonly Choice[] = [
  {
    key: "1",
    mode: "SMART_AUTO",
    label: "智能自动（推荐）",
    description: "正式运行把本机和代理都加入线路池，按 worker 随机独占分配。",
  },
  {
    key: "2",
    mode: "SMART_PROXY",
    label: "智能只用代理",
    description: "不使用本机 IP；正式运行只从代理线路池随机独占分配。",
  },
  {
    key: "3",
    mode: "DIRECT_ONLY",
    label: "只用本机网络",
    description: "完全不走代理。",
  },
  {
    key: "4",
    mode: "DIRECT_THEN_PROXY",
    label: "普通顺序模式",
    description: "保留旧模式名称；正式运行同样把本机和代理加入线路池。",
  },
  {
    key: "5",
    mode: "PROXY_ONLY",
    label: "普通只用代理",
    description: "保留旧模式名称；正式运行只使用代理线路池。",
  },
];

const workspace = process.cwd();
const arguments_ = parseArguments(process.argv.slice(2));
const mode = arguments_.mode ?? await askForMode();
const configPath = workspacePath(arguments_.configFile);
const existing = await loadExistingSettings(configPath);
const proxyType = arguments_.proxyType ?? (
  arguments_.mode === null && liveNetworkModeUsesProxy(mode)
    ? await askForProxyType()
    : existing.proxyType
);
const settings: LiveNetworkSettings = Object.freeze({
  ...existing,
  networkMode: mode,
  proxyType,
  persistentProfiles: arguments_.persistentProfiles ?? existing.persistentProfiles,
  maxPersistentProfiles:
    arguments_.maxPersistentProfiles ?? existing.maxPersistentProfiles,
  onExitIpChange: arguments_.onExitIpChange ?? existing.onExitIpChange,
});
const contents = `${JSON.stringify(serializeLiveNetworkSettings(settings), null, 2)}\n`;

await mkdir(dirname(configPath), { recursive: true });
const temporaryPath = `${configPath}.${process.pid}.tmp`;
await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
try {
  await rename(temporaryPath, configPath);
} catch (error) {
  if (!isNodeError(error) || !["EEXIST", "EPERM"].includes(error.code ?? "")) throw error;
  await rm(configPath, { force: true });
  await rename(temporaryPath, configPath);
} finally {
  await rm(temporaryPath, { force: true }).catch(() => undefined);
}

const selected = choices.find((choice) => choice.mode === mode)!;
const proxyCount = settings.proxyFile === null
  ? 0
  : (await readProxyEntries(workspacePath(settings.proxyFile))).length;
console.log(`已保存：${relative(workspace, configPath)}`);
console.log(`当前模式：${selected.label}`);
console.log(`代理文件：${settings.proxyFile ?? "未使用"}（${proxyCount} 条）`);

console.log(`代理类型：${formatLiveProxyType(settings.proxyType).toUpperCase()}`);

async function askForMode(): Promise<LiveNetworkMode> {
  if (!input.isTTY || !output.isTTY) throw new Error("NETWORK_MODE_REQUIRED");
  console.log("\n请选择网络运行方式：\n");
  for (const choice of choices) {
    console.log(`${choice.key}. ${choice.label}`);
    console.log(`   ${choice.description}`);
  }
  const prompt = createInterface({ input, output });
  try {
    while (true) {
      const answer = (await prompt.question("\n输入数字（直接回车选 1）：")).trim() || "1";
      const selected = choices.find(({ key }) => key === answer);
      if (selected) return selected.mode;
      console.log("请输入 1 到 5。");
    }
  } finally {
    prompt.close();
  }
}

async function askForProxyType(): Promise<LiveProxyType> {
  if (!input.isTTY || !output.isTTY) throw new Error("PROXY_TYPE_REQUIRED");
  const prompt = createInterface({ input, output });
  try {
    while (true) {
      console.log("\n请选择代理类型：\n1. HTTP/HTTPS\n2. SOCKS5");
      const answer = (await prompt.question("\n输入数字（直接回车选 1）：")).trim() || "1";
      if (answer === "1") return "HTTP";
      if (answer === "2") return "SOCKS5";
      console.log("请输入 1 或 2。");
    }
  } finally {
    prompt.close();
  }
}

function parseArguments(values: readonly string[]): {
  readonly mode: LiveNetworkMode | null;
  readonly proxyType: LiveProxyType | null;
  readonly persistentProfiles: boolean | null;
  readonly maxPersistentProfiles: number | null;
  readonly onExitIpChange: LiveNetworkSettings["onExitIpChange"] | null;
  readonly configFile: string;
} {
  let mode: LiveNetworkMode | null = null;
  let proxyType: LiveProxyType | null = null;
  let persistentProfiles: boolean | null = null;
  let maxPersistentProfiles: number | null = null;
  let onExitIpChange: LiveNetworkSettings["onExitIpChange"] | null = null;
  let configFile = "network.local.json";
  for (const value of values) {
    if (value.startsWith("--mode=")) {
      if (mode !== null) throw new Error("DUPLICATE_NETWORK_MODE");
      mode = parseLiveNetworkMode(value.slice("--mode=".length));
    } else if (value.startsWith("--proxy-type=")) {
      if (proxyType !== null) throw new Error("DUPLICATE_PROXY_TYPE");
      proxyType = parseLiveProxyType(value.slice("--proxy-type=".length));
    } else if (value.startsWith("--persistent-profiles=")) {
      if (persistentProfiles !== null) throw new Error("DUPLICATE_PERSISTENT_PROFILES");
      persistentProfiles = parsePersistentProfiles(
        value.slice("--persistent-profiles=".length),
      );
    } else if (value.startsWith("--max-persistent-profiles=")) {
      if (maxPersistentProfiles !== null) throw new Error("DUPLICATE_MAX_PERSISTENT_PROFILES");
      maxPersistentProfiles = parseMaxPersistentProfiles(
        value.slice("--max-persistent-profiles=".length),
      );
    } else if (value.startsWith("--on-exit-ip-change=")) {
      if (onExitIpChange !== null) throw new Error("DUPLICATE_ON_EXIT_IP_CHANGE");
      onExitIpChange = parseOnExitIpChange(
        value.slice("--on-exit-ip-change=".length),
      );
    } else if (value.startsWith("--config=")) {
      const candidate = value.slice("--config=".length).trim();
      if (!candidate) throw new Error("INVALID_NETWORK_CONFIG_FILE");
      configFile = candidate;
    } else {
      throw new Error("UNKNOWN_ARGUMENT");
    }
  }
  return {
    mode,
    proxyType,
    persistentProfiles,
    maxPersistentProfiles,
    onExitIpChange,
    configFile,
  };
}

function parsePersistentProfiles(value: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("INVALID_PERSISTENT_PROFILES");
}

function parseMaxPersistentProfiles(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error("INVALID_MAX_PERSISTENT_PROFILES");
  const maximum = Number(value);
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 1_000) {
    throw new Error("INVALID_MAX_PERSISTENT_PROFILES");
  }
  return maximum;
}

function parseOnExitIpChange(
  value: string,
): LiveNetworkSettings["onExitIpChange"] {
  if (value === "switch-profile" || value === "stop") return value;
  throw new Error("INVALID_ON_EXIT_IP_CHANGE");
}

function workspacePath(value: string): string {
  const path = resolve(workspace, value);
  const fromWorkspace = relative(workspace, path);
  if (isAbsolute(fromWorkspace) || fromWorkspace.startsWith("..")) {
    throw new Error("NETWORK_CONFIG_OUTSIDE_WORKSPACE");
  }
  return path;
}

async function loadExistingSettings(path: string): Promise<LiveNetworkSettings> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return DEFAULT_LIVE_NETWORK_SETTINGS;
    }
    throw error;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "proxies" in value
  ) return migrateInlineProxies(value as Record<string, unknown>);
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    [
      "provinces",
      "preflightTimeoutSeconds",
      "preflightConcurrency",
      "routeCheckTimeoutSeconds",
      "routeCheckAttempts",
      "errorWaitSeconds",
      "maxWatchHours",
    ].some((key) => key in value)
  ) {
    const record = value as Record<string, unknown>;
    return parseLiveNetworkSettings({
      networkMode: record.networkMode,
      proxyType: record.proxyType,
      proxyFile: record.proxyFile,
      persistentProfiles: record.persistentProfiles,
      maxPersistentProfiles: record.maxPersistentProfiles,
      onExitIpChange: record.onExitIpChange,
    });
  }
  return parseLiveNetworkSettings(value);
}

async function migrateInlineProxies(
  value: Readonly<Record<string, unknown>>,
): Promise<LiveNetworkSettings> {
  if (
    !Array.isArray(value.proxies) ||
    value.proxies.length > 20 ||
    value.proxies.some((entry) =>
      typeof entry !== "string" ||
      entry.trim().length === 0 ||
      /[\r\n\0]/.test(entry)
    )
  ) throw new Error("INVALID_NETWORK_CONFIG");
  const proxies = value.proxies.map((entry) => (entry as string).trim());
  const proxyFile = "proxies.local.txt";
  await writeProxyEntries(workspacePath(proxyFile), proxies);
  return parseLiveNetworkSettings({
    networkMode: value.networkMode,
    proxyType: value.proxyType,
    proxyFile,
    persistentProfiles: value.persistentProfiles,
    maxPersistentProfiles: value.maxPersistentProfiles,
    onExitIpChange: value.onExitIpChange,
  });
}

async function writeProxyEntries(path: string, proxies: readonly string[]): Promise<void> {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  const contents = proxies.length === 0 ? "" : `${proxies.join("\n")}\n`;
  await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(temporaryPath, path);
  } catch (error) {
    if (!isNodeError(error) || !["EEXIST", "EPERM"].includes(error.code ?? "")) throw error;
    await rm(path, { force: true });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

async function readProxyEntries(path: string): Promise<string[]> {
  try {
    return (await readFile(path, "utf8"))
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return [];
    throw error;
  }
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error;
}
