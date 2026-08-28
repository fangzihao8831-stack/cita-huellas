import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
  parseLiveNetworkSettings,
  serializeLiveNetworkSettings,
} from "../../src/network/index.js";

const execFile = promisify(execFileCallback);
const workspace = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const tsxCli = join(workspace, "node_modules", "tsx", "dist", "cli.mjs");
const configureNetworkMode = join(workspace, "scripts", "configure-network-mode.ts");

describe("single-file live network settings", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true })
    ));
  });
  it("loads network and worker settings", () => {
    const settings = parseLiveNetworkSettings({
      _说明: "fixture",
      networkMode: "smart-proxy",
      proxyType: "socks5",
      proxyFile: "proxies.local.txt",
      threads: 3,
      routeCooldownSeconds: 300,
      cycleDelaySeconds: 300,
    });
    expect(settings.networkMode).toBe("SMART_PROXY");
    expect(settings.proxyType).toBe("SOCKS5");
    expect(settings.proxyFile).toBe("proxies.local.txt");
    expect(settings.threads).toBe(3);
    expect(settings.routeCooldownSeconds).toBe(300);
    expect(settings.persistentProfiles).toBe(true);
    expect(settings.maxPersistentProfiles).toBe(25);
    expect(settings.onExitIpChange).toBe("switch-profile");
  });

  it("writes a human-readable round-trippable file", () => {
    const initial = parseLiveNetworkSettings({
      networkMode: "smart-auto",
      proxyFile: "proxies.local.txt",
    });
    const serialized = serializeLiveNetworkSettings(initial);
    expect(serialized._说明).toContain("threads");
    expect(parseLiveNetworkSettings(serialized)).toEqual(initial);
    expect(initial.routeCooldownSeconds).toBe(300);
    expect(initial.proxyType).toBe("HTTP");
    expect(initial.persistentProfiles).toBe(true);
    expect(initial.maxPersistentProfiles).toBe(25);
    expect(initial.onExitIpChange).toBe("switch-profile");
    expect(parseLiveNetworkSettings({
      networkMode: "direct-only",
      routeCooldownSeconds: 600,
    }).routeCooldownSeconds).toBe(600);
  });

  it("rejects unknown, unsafe, or out-of-range values", () => {
    expect(() => parseLiveNetworkSettings({ unknown: true }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ proxyFile: "a\nb" }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ maxWatchHours: 24 }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ threads: 0 }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ proxyType: "automatic" }))
      .toThrow("INVALID_NETWORK_CONFIG");
  });

  it("accepts the persistent-profile policy boundaries and round-trips them", () => {
    const initial = parseLiveNetworkSettings({
      persistentProfiles: false,
      maxPersistentProfiles: 1_000,
      onExitIpChange: "stop",
    });

    expect(initial).toMatchObject({
      persistentProfiles: false,
      maxPersistentProfiles: 1_000,
      onExitIpChange: "stop",
    });
    expect(serializeLiveNetworkSettings(initial)).toMatchObject({
      persistentProfiles: false,
      maxPersistentProfiles: 1_000,
      onExitIpChange: "stop",
    });
    expect(parseLiveNetworkSettings(serializeLiveNetworkSettings(initial)))
      .toEqual(initial);
    expect(parseLiveNetworkSettings({ maxPersistentProfiles: 1 })
      .maxPersistentProfiles).toBe(1);
    expect(() => parseLiveNetworkSettings({ persistentProfiles: "true" }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ maxPersistentProfiles: 0 }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ maxPersistentProfiles: 1_001 }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ onExitIpChange: "continue" }))
      .toThrow("INVALID_NETWORK_CONFIG");
  });

  it("统一设置脚本迁移旧网络值并只修改指定字段", async () => {
    const temporaryWorkspace = await mkdtemp(join(tmpdir(), "cita-network-"));
    directories.push(temporaryWorkspace);
    await writeFile(
      join(temporaryWorkspace, "network.local.json"),
      JSON.stringify({
        networkMode: "direct-only",
        proxyType: "http",
        proxyFile: null,
        provinces: [],
        persistentProfiles: false,
        maxPersistentProfiles: 1_000,
        onExitIpChange: "stop",
      }),
    );

    await execFile(process.execPath, [
      tsxCli,
      configureNetworkMode,
      "--set=profiles.maxProfiles",
      "--value=1000",
    ], { cwd: temporaryWorkspace });

    const migrated = JSON.parse(await readFile(
      join(temporaryWorkspace, "settings.local.json"),
      "utf8",
    )) as Record<string, unknown>;
    expect(migrated).toMatchObject({
      profiles: { enabled: { value: false }, maxProfiles: { value: 1_000 } },
      network: { mode: { value: "direct-only" } },
    });
  });

  it("统一设置脚本拒绝无效值且不破坏原文件", async () => {
    const temporaryWorkspace = await mkdtemp(join(tmpdir(), "cita-network-"));
    directories.push(temporaryWorkspace);
    await execFile(process.execPath, [
      tsxCli,
      configureNetworkMode,
      "--set=debug",
      "--value=true",
    ], { cwd: temporaryWorkspace });
    const path = join(temporaryWorkspace, "settings.local.json");
    const before = await readFile(path, "utf8");
    await expect(execFile(process.execPath, [tsxCli, configureNetworkMode, "--set=debug", "--value=PRIVATE_INVALID_VALUE"], { cwd: temporaryWorkspace })).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(before);
    expect(before).not.toContain("PRIVATE_INVALID_VALUE");
  });

  it("秘密字段拒绝命令行明文，只接受环境变量来源且错误不回显秘密", async () => {
    const temporaryWorkspace = await mkdtemp(join(tmpdir(), "cita-network-"));
    directories.push(temporaryWorkspace);
    const secret = "https://discord.com/api/webhooks/123/PRIVATE_COMMAND_LINE_SECRET";
    await expect(execFile(process.execPath, [
      tsxCli, configureNetworkMode, "--set=discordWebhook", `--value=${secret}`,
    ], { cwd: temporaryWorkspace })).rejects.toMatchObject({
      stderr: expect.not.stringContaining(secret),
      stdout: expect.not.stringContaining(secret),
    });
  });
});
