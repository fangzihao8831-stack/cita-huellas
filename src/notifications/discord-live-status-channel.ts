import type { PageChangeObserver } from "../observability/index.js";
import {
  BrowserStatusReporter,
  type BrowserStatusEvent,
  type BrowserStatusMessage,
} from "./browser-status-reporter.js";
import type {
  DiscordWebhookClient,
  DiscordWebhookPayload,
} from "./discord-webhook-client.js";

export interface DiscordLiveStatusChannelOptions {
  readonly client: Pick<DiscordWebhookClient, "sendJson">;
  readonly webhookUrl: string;
  readonly stuckMs: number;
  readonly repeatMs: number;
}

/**
 * Non-blocking adapter observer. Browser work only appends to an in-memory
 * serial queue; Discord latency and failures never delay browser actions.
 */
export class DiscordLiveStatusChannel implements PageChangeObserver {
  readonly #client: DiscordLiveStatusChannelOptions["client"];
  readonly #webhookUrl: string;
  readonly #reporter: BrowserStatusReporter;
  #delivery = Promise.resolve();

  public constructor(options: DiscordLiveStatusChannelOptions) {
    this.#client = options.client;
    this.#webhookUrl = requireValue(options.webhookUrl, "webhookUrl");
    this.#reporter = new BrowserStatusReporter({
      stuckSeconds: millisecondsToSeconds(options.stuckMs, "stuckMs"),
      repeatSeconds: millisecondsToSeconds(options.repeatMs, "repeatMs", true),
    });
  }

  public async observe(
    input: Parameters<PageChangeObserver["observe"]>[0],
  ): Promise<void> {
    this.publish({ kind: "PAGE_STATE", state: input.state });
  }

  public publish(event: BrowserStatusEvent): void {
    const message = this.#reporter.observe(event);
    if (message === null) return;
    this.#delivery = this.#delivery
      .then(() =>
        this.#client.sendJson(
          this.#webhookUrl,
          discordBrowserStatusPayload(message),
        )
      )
      .catch(() => undefined);
  }

  public async flush(): Promise<void> {
    await this.#delivery;
  }
}

export function discordBrowserStatusPayload(
  message: BrowserStatusMessage,
): DiscordWebhookPayload {
  return {
    content: statusPrefix(message.severity) + message.text,
    allowed_mentions: { parse: [] },
    embeds: [
      {
        color: statusColor(message.severity),
        description: message.text,
        footer: { text: `浏览器状态 · ${message.code}` },
        timestamp: new Date(message.observedAt).toISOString(),
      },
    ],
  };
}

function statusPrefix(severity: BrowserStatusMessage["severity"]): string {
  switch (severity) {
    case "INFO":
      return "ℹ️ ";
    case "SUCCESS":
      return "✅ ";
    case "WARNING":
      return "⚠️ ";
    case "ERROR":
      return "❌ ";
  }
}

function statusColor(severity: BrowserStatusMessage["severity"]): number {
  switch (severity) {
    case "INFO":
      return 0x3498db;
    case "SUCCESS":
      return 0x2ecc71;
    case "WARNING":
      return 0xf1c40f;
    case "ERROR":
      return 0xe74c3c;
  }
}

function millisecondsToSeconds(
  value: number,
  field: string,
  allowZero = false,
): number {
  if (
    !Number.isSafeInteger(value) ||
    value < (allowZero ? 0 : 1) ||
    value % 1_000 !== 0
  ) {
    throw new TypeError(`${field} must be whole seconds in milliseconds`);
  }
  return value / 1_000;
}

function requireValue(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}
