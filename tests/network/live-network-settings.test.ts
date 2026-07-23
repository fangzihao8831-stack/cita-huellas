import { describe, expect, it } from "vitest";

import {
  parseLiveNetworkSettings,
  serializeLiveNetworkSettings,
} from "../../src/network/index.js";

describe("single-file live network settings", () => {
  it("loads only the two user-facing network settings", () => {
    const settings = parseLiveNetworkSettings({
      _说明: "fixture",
      networkMode: "smart-proxy",
      proxyFile: "proxies.local.txt",
    });
    expect(settings.networkMode).toBe("SMART_PROXY");
    expect(settings.proxyFile).toBe("proxies.local.txt");
  });

  it("writes a human-readable round-trippable file", () => {
    const initial = parseLiveNetworkSettings({
      networkMode: "smart-auto",
      proxyFile: "proxies.local.txt",
    });
    const serialized = serializeLiveNetworkSettings(initial);
    expect(serialized._说明).toContain("省份自动读取");
    expect(parseLiveNetworkSettings(serialized)).toEqual(initial);
  });

  it("rejects unknown, unsafe, or out-of-range values", () => {
    expect(() => parseLiveNetworkSettings({ unknown: true }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ proxyFile: "a\nb" }))
      .toThrow("INVALID_NETWORK_CONFIG");
    expect(() => parseLiveNetworkSettings({ maxWatchHours: 24 }))
      .toThrow("INVALID_NETWORK_CONFIG");
  });
});
