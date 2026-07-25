import {
  DiscordWebhookError,
  type DiscordPdfAttachment,
  type DiscordWebhookClient,
  type DiscordWebhookPayload,
} from "./discord-webhook-client.js";
import type {
  DiscordBookingNotification,
  DiscordOutboxClaim,
  SqliteDiscordOutbox,
} from "./sqlite-discord-outbox.js";

export interface DiscordBookingDispatcherOptions {
  readonly outbox: Pick<
    SqliteDiscordOutbox,
    | "claimDue"
    | "readVerifiedPdf"
    | "markSent"
    | "releaseForRetry"
    | "markPermanentFailure"
  >;
  readonly client: Pick<DiscordWebhookClient, "sendPdf">;
  readonly webhookUrl: string;
  readonly retryBaseMs?: number;
  readonly maxOutboxDelayMs?: number;
  readonly clock?: () => Date;
}

export interface DiscordBookingDrainResult {
  readonly sent: number;
  readonly retried: number;
  readonly permanentFailures: number;
}

const DEFAULT_RETRY_BASE_MS = 30_000;
const DEFAULT_MAX_OUTBOX_DELAY_MS = 30 * 60_000;

/**
 * Drains durable booked-channel notifications. Delivery errors are converted
 * to durable outbox state and never change the appointment result.
 */
export class DiscordBookingDispatcher {
  readonly #outbox: DiscordBookingDispatcherOptions["outbox"];
  readonly #client: DiscordBookingDispatcherOptions["client"];
  readonly #webhookUrl: string;
  readonly #retryBaseMs: number;
  readonly #maxOutboxDelayMs: number;
  readonly #clock: () => Date;

  public constructor(options: DiscordBookingDispatcherOptions) {
    this.#outbox = options.outbox;
    this.#client = options.client;
    this.#webhookUrl = requireWebhook(options.webhookUrl);
    this.#retryBaseMs = positiveInteger(
      options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      "retryBaseMs",
    );
    this.#maxOutboxDelayMs = positiveInteger(
      options.maxOutboxDelayMs ?? DEFAULT_MAX_OUTBOX_DELAY_MS,
      "maxOutboxDelayMs",
    );
    this.#clock = options.clock ?? (() => new Date());
  }

  public async drainDue(limit = 100): Promise<DiscordBookingDrainResult> {
    const boundedLimit = positiveInteger(limit, "limit");
    let sent = 0;
    let retried = 0;
    let permanentFailures = 0;
    for (let index = 0; index < boundedLimit; index += 1) {
      const claim = this.#outbox.claimDue(this.#now());
      if (claim === null) break;
      try {
        const attachment = await this.#attachment(claim.notification);
        await this.#client.sendPdf(
          this.#webhookUrl,
          discordBookingPayload(claim.notification, attachment.fileName),
          attachment,
        );
        this.#outbox.markSent(claim, this.#now());
        sent += 1;
      } catch (error) {
        if (permanentDiscordError(error)) {
          this.#outbox.markPermanentFailure(
            claim,
            this.#now(),
            deliveryErrorCode(error),
          );
          permanentFailures += 1;
        } else {
          this.#outbox.releaseForRetry(
            claim,
            this.#now(),
            this.#retryDelay(claim, error),
            deliveryErrorCode(error),
          );
          retried += 1;
        }
      }
    }
    return { sent, retried, permanentFailures };
  }

  async #attachment(
    notification: DiscordBookingNotification,
  ): Promise<DiscordPdfAttachment> {
    const verified = await this.#outbox.readVerifiedPdf(notification);
    return { fileName: verified.fileName, data: verified.bytes };
  }

  #retryDelay(claim: DiscordOutboxClaim, error: unknown): number {
    const exponent = Math.min(20, Math.max(0, claim.attempts - 1));
    const retryAfterMs =
      error instanceof DiscordWebhookError ? error.retryAfterMs ?? 0 : 0;
    return Math.min(
      this.#maxOutboxDelayMs,
      Math.max(
        this.#retryBaseMs * (2 ** exponent),
        retryAfterMs,
      ),
    );
  }

  #now(): number {
    const value = this.#clock();
    const now = value.getTime();
    if (!(value instanceof Date) || !Number.isSafeInteger(now)) {
      throw new Error("INVALID_DISCORD_DISPATCHER_CLOCK");
    }
    return now;
  }
}

export function discordBookingPayload(
  notification: DiscordBookingNotification,
  fileName: string,
): DiscordWebhookPayload {
  return {
    content: "✅ 预约成功",
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: "预约成功",
        color: 0x2ecc71,
        fields: [
          {
            name: "姓名",
            value: displayValue(notification.fullName),
            inline: false,
          },
          {
            name: "手续",
            value: displayValue(notification.procedure),
            inline: false,
          },
          {
            name: "办公室",
            value: displayValue(notification.office),
            inline: false,
          },
          {
            name: "日期",
            value: displayValue(notification.appointmentDate),
            inline: true,
          },
          {
            name: "时间",
            value: displayValue(notification.appointmentTime),
            inline: true,
          },
          {
            name: "预约编号",
            value: displayValue(notification.locator),
            inline: false,
          },
        ],
        footer: {
          text: `通知编号 ${notification.notificationId.slice(0, 12)}`,
        },
      },
    ],
    attachments: [
      {
        id: 0,
        filename: fileName,
        description: "预约回执 PDF",
      },
    ],
  };
}

function displayValue(value: string): string {
  const normalized = value.trim();
  if (normalized === "") return "未提供";
  return normalized.slice(0, 1_024);
}

function permanentDiscordError(error: unknown): boolean {
  return error instanceof DiscordWebhookError &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429;
}

function deliveryErrorCode(error: unknown): string {
  if (error instanceof DiscordWebhookError) {
    if (error.status !== undefined) return `${error.code}_${error.status}`;
    return error.code;
  }
  if (error instanceof Error && /PDF|receipt/i.test(error.message)) {
    return "DISCORD_PDF_UNAVAILABLE";
  }
  return "DISCORD_DELIVERY_ERROR";
}

function requireWebhook(value: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError("webhookUrl must be a non-empty string");
  }
  return value;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}
