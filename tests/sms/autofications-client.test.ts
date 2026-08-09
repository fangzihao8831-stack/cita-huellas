import { describe, expect, it, vi } from "vitest";

import {
  AutoFicationsClient,
  type AutoFicationsFetch,
} from "../../src/sms/autofications-client.js";

describe("AutoFicationsClient", () => {
  it("reads the live account balance through the documented API contract", async () => {
    const request = vi.fn<AutoFicationsFetch>(
      async () => new Response("3.24", { status: 200 }),
    );
    const client = new AutoFicationsClient({
      username: "account-1",
      apiKey: "secret-key",
      fetch: request,
    });

    await expect(client.balance()).resolves.toBe(3.24);
    expect(request).toHaveBeenCalledTimes(1);
    const url = new URL(String(request.mock.calls[0]![0]));
    expect(url.origin + url.pathname)
      .toBe("https://autofications.com/V2/API.php");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      action: "balance",
      username: "account-1",
      key: "secret-key",
    });
  });

  it("acquires a Spanish number for the configured website service", async () => {
    const request = vi.fn<AutoFicationsFetch>(
      async () => new Response("34653276494"),
    );
    const client = new AutoFicationsClient({
      username: "account-1",
      apiKey: "secret-key",
      fetch: request,
    });

    await expect(client.generateNumber({
      country: "ES",
      website: "4146",
    })).resolves.toEqual({
      providerNumber: "34653276494",
      contactNumber: "653276494",
    });
    const url = new URL(String(request.mock.calls[0]![0]));
    expect(url.searchParams.get("action")).toBe("generate");
    expect(url.searchParams.get("country")).toBe("ES");
    expect(url.searchParams.get("website")).toBe("4146");
  });

  it("distinguishes a pending SMS from a received message", async () => {
    const request = vi.fn<AutoFicationsFetch>()
      .mockResolvedValueOnce(new Response("not_received"))
      .mockResolvedValueOnce(new Response("Su código personal es 381944"));
    const client = new AutoFicationsClient({
      username: "account-1",
      apiKey: "secret-key",
      fetch: request,
    });
    const activation = {
      country: "ES",
      website: "4146",
      providerNumber: "34653276494",
    };

    await expect(client.readSms(activation)).resolves.toBeNull();
    await expect(client.readSms(activation))
      .resolves.toBe("Su código personal es 381944");
    const url = new URL(String(request.mock.calls[1]![0]));
    expect(url.searchParams.get("action")).toBe("read");
    expect(url.searchParams.get("phone_number")).toBe("34653276494");
  });

  it("blacklists an unusable activation only after provider confirmation", async () => {
    const request = vi.fn<AutoFicationsFetch>(
      async () => new Response("Success"),
    );
    const client = new AutoFicationsClient({
      username: "account-1",
      apiKey: "secret-key",
      fetch: request,
    });

    await expect(client.blacklistNumber({
      country: "ES",
      website: "4146",
      providerNumber: "34653276494",
    })).resolves.toBeUndefined();
    const url = new URL(String(request.mock.calls[0]![0]));
    expect(url.searchParams.get("action")).toBe("blacklist");
  });

  it("stops a stalled provider request without exposing credentials", async () => {
    const request = vi.fn<AutoFicationsFetch>((_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })
    );
    const client = new AutoFicationsClient({
      username: "account-1",
      apiKey: "secret-key",
      fetch: request,
      requestTimeoutMs: 1,
    });

    await expect(client.balance()).rejects.toThrow("AUTOFICATIONS_NETWORK_ERROR");
    await expect(client.balance()).rejects.not.toThrow("secret-key");
  });
});
