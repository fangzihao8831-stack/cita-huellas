import { readFile } from "node:fs/promises";
import type { LaunchOptions } from "playwright";

import { ICPPLUS_ENTRY_URL } from "../browser/public-entry.js";
import {
  isFixtureSource,
  MAX_TIMER_DELAY_MS,
  MINIMUM_PUBLIC_DELAY_MS,
  validScoutSource,
} from "./source-policy.js";

export interface ScoutCliConfiguration {
  headed: boolean;
  sourceUrl: string;
  outputDirectory: string;
  delayMs: number;
  timeoutMs: number;
  proxyFile?: string;
  proxyIndex: number;
  startWithProxy: boolean;
  rotateProxyOnRateLimit: boolean;
  resumeFrom?: string;
  maxProvinces?: number;
}

function numericArgument(
  name: string,
  raw: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (!raw.trim()) throw new Error(`INVALID_${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`INVALID_${name}`);
  }
  return value;
}

export function parseScoutArguments(arguments_: string[]): ScoutCliConfiguration {
  const configuration: ScoutCliConfiguration = {
    headed: false,
    sourceUrl: ICPPLUS_ENTRY_URL,
    outputDirectory: "reports/provinces",
    delayMs: 5_000,
    timeoutMs: 30_000,
    proxyIndex: 0,
    startWithProxy: false,
    rotateProxyOnRateLimit: false,
  };

  for (const argument of arguments_) {
    if (argument === "--headed") {
      configuration.headed = true;
      continue;
    }
    if (argument === "--start-with-proxy") {
      configuration.startWithProxy = true;
      continue;
    }
    if (argument === "--rotate-proxy-on-rate-limit") {
      configuration.rotateProxyOnRateLimit = true;
      continue;
    }
    const separator = argument.indexOf("=");
    if (separator < 0) throw new Error("UNKNOWN_SCOUT_ARGUMENT");
    const name = argument.slice(0, separator);
    const value = argument.slice(separator + 1);
    if (name === "--url") configuration.sourceUrl = value;
    else if (name === "--output-dir") configuration.outputDirectory = value;
    else if (name === "--delay-ms") {
      configuration.delayMs = numericArgument("DELAY_MS", value, 1_000, MAX_TIMER_DELAY_MS);
    } else if (name === "--timeout-ms") {
      configuration.timeoutMs = numericArgument("TIMEOUT_MS", value, 1_000, MAX_TIMER_DELAY_MS);
    } else if (name === "--proxy-file") configuration.proxyFile = value;
    else if (name === "--proxy-index") configuration.proxyIndex = numericArgument("PROXY_INDEX", value, 0);
    else if (name === "--resume-from") configuration.resumeFrom = value;
    else if (name === "--max-provinces") {
      const maximum = numericArgument("MAX_PROVINCES", value, 1);
      if (maximum > 52) throw new Error("INVALID_MAX_PROVINCES");
      configuration.maxProvinces = maximum;
    }
    else throw new Error("UNKNOWN_SCOUT_ARGUMENT");
  }

  const source = validScoutSource(configuration.sourceUrl);
  if (source === undefined) throw new Error("INVALID_SOURCE_URL");
  if (!isFixtureSource(source) && configuration.delayMs < MINIMUM_PUBLIC_DELAY_MS) {
    throw new Error("PUBLIC_DELAY_TOO_LOW");
  }
  if (!configuration.outputDirectory.trim()) throw new Error("INVALID_OUTPUT_DIRECTORY");
  if (configuration.proxyFile !== undefined && !configuration.proxyFile.trim()) {
    throw new Error("INVALID_PROXY_FILE");
  }
  if (configuration.rotateProxyOnRateLimit && configuration.proxyFile === undefined) {
    throw new Error("PROXY_FILE_REQUIRED_FOR_RATE_LIMIT_ROTATION");
  }
  if (configuration.rotateProxyOnRateLimit && !isFixtureSource(source)) {
    throw new Error("RATE_LIMIT_PROXY_ROTATION_REQUIRES_FIXTURE_URL");
  }
  if (configuration.resumeFrom !== undefined && !configuration.resumeFrom.trim()) {
    throw new Error("INVALID_RESUME_REPORT_PATH");
  }
  return configuration;
}

function parseProxyEntry(entry: string): LaunchOptions["proxy"] {
  const input = /^[a-z][a-z\d+.-]*:\/\//i.test(entry)
    ? entry
    : `http://${entry}`;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("INVALID_PROXY_CONFIGURATION");
  }
  const authority = input.slice(input.indexOf("://") + 3).split(/[/?#]/, 1)[0]!;
  const hostAndPort = authority.slice(authority.lastIndexOf("@") + 1);
  const portMatch = hostAndPort.startsWith("[")
    ? hostAndPort.match(/^\[[^\]]+\]:(\d+)$/)
    : hostAndPort.match(/:(\d+)$/);
  const port = url.port || portMatch?.[1] || "";
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || !port) {
    throw new Error("INVALID_PROXY_CONFIGURATION");
  }

  return {
    server: `${url.protocol}//${url.hostname}:${port}`,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  };
}

export async function loadProxyEntries(proxyFile: string): Promise<string[]> {
  const entries = (await readFile(proxyFile, "utf8"))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (entries.length === 0) throw new Error("PROXY_FILE_EMPTY");
  return entries;
}

export async function loadProxyAtIndex(
  proxyFile: string,
  proxyIndex: number,
): Promise<LaunchOptions["proxy"]> {
  const entries = await loadProxyEntries(proxyFile);
  if (!Number.isInteger(proxyIndex) || proxyIndex < 0 || proxyIndex >= entries.length) {
    throw new Error("PROXY_INDEX_OUT_OF_RANGE");
  }
  return parseProxyEntry(entries[proxyIndex]!);
}

export async function loadSingleProxy(proxyFile: string): Promise<LaunchOptions["proxy"]> {
  const entries = await loadProxyEntries(proxyFile);
  if (entries.length !== 1) throw new Error("PROXY_FILE_MUST_CONTAIN_EXACTLY_ONE_PROXY");
  return parseProxyEntry(entries[0]!);
}
