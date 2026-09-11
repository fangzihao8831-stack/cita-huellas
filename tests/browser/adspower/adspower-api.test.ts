import { describe, expect, it, vi } from "vitest";

import {
  AdsPowerApiClient,
  AdsPowerApiError,
  AdsPowerRateScheduler,
  getDefaultAdsPowerApiClient,
  parseAdsPowerProxyUrl,
  toAdsPowerUserProxyConfig,
} from "../../../src/browser/adspower/adspower-api.js";

type RequestRecord = {
  readonly input: RequestInfo | URL;
  readonly init?: RequestInit;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(
  responses: readonly Response[] | ((request: RequestRecord) => Response | Promise<Response>),
) {
  const requests: RequestRecord[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = {
      input,
      ...(init === undefined ? {} : { init }),
    } satisfies RequestRecord;
    requests.push(request);
    if (typeof responses === "function") return responses(request);
    const response = responses[requests.length - 1];
    if (response === undefined) throw new Error("UNEXPECTED_REQUEST");
    return response;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests };
}

function requestBody(request: RequestRecord): Record<string, unknown> {
  return JSON.parse(String(request.init?.body)) as Record<string, unknown>;
}

describe("AdsPower Local API V2 client", () => {
  it("lists profiles with array filters and accepts page_size without totals", async () => {
    const fake = fakeFetch([
      jsonResponse({
        code: 0,
        msg: "Success",
        data: {
          list: [{
            profile_id: "profile-1",
            profile_no: "15",
            name: "fixture",
            remark: "marker",
            group_id: "0",
            created_time: "1700000000",
            last_open_time: "1700000010",
            user_proxy_config: { proxy_soft: "no_proxy" },
          }],
          page: 1,
          page_size: 100,
        },
      }),
    ]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const result = await client.listProfiles({
      profileIds: ["profile-1"],
      profileNos: ["15"],
      limit: 100,
    });

    expect(result.profiles).toEqual([expect.objectContaining({
      profileId: "profile-1",
      profileNo: "15",
      groupId: "0",
      remark: "marker",
      lastOpenTime: 1700000010,
      userProxyConfig: { proxy_soft: "no_proxy" },
    })]);
    expect(result.total).toBeUndefined();
    expect(requestBody(fake.requests[0]!)).toMatchObject({
      profile_id: ["profile-1"],
      profile_no: ["15"],
      page: 1,
      limit: 100,
    });
    expect(fake.requests[0]!.init?.method).toBe("POST");
    expect(fake.requests[0]!.input.toString())
      .toBe("http://ads-power.test:61234/api/v2/browser-profile/list");
  });

  it("walks all list pages when totals are absent", async () => {
    const fake = fakeFetch((request) => {
      const page = requestBody(request).page;
      return jsonResponse({
        code: 0,
        data: {
          list: page === 1
            ? Array.from({ length: 2 }, (_, index) => ({
              profile_id: `profile-${index + 1}`,
              profile_no: String(index + 1),
              user_proxy_config: { proxy_soft: "no_proxy" },
            }))
            : [{
              profile_id: "profile-3",
              profile_no: "3",
              user_proxy_config: { proxy_soft: "no_proxy" },
            }],
          page,
          page_size: 2,
        },
      });
    });
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.listAllProfiles({ limit: 2 })).resolves.toHaveLength(3);
    expect(fake.requests).toHaveLength(2);
    expect(requestBody(fake.requests[1]!)).toMatchObject({ page: 2, limit: 2 });
  });

  it("accepts AdsPower's total_count pagination field when it is present", async () => {
    const fake = fakeFetch([jsonResponse({
      code: 0,
      data: {
        list: [{
          profile_id: "profile-1",
          profile_no: "1",
          user_proxy_config: { proxy_soft: "no_proxy" },
        }],
        page: 1,
        page_size: 2,
        total_count: 3,
      },
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.listProfiles({ limit: 2 })).resolves.toMatchObject({
      total: 3,
      hasMore: true,
    });
  });

  it("accepts AdsPower's empty optional profile strings", async () => {
    const fake = fakeFetch([jsonResponse({
      code: 0,
      data: {
        list: [{
          profile_id: "profile-1",
          profile_no: "1",
          name: "",
          remark: "",
          group_id: "0",
          user_proxy_config: { proxy_soft: "no_proxy" },
        }],
        page: 1,
        page_size: 100,
      },
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.listProfiles()).resolves.toMatchObject({
      profiles: [{ name: "", remark: "", groupId: "0" }],
    });
  });

  it("creates a profile with group 0, original SOCKS5 credentials, and a unique marker", async () => {
    const fake = fakeFetch([jsonResponse({
      code: 0,
      data: { profile_id: "new-profile", profile_no: "16" },
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      marker: () => "cita-huellas-test-marker",
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const result = await client.createProfile({
      proxy: parseAdsPowerProxyUrl(
        "socks5://proxy-user:p%40ss@proxy.example:1080",
      ),
      fingerprintConfig: { automatic_timezone: "1" },
    });

    expect(result).toEqual({ profileId: "new-profile", profileNo: "16" });
    expect(fake.requests[0]!.init?.method).toBe("POST");
    expect(fake.requests[0]!.input.toString())
      .toBe("http://ads-power.test:61234/api/v2/browser-profile/create");
    expect(requestBody(fake.requests[0]!)).toEqual({
      group_id: "0",
      remark: "cita-huellas-test-marker",
      user_proxy_config: {
        proxy_soft: "other",
        proxy_type: "socks5",
        proxy_host: "proxy.example",
        proxy_port: "1080",
        proxy_user: "proxy-user",
        proxy_password: "p@ss",
      },
      fingerprint_config: { automatic_timezone: "1" },
    });
  });

  it("defaults new profiles to random Windows desktop Chrome systems only", async () => {
    const fake = fakeFetch([jsonResponse({
      code: 0,
      data: { profile_id: "desktop-profile", profile_no: "17" },
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      marker: () => "desktop-profile-marker",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await client.createProfile();

    expect(requestBody(fake.requests[0]!)).toMatchObject({
      fingerprint_config: {
        automatic_timezone: "1",
        random_ua: {
          ua_browser: ["chrome"],
          ua_system_version: [
            "Windows 10",
            "Windows 11",
          ],
        },
        browser_kernel_config: {
          type: "chrome",
          version: "ua_auto",
        },
      },
    });
    const fingerprintConfig = requestBody(fake.requests[0]!).fingerprint_config;
    expect(JSON.stringify(fingerprintConfig)).not.toMatch(/Android|iOS/);
  });

  it("expands selected desktop systems into the AdsPower random fingerprint list", async () => {
    const fake = fakeFetch([jsonResponse({
      code: 0,
      data: { profile_id: "selected-desktop-profile", profile_no: "18" },
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      marker: () => "selected-desktop-profile-marker",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await client.createProfile({ browserSystems: ["macos", "linux"] });

    expect(requestBody(fake.requests[0]!)).toMatchObject({
      fingerprint_config: {
        automatic_timezone: "1",
        random_ua: {
          ua_browser: ["chrome"],
          ua_system_version: ["Mac OS X 11", "Mac OS X 12", "Mac OS X 13", "Linux"],
        },
        browser_kernel_config: { type: "chrome", version: "ua_auto" },
      },
    });
    expect(JSON.stringify(requestBody(fake.requests[0]!).fingerprint_config)).not.toMatch(/Android|iOS/);
  });

  it("rejects inherited or unknown browser system names", async () => {
    const fake = fakeFetch([]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      marker: () => "invalid-desktop-profile-marker",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.createProfile({
      browserSystems: ["toString"] as never,
    })).rejects.toThrow("BROWSER_SYSTEMS_INVALID");
    expect(fake.requests).toHaveLength(0);
  });

  it("generates a different non-secret marker for each default create", async () => {
    const fake = fakeFetch([
      jsonResponse({ code: 0, data: { profile_id: "new-1", profile_no: "1" } }),
      jsonResponse({ code: 0, data: { profile_id: "new-2", profile_no: "2" } }),
    ]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });
    const proxy = "http://http-user:http%40password@proxy.example:8080";

    await client.createProfile({ proxy });
    await client.createProfile({ proxy });

    const first = String(requestBody(fake.requests[0]!).remark);
    const second = String(requestBody(fake.requests[1]!).remark);
    expect(first).not.toBe(second);
    expect(first).not.toContain("http-user");
    expect(first).not.toContain("http@password");
    expect(second).not.toContain("http-user");
    expect(second).not.toContain("http@password");
  });

  it("preserves authenticated HTTP proxy fields for AdsPower", () => {
    expect(toAdsPowerUserProxyConfig(
      "http://http-user:http%40password@proxy.example:8080",
    )).toEqual({
      proxy_soft: "other",
      proxy_type: "http",
      proxy_host: "proxy.example",
      proxy_port: "8080",
      proxy_user: "http-user",
      proxy_password: "http@password",
    });
  });

  it("updates only the profile id and proxy config, never a fabricated fingerprint", async () => {
    const fake = fakeFetch([jsonResponse({ code: 0, data: {} })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await client.updateProfile("profile-1", {
      protocol: "https",
      host: "proxy.example",
      port: 8443,
      username: null,
      password: null,
    });

    expect(fake.requests[0]!.init?.method).toBe("POST");
    expect(fake.requests[0]!.input.toString())
      .toBe("http://ads-power.test:61234/api/v2/browser-profile/update");
    expect(requestBody(fake.requests[0]!)).toEqual({
      profile_id: "profile-1",
      user_proxy_config: {
        proxy_soft: "other",
        proxy_type: "https",
        proxy_host: "proxy.example",
        proxy_port: "8443",
        proxy_user: "",
        proxy_password: "",
      },
    });
    expect(requestBody(fake.requests[0]!)).not.toHaveProperty("fingerprint_config");
  });

  it("starts with string flags and returns only ws.puppeteer as the CDP URL", async () => {
    const fake = fakeFetch([jsonResponse({
      code: 0,
      data: {
        ws: {
          selenium: "127.0.0.1:1234",
          puppeteer: "ws://127.0.0.1:1234/devtools/browser/test",
        },
        debug_port: "1234",
        webdriver: "C:\\never-used\\chromedriver.exe",
      },
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.startProfile("profile-1")).resolves.toEqual({
      profileId: "profile-1",
      cdpUrl: "ws://127.0.0.1:1234/devtools/browser/test",
      debugPort: "1234",
    });
    expect(fake.requests[0]!.init?.method).toBe("POST");
    expect(fake.requests[0]!.input.toString())
      .toBe("http://ads-power.test:61234/api/v2/browser-profile/start");
    expect(requestBody(fake.requests[0]!)).toEqual({
      profile_id: "profile-1",
      last_opened_tabs: "0",
      proxy_detection: "0",
    });
  });

  it("accepts an inactive status without a CDP field and does not treat status as existence", async () => {
    const fake = fakeFetch([jsonResponse({
      code: 0,
      data: { status: "Inactive" },
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.getProfileStatus("missing-or-inactive")).resolves.toEqual({
      profileId: "missing-or-inactive",
      status: "INACTIVE",
    });
    expect(fake.requests[0]!.init?.method).toBe("GET");
    expect(fake.requests[0]!.init?.body).toBeUndefined();
    expect(fake.requests[0]!.input.toString())
      .toBe("http://ads-power.test:61234/api/v2/browser-profile/active?profile_id=missing-or-inactive");
  });

  it("rejects an active status that has no valid ws.puppeteer endpoint", async () => {
    const fake = fakeFetch([
      jsonResponse({ code: 0, data: { status: "Active" } }),
      jsonResponse({ code: 0, data: {
        status: "Active",
        ws: { puppeteer: "http://127.0.0.1:1234/devtools/browser/invalid" },
      } }),
    ]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.getProfileStatus("active-no-cdp"))
      .rejects.toThrow("CDP_URL_INVALID");
    await expect(client.getProfileStatus("active-invalid-cdp"))
      .rejects.toThrow("CDP_URL_INVALID");
  });

  it("stops and deletes with the V2 payload shapes", async () => {
    const fake = fakeFetch([
      jsonResponse({ code: 0, data: {} }),
      jsonResponse({ code: 0, data: {} }),
    ]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await client.stopProfile("profile-1");
    await client.deleteProfiles(["profile-1", "profile-2"]);

    expect(fake.requests[0]!.init?.method).toBe("POST");
    expect(fake.requests[0]!.input.toString())
      .toBe("http://ads-power.test:61234/api/v2/browser-profile/stop");
    expect(requestBody(fake.requests[0]!)).toEqual({ profile_id: "profile-1" });
    expect(fake.requests[1]!.init?.method).toBe("POST");
    expect(fake.requests[1]!.input.toString())
      .toBe("http://ads-power.test:61234/api/v2/browser-profile/delete");
    expect(requestBody(fake.requests[1]!)).toEqual({
      profile_id: ["profile-1", "profile-2"],
    });
  });

  it.each([
    ["create", (client: AdsPowerApiClient) => client.createProfile()],
    ["update", (client: AdsPowerApiClient) => client.updateProfile("profile-1")],
    ["start", (client: AdsPowerApiClient) => client.startProfile("profile-1")],
    ["stop", (client: AdsPowerApiClient) => client.stopProfile("profile-1")],
    ["delete", (client: AdsPowerApiClient) => client.deleteProfile("profile-1")],
  ] as const)("classifies an HTTP 500 %s mutation as ambiguous without retrying", async (_operation, invoke) => {
    const fake = fakeFetch([new Response("temporary failure", { status: 500 })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      maxRateLimitRetries: 3,
      retryDelayMs: 0,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const error = await invoke(client).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AdsPowerApiError);
    expect(error).toMatchObject({
      httpStatus: 500,
      retryable: true,
      ambiguous: true,
    });
    expect(fake.requests).toHaveLength(1);
  });

  it.each([408, 425, 500, 502])(
    "classifies HTTP %s as an uncertain create result",
    async (status) => {
      const fake = fakeFetch([new Response("temporary failure", { status })]);
      const client = new AdsPowerApiClient({
        endpoint: "http://ads-power.test:61234",
        fetch: fake.fetch,
        maxRateLimitRetries: 3,
        retryDelayMs: 0,
        listIntervalMs: 0,
        delay: async () => undefined,
      });

      const error = await client.createProfile().catch((value: unknown) => value);
      expect(error).toBeInstanceOf(AdsPowerApiError);
      expect(error).toMatchObject({
        httpStatus: status,
        retryable: true,
        ambiguous: true,
      });
      expect(fake.requests).toHaveLength(1);
    },
  );

  it.each([
    ["create", (client: AdsPowerApiClient) => client.createProfile(), { code: 0, data: {} }],
    ["update", (client: AdsPowerApiClient) => client.updateProfile("profile-1"), { code: 0, data: [] }],
    ["start", (client: AdsPowerApiClient) => client.startProfile("profile-1"), { code: 0, data: { ws: {} } }],
    ["stop", (client: AdsPowerApiClient) => client.stopProfile("profile-1"), { code: 0, data: [] }],
    ["delete", (client: AdsPowerApiClient) => client.deleteProfile("profile-1"), { code: 0, data: [] }],
  ] as const)("classifies a malformed HTTP-200 %s response as ambiguous", async (_operation, invoke, body) => {
    const fake = fakeFetch([jsonResponse(body)]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const error = await invoke(client).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AdsPowerApiError);
    expect(error).toMatchObject({ retryable: true, ambiguous: true });
    expect(fake.requests).toHaveLength(1);
  });

  it.each([
    ["create", (client: AdsPowerApiClient) => client.createProfile()],
    ["update", (client: AdsPowerApiClient) => client.updateProfile("profile-1")],
    ["start", (client: AdsPowerApiClient) => client.startProfile("profile-1")],
    ["stop", (client: AdsPowerApiClient) => client.stopProfile("profile-1")],
    ["delete", (client: AdsPowerApiClient) => client.deleteProfile("profile-1")],
  ] as const)("classifies an oversized %s response as ambiguous", async (_operation, invoke) => {
    const fake = fakeFetch([new Response("0123456789", { status: 200 })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      maxResponseBytes: 2,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const error = await invoke(client).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AdsPowerApiError);
    expect(error).toMatchObject({
      retryable: true,
      ambiguous: true,
    });
    expect(fake.requests).toHaveLength(1);
  });

  it.each([
    ["create", (client: AdsPowerApiClient) => client.createProfile()],
    ["update", (client: AdsPowerApiClient) => client.updateProfile("profile-1")],
    ["start", (client: AdsPowerApiClient) => client.startProfile("profile-1")],
    ["stop", (client: AdsPowerApiClient) => client.stopProfile("profile-1")],
    ["delete", (client: AdsPowerApiClient) => client.deleteProfile("profile-1")],
  ] as const)("does not retry a rate-limited %s mutation", async (_operation, invoke) => {
    const fake = fakeFetch([new Response("too many requests", { status: 429 })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      maxRateLimitRetries: 3,
      retryDelayMs: 0,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const error = await invoke(client).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AdsPowerApiError);
    expect(error).toMatchObject({
      code: undefined,
      retryable: true,
      ambiguous: true,
    });
    expect(error).toHaveProperty("message", "ADSPOWER_API_RATE_LIMITED");
    expect(fake.requests).toHaveLength(1);
  });

  it("keeps an explicitly rejected mutation definitive", async () => {
    const fake = fakeFetch([new Response("bad request", { status: 400 })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      maxRateLimitRetries: 3,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const error = await client.updateProfile("profile-1").catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AdsPowerApiError);
    expect(error).toMatchObject({
      httpStatus: 400,
      retryable: false,
      ambiguous: false,
    });
    expect(fake.requests).toHaveLength(1);
  });

  it("does not retry an HTTP-200 rate-limit envelope for create", async () => {
    const fake = fakeFetch([jsonResponse({
      code: -1,
      msg: "Too many requests",
      data: {},
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      maxRateLimitRetries: 3,
      retryDelayMs: 0,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const error = await client.createProfile().catch((value: unknown) => value);
    expect(error).toMatchObject({
      retryable: true,
      ambiguous: true,
    });
    expect(error).toHaveProperty("message", "ADSPOWER_API_RATE_LIMITED");
    expect(fake.requests).toHaveLength(1);
  });

  it("returns one process-level client to default consumers", () => {
    expect(getDefaultAdsPowerApiClient()).toBe(getDefaultAdsPowerApiClient());
  });

  it("serializes three clients sharing one scheduler so list calls stay one second apart", async () => {
    let now = 0;
    const starts: number[] = [];
    const scheduler = new AdsPowerRateScheduler();
    const fake = fakeFetch(() => {
      starts.push(now);
      return jsonResponse({ code: 0, data: { list: [], page: 1, limit: 100 } });
    });
    const makeClient = () => new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      scheduler,
      delay: async (milliseconds) => {
        now += milliseconds;
      },
      now: () => now,
    });

    await Promise.all([
      makeClient().listProfiles(),
      makeClient().listProfiles(),
      makeClient().listProfiles(),
    ]);

    expect(starts).toEqual([0, 1_000, 2_000]);
  });

  it.each(["Too many requests", "Too many request per second, please check"])("retries an HTTP-200 rate limit: %s", async (message) => {
    const fake = fakeFetch([
      jsonResponse({ code: -1, msg: message, data: {} }),
      jsonResponse({ code: 0, data: { list: [], page: 1, limit: 100 } }),
    ]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      retryDelayMs: 0,
      maxRateLimitRetries: 1,
      delay: async () => undefined,
    });

    await expect(client.listProfiles()).resolves.toMatchObject({ profiles: [] });
    expect(fake.requests).toHaveLength(2);
  });

  it("enforces list limits from 1 through 100", async () => {
    const fake = fakeFetch([]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.listProfiles({ limit: 0 })).rejects.toThrow("ADSPOWER_LIST_LIMIT_INVALID");
    await expect(client.listProfiles({ limit: 101 })).rejects.toThrow("ADSPOWER_LIST_LIMIT_INVALID");
  });

  it("sanitizes API errors instead of echoing proxy credentials", async () => {
    const fake = fakeFetch([jsonResponse({
      code: -1,
      msg: "bad proxy secret-pass-123",
      data: {},
    })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      maxRateLimitRetries: 0,
      delay: async () => undefined,
    });

    const error = await client.listProfiles().catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AdsPowerApiError);
    expect(String(error)).not.toContain("secret-pass-123");
  });

  it("rejects malformed success payloads at the API boundary", async () => {
    const fake = fakeFetch([
      jsonResponse({ code: 0, data: { page: 1, page_size: 100 } }),
      jsonResponse({ code: 0, data: {} }),
      jsonResponse({ code: 0, data: { ws: {} } }),
    ]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.listProfiles()).rejects.toThrow("RESPONSE_INVALID");
    await expect(client.createProfile()).rejects.toThrow("RESPONSE_INVALID");
    await expect(client.startProfile("profile-1")).rejects.toThrow("CDP_URL_INVALID");
  });

  it("reports nonzero and non-JSON HTTP responses without echoing response bodies", async () => {
    const fake = fakeFetch([
      jsonResponse({ code: 42, msg: "secret response body", data: {} }),
      new Response("secret response body", { status: 500 }),
    ]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      maxRateLimitRetries: 0,
      delay: async () => undefined,
    });

    const remoteError = await client.listProfiles().catch((value: unknown) => value);
    expect(remoteError).toBeInstanceOf(AdsPowerApiError);
    expect((remoteError as AdsPowerApiError).code).toBe(42);
    expect(String(remoteError)).not.toContain("secret response body");

    const httpError = await client.listProfiles().catch((value: unknown) => value);
    expect(httpError).toBeInstanceOf(AdsPowerApiError);
    expect((httpError as AdsPowerApiError).httpStatus).toBe(500);
    expect(String(httpError)).not.toContain("secret response body");
  });

  it("bounds response bodies before parsing them", async () => {
    const fake = fakeFetch([jsonResponse({ code: 0, data: { list: [], page: 1 } })]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      maxResponseBytes: 10,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.listProfiles()).rejects.toThrow("RESPONSE_TOO_LARGE");
  });

  it("decodes URL credentials exactly once and does not put them in parser errors", () => {
    expect(toAdsPowerUserProxyConfig(
      "socks5://proxy%2540user:pass%2521@proxy.example:1080",
    )).toMatchObject({
      proxy_user: "proxy%40user",
      proxy_password: "pass%21",
    });
    expect(() => parseAdsPowerProxyUrl("socks5://user:secret@"))
      .toThrow("ADSPOWER_PROXY_INVALID");
    try {
      parseAdsPowerProxyUrl("socks5://user:secret@");
      throw new Error("expected parser to fail");
    } catch (error: unknown) {
      expect(String(error)).not.toContain("secret");
    }
  });

  it("maps direct routes to AdsPower no_proxy without proxy fields", () => {
    expect(toAdsPowerUserProxyConfig(undefined)).toEqual({ proxy_soft: "no_proxy" });
    expect(toAdsPowerUserProxyConfig(null)).toEqual({ proxy_soft: "no_proxy" });
  });

  it("preserves the safe endpoint-unavailable error when discovery fails", async () => {
    const fake = fakeFetch([]);
    const client = new AdsPowerApiClient({
      env: { APPDATA: "C:\\not-installed" },
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    await expect(client.listProfiles()).rejects.toThrow("ADSPOWER_ENDPOINT_UNAVAILABLE");
    expect(fake.requests).toHaveLength(0);
  });

  it("times out while a response body is still being read", async () => {
    const pendingBody = {
      status: 200,
      ok: true,
      body: null,
      text: () => new Promise<string>(() => undefined),
    } as unknown as Response;
    const fake = fakeFetch([pendingBody]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      timeoutMs: 10,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const outcome = await Promise.race([
      client.listProfiles().then(() => "completed", () => "timed-out"),
      new Promise<"harness-timeout">((resolve) => setTimeout(() => resolve("harness-timeout"), 250)),
    ]);
    expect(outcome).toBe("timed-out");
  });

  it("keeps list requests at least one second apart in production defaults", async () => {
    let now = 0;
    const delays: number[] = [];
    const fake = fakeFetch((request) => {
      expect(request.init?.method).toBe("POST");
      return jsonResponse({
        code: 0,
        data: { list: [], page: 1, page_size: 100 },
      });
    });
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      delay: async (milliseconds) => {
        delays.push(milliseconds);
        now += milliseconds;
      },
      now: () => now,
    });

    await client.listProfiles();
    await client.listProfiles();

    expect(delays).toEqual([1000]);
  });

  it("spaces mixed AdsPower operations by 500ms and adjacent lists by 1000ms", async () => {
    let now = 0;
    const delays: number[] = [];
    const cdpUrl = "ws://127.0.0.1:1234/devtools/browser/test";
    const fake = fakeFetch((request) => {
      const pathname = new URL(String(request.input)).pathname;
      switch (pathname) {
        case "/api/v2/browser-profile/list":
          return jsonResponse({ code: 0, data: { list: [], page: 1, limit: 100 } });
        case "/api/v2/browser-profile/update":
        case "/api/v2/browser-profile/stop":
        case "/api/v2/browser-profile/delete":
          return jsonResponse({ code: 0, data: {} });
        case "/api/v2/browser-profile/start":
          return jsonResponse({ code: 0, data: { ws: { puppeteer: cdpUrl } } });
        case "/api/v2/browser-profile/active":
          return jsonResponse({ code: 0, data: { status: "Active", ws: { puppeteer: cdpUrl } } });
        default:
          throw new Error(`UNEXPECTED_PATH:${pathname}`);
      }
    });
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      delay: async (milliseconds) => {
        delays.push(milliseconds);
        now += milliseconds;
      },
      now: () => now,
    });

    await client.listProfiles();
    await client.updateProfile("profile-1");
    await client.startProfile("profile-1");
    await client.getProfileStatus("profile-1");
    await client.stopProfile("profile-1");
    await client.deleteProfiles(["profile-1"]);
    await client.listProfiles();
    await client.listProfiles();

    expect(delays).toEqual([500, 500, 500, 500, 500, 500, 1000]);
  });

  it("serializes a list and mutation submitted at the same time", async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstFinished = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fake = fakeFetch(async (request) => {
      const path = new URL(String(request.input)).pathname;
      order.push(`start:${path}`);
      if (path.endsWith("/list")) {
        await firstFinished;
        order.push("finish:list");
        return jsonResponse({ code: 0, data: { list: [], page: 1, limit: 100 } });
      }
      order.push("finish:update");
      return jsonResponse({ code: 0, data: {} });
    });
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const listPromise = client.listProfiles();
    const updatePromise = client.updateProfile("profile-1");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["start:/api/v2/browser-profile/list"]);
    releaseFirst!();
    await Promise.all([listPromise, updatePromise]);
    expect(order).toEqual([
      "start:/api/v2/browser-profile/list",
      "finish:list",
      "start:/api/v2/browser-profile/update",
      "finish:update",
    ]);
  });

  it("labels invalid profile-id errors with the operation that rejected them", async () => {
    const fake = fakeFetch([]);
    const client = new AdsPowerApiClient({
      endpoint: "http://ads-power.test:61234",
      fetch: fake.fetch,
      listIntervalMs: 0,
      delay: async () => undefined,
    });

    const error = await client.updateProfile("").catch((value: unknown) => value);
    expect(error).toBeInstanceOf(AdsPowerApiError);
    expect((error as AdsPowerApiError).operation).toBe("update");
  });
});
