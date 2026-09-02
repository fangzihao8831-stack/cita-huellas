import { describe, expect, it } from "vitest";

import {
  parseAdsPowerProxyUrl,
  toAdsPowerUserProxyConfig,
} from "../../../src/browser/adspower/adspower-proxy-codec.js";

describe("AdsPower proxy codec", () => {
  it("keeps authenticated HTTP fields and decodes credentials once", () => {
    expect(toAdsPowerUserProxyConfig(
      "http://proxy-user:p%2540ss@proxy.example:8080",
    )).toEqual({
      proxy_soft: "other",
      proxy_type: "http",
      proxy_host: "proxy.example",
      proxy_port: "8080",
      proxy_user: "proxy-user",
      proxy_password: "p%40ss",
    });
  });

  it("maps a missing route to the exact no_proxy payload", () => {
    expect(toAdsPowerUserProxyConfig(undefined)).toEqual({ proxy_soft: "no_proxy" });
  });

  it("does not include credentials in invalid proxy errors", () => {
    expect(() => parseAdsPowerProxyUrl("socks5://user:secret@"))
      .toThrow("ADSPOWER_PROXY_INVALID");
  });
});
