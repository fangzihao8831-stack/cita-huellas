import { describe, expect, it } from "vitest";

import {
  createCloudflareExitIpObserver,
  resolveExitIdentity,
} from "../../../src/browser/persistence/index.js";

describe("single-provider exit identity", () => {
  it("uses Cloudflare once and ignores the reported country", async () => {
    const route = { id: "prepared-route" };
    let requests = 0;
    const observer = createCloudflareExitIpObserver(async (
      actualRoute,
      url,
      requestOptions,
    ) => {
      requests += 1;
      expect(actualRoute).toBe(route);
      expect(url).toBe("https://www.cloudflare.com/cdn-cgi/trace");
      expect(requestOptions.maxResponseBytes).toBe(65_536);
      return { status: 200, body: "fl=1\nip=8.8.8.8\nloc=PT\n" };
    });
    await expect(resolveExitIdentity(route, observer)).resolves.toEqual({
      address: "8.8.8.8",
    });
    expect(requests).toBe(1);
  });

  it("rejects a private address", async () => {
    await expect(resolveExitIdentity({}, async () => "10.0.0.1"))
      .rejects.toThrow("EXIT_IP_NOT_PUBLIC");
  });

  it("fails closed on malformed Cloudflare responses", async () => {
    const observer = createCloudflareExitIpObserver(async () => ({
      status: 200,
      body: "loc=ES\n",
    }));
    await expect(resolveExitIdentity({}, observer))
      .rejects.toThrow("EXIT_IP_OBSERVATION_FAILED");
  });

  it("aborts an observation that exceeds its deadline", async () => {
    const observer = async (_route: object, signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    await expect(resolveExitIdentity({}, observer, { timeoutMilliseconds: 20 }))
      .rejects.toThrow("EXIT_IP_OBSERVATION_FAILED");
  });
});
