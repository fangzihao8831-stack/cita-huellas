import { DISCORD_NOTIFICATION_DEFAULTS } from "./discord-config.js";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type DiscordFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type DiscordSleep = (milliseconds: number) => Promise<void>;

export type DiscordWebhookPayload = Readonly<Record<string, unknown>>;

export interface DiscordPdfAttachment {
  readonly fileName: string;
  readonly data: Blob | Uint8Array;
}

export interface DiscordWebhookClientOptions {
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseMs?: number;
  readonly fetch?: DiscordFetch;
  readonly sleep?: DiscordSleep;
}

type DiscordWebhookErrorCode =
  | "DISCORD_WEBHOOK_HTTP_ERROR"
  | "DISCORD_WEBHOOK_NETWORK_ERROR";

export class DiscordWebhookError extends Error {
  readonly code: DiscordWebhookErrorCode;
  readonly attempts: number;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    code: DiscordWebhookErrorCode,
    attempts: number,
    status?: number,
    retryAfterMs?: number,
  ) {
    super(code);
    this.name = "DiscordWebhookError";
    this.code = code;
    this.attempts = attempts;
    if (status !== undefined) this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

function validateInteger(
  value: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`INVALID_${name}`);
  }
  return value;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function serializePayload(payload: DiscordWebhookPayload): string {
  try {
    return JSON.stringify(payload);
  } catch {
    throw new Error("INVALID_DISCORD_WEBHOOK_PAYLOAD");
  }
}

function pdfBlob(attachment: DiscordPdfAttachment): Blob {
  const fileName = attachment.fileName.trim();
  if (
    fileName === ""
    || fileName.length > 255
    || !fileName.toLowerCase().endsWith(".pdf")
    || /[\\/\u0000-\u001f\u007f]/.test(fileName)
  ) {
    throw new Error("INVALID_DISCORD_PDF_FILE_NAME");
  }

  if (attachment.data instanceof Blob) {
    if (attachment.data.size === 0) throw new Error("INVALID_DISCORD_PDF_DATA");
    return attachment.data.type === "application/pdf"
      ? attachment.data
      : new Blob([attachment.data], { type: "application/pdf" });
  }
  if (!(attachment.data instanceof Uint8Array) || attachment.data.byteLength === 0) {
    throw new Error("INVALID_DISCORD_PDF_DATA");
  }
  return new Blob([Uint8Array.from(attachment.data)], { type: "application/pdf" });
}

function retryAfterHeaderMilliseconds(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const trimmed = value.trim();
  if (/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) return Math.ceil(seconds * 1_000);
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, timestamp - Date.now());
}

async function retryAfterMilliseconds(response: Response): Promise<number | undefined> {
  try {
    const body = await response.text();
    if (body !== "") {
      const parsed = JSON.parse(body) as unknown;
      if (typeof parsed === "object" && parsed !== null && "retry_after" in parsed) {
        const value = (parsed as { retry_after?: unknown }).retry_after;
        if (
          (typeof value === "number" || typeof value === "string")
          && String(value).trim() !== ""
        ) {
          const seconds = Number(value);
          if (Number.isFinite(seconds) && seconds >= 0) {
            return Math.min(MAX_TIMER_DELAY_MS, Math.ceil(seconds * 1_000));
          }
        }
      }
    }
  } catch {
    // An unreadable rate-limit body falls back to Retry-After or local backoff.
  }
  const headerDelay = retryAfterHeaderMilliseconds(response.headers.get("Retry-After"));
  return headerDelay === undefined
    ? undefined
    : Math.min(MAX_TIMER_DELAY_MS, headerDelay);
}

export class DiscordWebhookClient {
  private readonly fetchImplementation: DiscordFetch;
  private readonly sleepImplementation: DiscordSleep;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;

  constructor(options: DiscordWebhookClientOptions = {}) {
    this.timeoutMs = validateInteger(
      options.timeoutMs ?? DISCORD_NOTIFICATION_DEFAULTS.webhookTimeoutMs,
      "DISCORD_WEBHOOK_TIMEOUT_MS",
      1,
      MAX_TIMER_DELAY_MS,
    );
    this.maxRetries = validateInteger(
      options.maxRetries ?? DISCORD_NOTIFICATION_DEFAULTS.webhookMaxRetries,
      "DISCORD_WEBHOOK_MAX_RETRIES",
      0,
      20,
    );
    this.retryBaseMs = validateInteger(
      options.retryBaseMs ?? DISCORD_NOTIFICATION_DEFAULTS.webhookRetryBaseMs,
      "DISCORD_WEBHOOK_RETRY_BASE_MS",
      1,
      MAX_TIMER_DELAY_MS,
    );
    this.fetchImplementation = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.sleepImplementation = options.sleep ?? defaultSleep;
  }

  async sendJson(webhookUrl: string, payload: DiscordWebhookPayload): Promise<void> {
    const serialized = serializePayload(payload);
    await this.send(webhookUrl, () => ({
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: serialized,
    }));
  }

  async postJson(webhookUrl: string, payload: DiscordWebhookPayload): Promise<void> {
    await this.sendJson(webhookUrl, payload);
  }

  async createJson(
    webhookUrl: string,
    payload: DiscordWebhookPayload,
  ): Promise<{ readonly id: string }> {
    const serialized = serializePayload(payload);
    const response = await this.send(webhookUrl, () => ({
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: serialized,
    }));
    try {
      const value = await response.json() as { readonly id?: unknown };
      if (typeof value.id !== "string" || !/^\d+$/.test(value.id)) throw new Error();
      return { id: value.id };
    } catch {
      throw new Error("DISCORD_MESSAGE_ID_INVALID");
    }
  }

  async editJson(
    webhookUrl: string,
    messageId: string,
    payload: DiscordWebhookPayload,
  ): Promise<void> {
    if (!/^\d+$/.test(messageId)) throw new Error("DISCORD_MESSAGE_ID_INVALID");
    const serialized = serializePayload(payload);
    const url = new URL(webhookUrl);
    url.pathname = `${url.pathname}/messages/${messageId}`;
    await this.send(url.toString(), () => ({
      method: "PATCH",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: serialized,
    }), false);
  }

  async editPdf(
    webhookUrl: string,
    messageId: string,
    payload: DiscordWebhookPayload,
    attachment: DiscordPdfAttachment,
  ): Promise<void> {
    if (!/^\d+$/.test(messageId)) throw new Error("DISCORD_MESSAGE_ID_INVALID");
    const serialized = serializePayload(payload);
    const blob = pdfBlob(attachment);
    const fileName = attachment.fileName.trim();
    const url = new URL(webhookUrl);
    url.pathname = `${url.pathname}/messages/${messageId}`;
    await this.send(url.toString(), () => {
      const form = new FormData();
      form.append("payload_json", serialized);
      form.append("files[0]", blob, fileName);
      return { method: "PATCH", body: form };
    }, false);
  }

  async sendPdf(
    webhookUrl: string,
    payload: DiscordWebhookPayload,
    attachment: DiscordPdfAttachment,
  ): Promise<void> {
    const serialized = serializePayload(payload);
    const blob = pdfBlob(attachment);
    const fileName = attachment.fileName.trim();
    await this.send(webhookUrl, () => {
      const form = new FormData();
      form.append("payload_json", serialized);
      form.append("files[0]", blob, fileName);
      return { method: "POST", body: form };
    });
  }

  private backoffMilliseconds(retryIndex: number): number {
    return Math.min(MAX_TIMER_DELAY_MS, this.retryBaseMs * (2 ** retryIndex));
  }

  private async request(
    webhookUrl: string,
    createRequest: () => RequestInit,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const executionUrl = new URL(webhookUrl);
      executionUrl.searchParams.set("wait", "true");
      return await this.fetchImplementation(executionUrl, {
        ...createRequest(),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async send(
    webhookUrl: string,
    createRequest: () => RequestInit,
    addWait = true,
  ): Promise<Response> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let response: Response;
      try {
        response = await this.requestWithWait(webhookUrl, createRequest, addWait);
      } catch {
        if (attempt === this.maxRetries) {
          throw new DiscordWebhookError("DISCORD_WEBHOOK_NETWORK_ERROR", attempt + 1);
        }
        await this.sleepImplementation(this.backoffMilliseconds(attempt));
        continue;
      }

      if (response.ok) return response;

      const retryable = response.status === 429
        || (response.status >= 500 && response.status <= 599);
      const explicitDelay = response.status === 429
        ? await retryAfterMilliseconds(response)
        : undefined;
      if (!retryable || attempt === this.maxRetries) {
        throw new DiscordWebhookError(
          "DISCORD_WEBHOOK_HTTP_ERROR",
          attempt + 1,
          response.status,
          explicitDelay,
        );
      }

      await this.sleepImplementation(
        explicitDelay ?? this.backoffMilliseconds(attempt),
      );
    }
    throw new Error("DISCORD_WEBHOOK_UNREACHABLE");
  }

  private async requestWithWait(
    webhookUrl: string,
    createRequest: () => RequestInit,
    addWait: boolean,
  ): Promise<Response> {
    if (addWait) return await this.request(webhookUrl, createRequest);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImplementation(webhookUrl, {
        ...createRequest(),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  }
}
