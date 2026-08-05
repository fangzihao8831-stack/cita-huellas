import { describe, expect, it } from "vitest";

import { resolveLiveBrowserLaunchOptions } from "../../src/app/live-browser.js";

const WEBRTC_PROXY_ONLY_POLICY =
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";

describe("live Chrome network isolation", () => {
  it("blocks WebRTC from using non-proxied UDP on every live route", () => {
    const direct = resolveLiveBrowserLaunchOptions({ CITA_FORCE_DIRECT: "1" });
    const proxy = resolveLiveBrowserLaunchOptions({
      CITA_PROXY_URL: "http://127.0.0.1:30001",
      CITA_REQUIRE_PROXY: "1",
    });

    expect(direct.args).toContain(WEBRTC_PROXY_ONLY_POLICY);
    expect(proxy.args).toContain(WEBRTC_PROXY_ONLY_POLICY);
  });
});
