import { describe, expect, it, vi } from "vitest";

import { prepareLiveProxyEnvironment } from "../../src/network/index.js";

describe("authenticated browser proxy bridge", () => {
  it("exposes an authenticated HTTP proxy without credentials for Chrome", async () => {
    const anonymizeProxy = vi.fn(async () => "http://127.0.0.1:30001");
    const closeAnonymizedProxy = vi.fn(async () => true);
    const prepared = await prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "http://fixture-user:fixture-pass@127.0.0.1:8080/",
      HTTPS_PROXY: "http://fixture-user:fixture-pass@127.0.0.1:8080/",
    }, { anonymizeProxy, closeAnonymizedProxy });

    expect(anonymizeProxy).toHaveBeenCalledWith(
      "http://fixture-user:fixture-pass@127.0.0.1:8080/",
    );
    expect(prepared.environment.CITA_PROXY_URL).toBe("http://127.0.0.1:30001");
    await prepared.close();
    expect(closeAnonymizedProxy).toHaveBeenCalledWith(
      "http://127.0.0.1:30001",
      true,
    );
  });

  it("leaves an unauthenticated HTTP proxy unchanged", async () => {
    const anonymizeProxy = vi.fn(async () => "http://127.0.0.1:30001");
    const prepared = await prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "http://127.0.0.1:8080/",
    }, { anonymizeProxy });

    expect(anonymizeProxy).not.toHaveBeenCalled();
    expect(prepared.environment.CITA_PROXY_URL).toBe("http://127.0.0.1:8080/");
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

  it("requires injected bridge start and close hooks together", async () => {
    const anonymizeProxy = vi.fn(async () => "http://127.0.0.1:30001");
    await expect(prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "http://fixture-user:fixture-pass@127.0.0.1:8080/",
    }, { anonymizeProxy })).rejects.toThrow("PROXY_BRIDGE_DEPENDENCIES_INVALID");
    expect(anonymizeProxy).not.toHaveBeenCalled();
  });

  it("allows a failed HTTP bridge close to be retried", async () => {
    const closeAnonymizedProxy = vi.fn()
      .mockRejectedValueOnce(new Error("temporary close failure"))
      .mockResolvedValueOnce(true);
    const prepared = await prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "http://fixture-user:fixture-pass@127.0.0.1:8080/",
    }, {
      anonymizeProxy: vi.fn(async () => "http://127.0.0.1:30001"),
      closeAnonymizedProxy,
    });

    await expect(prepared.close()).rejects.toThrow("PROXY_BRIDGE_CLOSE_FAILED");
    await expect(prepared.close()).resolves.toBeUndefined();
    expect(closeAnonymizedProxy).toHaveBeenCalledTimes(2);
  });

  it("rejects an authenticated SOCKS5 proxy without an explicit usable port", async () => {
    const anonymizeProxy = vi.fn(async () => "http://127.0.0.1:30001");
    await expect(prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "socks5://fixture-user:fixture-pass@localhost",
    }, { anonymizeProxy })).rejects.toThrow("LIVE_PROXY_CONFIGURATION_INVALID");
    expect(anonymizeProxy).not.toHaveBeenCalled();
  });

  it("allows unauthenticated SOCKS5 and rejects only partial credentials", async () => {
    const anonymizeProxy = vi.fn(async () => "http://127.0.0.1:30001");
    const closeAnonymizedProxy = vi.fn(async () => true);
    const prepared = await prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "socks5://127.0.0.1:1080",
    }, { anonymizeProxy, closeAnonymizedProxy });
    expect(anonymizeProxy).toHaveBeenCalledWith("socks5://127.0.0.1:1080");
    await prepared.close();

    await expect(prepareLiveProxyEnvironment({
      CITA_PROXY_URL: "socks5://user@127.0.0.1:1080",
    }, { anonymizeProxy, closeAnonymizedProxy })).rejects.toThrow(
      "LIVE_PROXY_CONFIGURATION_INVALID",
    );
  });
});
