import { describe, expect, it } from "vitest";

import {
  parseLiveNetworkSettings,
  serializeLiveNetworkSettings,
} from "../../src/network/index.js";

describe("single-file live network settings", () => {
  it("loads network and worker settings without the removed proxy/profile switches", () => {
    const settings = parseLiveNetworkSettings({
      _说明: "fixture",
      networkMode: "smart-proxy",
      proxyFile: "proxies.local.txt",
      threads: 3,
      routeCooldownSeconds: 300,
      cycleDelaySeconds: 300,
    });

    expect(settings).toEqual({
      networkMode: "SMART_PROXY",
      proxyFile: "proxies.local.txt",
      threads: 3,
      routeCooldownSeconds: 300,
      cycleDelaySeconds: 300,
    });
    expect(settings).not.toHaveProperty("proxyType");
    expect(settings).not.toHaveProperty("persistentProfiles");
    expect(settings).not.toHaveProperty("maxPersistentProfiles");
    expect(settings).not.toHaveProperty("onExitIpChange");
  });

  it("writes a human-readable round-trippable file with no legacy switches", () => {
    const initial = parseLiveNetworkSettings({
      networkMode: "smart-auto",
      proxyFile: "proxies.local.txt",
    });
    const serialized = serializeLiveNetworkSettings(initial);

    expect(serialized._说明).toContain("threads");
    expect(parseLiveNetworkSettings(serialized)).toEqual(initial);
    expect(initial.routeCooldownSeconds).toBe(300);
    expect(initial.cycleDelaySeconds).toBe(300);
    expect(serialized).not.toHaveProperty("proxyType");
    expect(serialized).not.toHaveProperty("persistentProfiles");
    expect(serialized).not.toHaveProperty("maxPersistentProfiles");
    expect(serialized).not.toHaveProperty("onExitIpChange");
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
    expect(() => parseLiveNetworkSettings({ persistentProfiles: true }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ maxPersistentProfiles: 1 }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ onExitIpChange: "stop" }))
      .toThrow("INVALID_NETWORK_CONFIG");
  });

  it("keeps all existing network modes available", () => {
    for (const networkMode of [
      "direct-only",
      "direct-then-proxy",
      "proxy-only",
      "smart-auto",
      "smart-proxy",
    ]) {
      expect(parseLiveNetworkSettings({ networkMode }).networkMode).toBe(
        networkMode.replaceAll("-", "_").toUpperCase(),
      );
    }
  });
});
