import { describe, expect, it, vi } from "vitest";

import { prepareLiveProxyEnvironment } from "../../src/network/index.js";

describe("authenticated SOCKS5 browser bridge", () => {
  it("leaves HTTP proxy settings unchanged", async () => {
    const anonymizeProxy = vi.fn(async () => "http://127.0.0.1:30001");
    const prepared = await prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "http://fixture-user:fixture-pass@127.0.0.1:8080/",
      HTTPS_PROXY: "http://fixture-user:fixture-pass@127.0.0.1:8080/",
    }, { anonymizeProxy, closeAnonymizedProxy: vi.fn() });

    expect(anonymizeProxy).not.toHaveBeenCalled();
    expect(prepared.environment.CITA_PROXY_URL).toContain(":8080/");
    await prepared.close();
  });

  it("exposes an authenticated SOCKS5 proxy as a temporary local HTTP proxy", async () => {
    const upstream = "socks5://fixture-user:fixture-pass@127.0.0.1:1080";
    const closeAnonymizedProxy = vi.fn(async () => true);
    const prepared = await prepareLiveProxyEnvironment({
      CITA_PROXY_URL: upstream,
      CITA_REQUIRE_PROXY: "1",
      ALL_PROXY: upstream,
      HTTP_PROXY: upstream,
      HTTPS_PROXY: upstream,
      NO_PROXY: "",
    }, {
      anonymizeProxy: vi.fn(async () => "http://127.0.0.1:30001"),
      closeAnonymizedProxy,
    });

    expect(prepared.environment.CITA_PROXY_URL).toBe("http://127.0.0.1:30001");
    expect(prepared.environment.ALL_PROXY).toBe("http://127.0.0.1:30001");
    expect(prepared.environment.HTTPS_PROXY).toBe("http://127.0.0.1:30001");
    expect(prepared.environment.CITA_REQUIRE_PROXY).toBe("1");
    expect(JSON.stringify(prepared)).not.toContain("fixture-pass");

    await prepared.close();
    await prepared.close();
    expect(closeAnonymizedProxy).toHaveBeenCalledTimes(1);
    expect(closeAnonymizedProxy).toHaveBeenCalledWith(
      "http://127.0.0.1:30001",
      true,
    );
  });

  it("fails with a bounded error code instead of exposing upstream credentials", async () => {
    const error = await prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "socks5://fixture-user:private-secret@127.0.0.1:1080",
    }, {
      anonymizeProxy: vi.fn(async () => {
        throw new Error("private-secret failed");
      }),
      closeAnonymizedProxy: vi.fn(),
    }).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("SOCKS5_BRIDGE_START_FAILED");
  });

  it("rejects an authenticated SOCKS5 proxy without an explicit usable port", async () => {
    const anonymizeProxy = vi.fn(async () => "http://127.0.0.1:30001");
    await expect(prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "socks5://fixture-user:fixture-pass@localhost",
    }, { anonymizeProxy })).rejects.toThrow("LIVE_PROXY_CONFIGURATION_INVALID");
    expect(anonymizeProxy).not.toHaveBeenCalled();
  });
});
