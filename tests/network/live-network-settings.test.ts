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

  it("keeps persistent-profile settings while migrating a legacy network file", async () => {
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
      "--mode=direct-only",
      "--config=network.local.json",
    ], { cwd: temporaryWorkspace });

    const migrated = JSON.parse(await readFile(
      join(temporaryWorkspace, "network.local.json"),
      "utf8",
    )) as Record<string, unknown>;
    expect(migrated).toMatchObject({
      persistentProfiles: false,
      maxPersistentProfiles: 1_000,
      onExitIpChange: "stop",
    });
  });

  it("keeps persistent-profile settings while migrating inline proxy metadata", async () => {
    const temporaryWorkspace = await mkdtemp(join(tmpdir(), "cita-network-"));
    directories.push(temporaryWorkspace);
    await writeFile(
      join(temporaryWorkspace, "network.local.json"),
      JSON.stringify({
        networkMode: "direct-only",
        proxyType: "http",
        proxies: [],
        persistentProfiles: false,
        maxPersistentProfiles: 1_000,
        onExitIpChange: "stop",
      }),
    );

    await execFile(process.execPath, [
      tsxCli,
      configureNetworkMode,
      "--mode=direct-only",
      "--config=network.local.json",
    ], { cwd: temporaryWorkspace });

    const migrated = JSON.parse(await readFile(
      join(temporaryWorkspace, "network.local.json"),
      "utf8",
    )) as Record<string, unknown>;
    expect(migrated).toMatchObject({
      persistentProfiles: false,
      maxPersistentProfiles: 1_000,
      onExitIpChange: "stop",
    });
  });
});
