import { describe, expect, it, vi } from "vitest";

import {
  DiscordWebhookClient,
  DiscordWebhookError,
  type DiscordFetch,
} from "../../src/notifications/discord-webhook-client.js";

const WEBHOOK_URL = "https://discord.com/api/webhooks/100/never-log-this-token";

function response(status: number, body: string | null = null, headers?: HeadersInit): Response {
  return new Response(body, {
    status,
    ...(headers === undefined ? {} : { headers }),
  });
}

describe("DiscordWebhookClient", () => {
  it("sends JSON messages with the Discord content type", async () => {
    const requests: RequestInit[] = [];
    const targets: string[] = [];
    const fetch: DiscordFetch = async (input, init) => {
      targets.push(String(input));
      requests.push(init ?? {});
      return response(204);
    };
    const client = new DiscordWebhookClient({ fetch });

    await client.sendJson(WEBHOOK_URL, { content: "browser entered the province page" });

    expect(requests).toHaveLength(1);
    expect(targets[0]).toBe(`${WEBHOOK_URL}?wait=true`);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.headers).toEqual({
      "content-type": "application/json; charset=utf-8",
    });
    expect(JSON.parse(String(requests[0]?.body))).toEqual({
      content: "browser entered the province page",
    });
    expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("uploads the verified PDF and payload as Discord multipart fields", async () => {
    let body: FormData | undefined;
    const fetch: DiscordFetch = async (_input, init) => {
      body = init?.body as FormData;
      return response(204);
    };
    const client = new DiscordWebhookClient({ fetch });

    await client.sendPdf(
      WEBHOOK_URL,
      { content: "booking confirmed" },
      {
        fileName: "appointment.pdf",
        data: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      },
    );

    expect(body).toBeInstanceOf(FormData);
    expect(body?.get("payload_json")).toBe('{"content":"booking confirmed"}');
    const file = body?.get("files[0]");
    expect(file).toBeInstanceOf(Blob);
    expect((file as File).name).toBe("appointment.pdf");
    expect((file as File).type).toBe("application/pdf");
    expect(Array.from(new Uint8Array(await (file as Blob).arrayBuffer())))
      .toEqual([0x25, 0x50, 0x44, 0x46]);
  });

  it("retries 5xx and network errors with exponential backoff", async () => {
    const outcomes: Array<Response | Error> = [
      response(503),
      new Error("temporary network failure"),
      response(204),
    ];
    const fetch = vi.fn<DiscordFetch>(async () => {
      const outcome = outcomes.shift()!;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const sleep = vi.fn(async (_milliseconds: number) => undefined);
    const client = new DiscordWebhookClient({
      fetch,
      sleep,
      retryBaseMs: 100,
      maxRetries: 3,
    });

    await client.sendJson(WEBHOOK_URL, { content: "retry fixture" });

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([100, 200]);
  });

  it("uses JSON retry_after seconds for a 429 response", async () => {
    const outcomes = [
      response(429, JSON.stringify({ retry_after: 1.25 })),
      response(204),
    ];
    const fetch: DiscordFetch = async () => outcomes.shift()!;
    const sleep = vi.fn(async (_milliseconds: number) => undefined);
    const client = new DiscordWebhookClient({ fetch, sleep, maxRetries: 1 });

    await client.sendJson(WEBHOOK_URL, { content: "rate limit fixture" });

    expect(sleep).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledWith(1_250);
  });

  it("falls back to the Retry-After header when a 429 body is unusable", async () => {
    const outcomes = [
      response(429, "not-json", { "Retry-After": "2" }),
      response(204),
    ];
    const fetch: DiscordFetch = async () => outcomes.shift()!;
    const sleep = vi.fn(async (_milliseconds: number) => undefined);
    const client = new DiscordWebhookClient({ fetch, sleep, maxRetries: 1 });

    await client.sendJson(WEBHOOK_URL, { content: "header fixture" });

    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it("preserves Retry-After for the durable outbox when internal retries are disabled", async () => {
    const client = new DiscordWebhookClient({
      fetch: async () =>
        response(429, JSON.stringify({ retry_after: 12.5 })),
      maxRetries: 0,
    });

    await expect(client.sendJson(WEBHOOK_URL, { content: "durable retry" }))
      .rejects.toMatchObject({
        code: "DISCORD_WEBHOOK_HTTP_ERROR",
        attempts: 1,
        status: 429,
        retryAfterMs: 12_500,
      });
  });

  it("does not retry non-429 4xx responses", async () => {
    const fetch = vi.fn<DiscordFetch>(async () => response(400));
    const sleep = vi.fn(async (_milliseconds: number) => undefined);
    const client = new DiscordWebhookClient({ fetch, sleep, maxRetries: 5 });

    let error: unknown;
    try {
      await client.sendJson(WEBHOOK_URL, { content: "bad request fixture" });
    } catch (caught) {
      error = caught;
    }

    expect(fetch).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(DiscordWebhookError);
    expect(error).toMatchObject({
      code: "DISCORD_WEBHOOK_HTTP_ERROR",
      attempts: 1,
      status: 400,
    });
  });

  it("reports exhausted retryable failures without leaking the webhook URL", async () => {
    const fetch = vi.fn<DiscordFetch>(async () => {
      throw new Error(`request failed for ${WEBHOOK_URL}`);
    });
    const sleep = vi.fn(async (_milliseconds: number) => undefined);
    const client = new DiscordWebhookClient({
      fetch,
      sleep,
      maxRetries: 2,
      retryBaseMs: 10,
    });

    let error: unknown;
    try {
      await client.sendJson(WEBHOOK_URL, { content: "failure fixture" });
    } catch (caught) {
      error = caught;
    }

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([10, 20]);
    expect(error).toMatchObject({
      code: "DISCORD_WEBHOOK_NETWORK_ERROR",
      attempts: 3,
    });
    expect(String(error)).not.toContain(WEBHOOK_URL);
    expect(String(error)).not.toContain("never-log-this-token");
  });

  it("recreates multipart bodies for every retry", async () => {
    const bodies: BodyInit[] = [];
    const outcomes = [response(500), response(204)];
    const fetch: DiscordFetch = async (_input, init) => {
      bodies.push(init?.body as BodyInit);
      return outcomes.shift()!;
    };
    const client = new DiscordWebhookClient({
      fetch,
      sleep: async () => undefined,
      maxRetries: 1,
    });

    await client.sendPdf(
      WEBHOOK_URL,
      { content: "confirmed" },
      { fileName: "receipt.pdf", data: new Blob(["%PDF"], { type: "application/pdf" }) },
    );

    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBeInstanceOf(FormData);
    expect(bodies[1]).toBeInstanceOf(FormData);
    expect(bodies[0]).not.toBe(bodies[1]);
  });

  it("aborts requests that exceed the configured timeout", async () => {
    const fetch: DiscordFetch = async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const client = new DiscordWebhookClient({
      fetch,
      timeoutMs: 5,
      maxRetries: 0,
    });

    await expect(client.sendJson(WEBHOOK_URL, { content: "timeout fixture" }))
      .rejects.toMatchObject({
        code: "DISCORD_WEBHOOK_NETWORK_ERROR",
        attempts: 1,
      });
  });

  it("rejects invalid attachments and transport settings before fetch", async () => {
    expect(() => new DiscordWebhookClient({ timeoutMs: 0 }))
      .toThrow("INVALID_DISCORD_WEBHOOK_TIMEOUT_MS");
    expect(() => new DiscordWebhookClient({ maxRetries: 21 }))
      .toThrow("INVALID_DISCORD_WEBHOOK_MAX_RETRIES");

    const fetch = vi.fn<DiscordFetch>(async () => response(204));
    const client = new DiscordWebhookClient({ fetch });
    await expect(client.sendPdf(
      WEBHOOK_URL,
      { content: "invalid attachment" },
      { fileName: "../receipt.pdf", data: new Uint8Array([1]) },
    )).rejects.toThrow("INVALID_DISCORD_PDF_FILE_NAME");
    expect(fetch).not.toHaveBeenCalled();
  });
});
