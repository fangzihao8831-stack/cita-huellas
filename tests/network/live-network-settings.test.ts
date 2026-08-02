import { describe, expect, it } from "vitest";

import {
  parseLiveNetworkSettings,
  serializeLiveNetworkSettings,
} from "../../src/network/index.js";

describe("single-file live network settings", () => {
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
});
