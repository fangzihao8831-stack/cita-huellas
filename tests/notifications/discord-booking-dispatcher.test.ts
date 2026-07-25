import { describe, expect, it, vi } from "vitest";

import {
  DiscordBookingDispatcher,
  discordBookingPayload,
} from "../../src/notifications/discord-booking-dispatcher.js";
import {
  DiscordWebhookError,
  type DiscordPdfAttachment,
  type DiscordWebhookPayload,
} from "../../src/notifications/discord-webhook-client.js";
import type {
  DiscordBookingNotification,
  DiscordOutboxClaim,
} from "../../src/notifications/sqlite-discord-outbox.js";

const NOW = Date.parse("2026-07-25T10:00:00.000Z");

describe("DiscordBookingDispatcher", () => {
  it("sends a verified PDF and marks the durable claim sent", async () => {
    const claim = fixtureClaim();
    const claimDue = vi
      .fn<(now: number) => DiscordOutboxClaim | null>()
      .mockReturnValueOnce(claim)
      .mockReturnValueOnce(null);
    const readVerifiedPdf = vi.fn(async () => ({
      fileName: "cita-test.pdf",
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    }));
    const markSent = vi.fn();
    const sendPdf = vi.fn(
      async (
        _url: string,
        _payload: DiscordWebhookPayload,
        _attachment: DiscordPdfAttachment,
      ) => undefined,
    );
    const dispatcher = new DiscordBookingDispatcher({
      outbox: {
        claimDue,
        readVerifiedPdf,
        markSent,
        releaseForRetry: vi.fn(),
        markPermanentFailure: vi.fn(),
      },
      client: { sendPdf },
      webhookUrl: "https://discord.com/api/webhooks/100/token",
      clock: () => new Date(NOW),
    });

    await expect(dispatcher.drainDue()).resolves.toEqual({
      sent: 1,
      retried: 0,
      permanentFailures: 0,
    });
    expect(sendPdf).toHaveBeenCalledOnce();
    expect(sendPdf.mock.calls[0]?.[1]).toEqual(
      discordBookingPayload(claim.notification, "cita-test.pdf"),
    );
    expect(sendPdf.mock.calls[0]?.[2]).toMatchObject({
      fileName: "cita-test.pdf",
    });
    expect(markSent).toHaveBeenCalledWith(claim, NOW);
  });

  it("requeues network, server, rate-limit and PDF failures", async () => {
    for (const error of [
      new DiscordWebhookError("DISCORD_WEBHOOK_NETWORK_ERROR", 2),
      new DiscordWebhookError("DISCORD_WEBHOOK_HTTP_ERROR", 2, 503),
      new DiscordWebhookError("DISCORD_WEBHOOK_HTTP_ERROR", 2, 429),
      new Error("Discord receipt PDF verification failed"),
    ]) {
      const claim = fixtureClaim();
      const releaseForRetry = vi.fn();
      const dispatcher = new DiscordBookingDispatcher({
        outbox: {
          claimDue: vi
            .fn<(now: number) => DiscordOutboxClaim | null>()
            .mockReturnValueOnce(claim)
            .mockReturnValueOnce(null),
          readVerifiedPdf: error.message.includes("PDF")
            ? vi.fn(async () => {
                throw error;
              })
            : vi.fn(async () => ({
                fileName: "receipt.pdf",
                bytes: new Uint8Array([1]),
              })),
          markSent: vi.fn(),
          releaseForRetry,
          markPermanentFailure: vi.fn(),
        },
        client: {
          sendPdf: error.message.includes("PDF")
            ? vi.fn(async () => undefined)
            : vi.fn(async () => {
                throw error;
              }),
        },
        webhookUrl: "https://discord.com/api/webhooks/100/token",
        retryBaseMs: 2_000,
        clock: () => new Date(NOW),
      });

      const result = await dispatcher.drainDue();
      expect(result.retried).toBe(1);
      expect(releaseForRetry).toHaveBeenCalledWith(
        claim,
        NOW,
        2_000,
        expect.stringMatching(/^DISCORD_/),
      );
    }
  });

  it("marks non-rate-limited 4xx responses as permanent failures", async () => {
    const claim = fixtureClaim();
    const markPermanentFailure = vi.fn();
    const dispatcher = new DiscordBookingDispatcher({
      outbox: {
        claimDue: vi
          .fn<(now: number) => DiscordOutboxClaim | null>()
          .mockReturnValueOnce(claim)
          .mockReturnValueOnce(null),
        readVerifiedPdf: vi.fn(async () => ({
          fileName: "receipt.pdf",
          bytes: new Uint8Array([1]),
        })),
        markSent: vi.fn(),
        releaseForRetry: vi.fn(),
        markPermanentFailure,
      },
      client: {
        sendPdf: vi.fn(async () => {
          throw new DiscordWebhookError(
            "DISCORD_WEBHOOK_HTTP_ERROR",
            1,
            404,
          );
        }),
      },
      webhookUrl: "https://discord.com/api/webhooks/100/token",
      clock: () => new Date(NOW),
    });

    await expect(dispatcher.drainDue()).resolves.toEqual({
      sent: 0,
      retried: 0,
      permanentFailures: 1,
    });
    expect(markPermanentFailure).toHaveBeenCalledWith(
      claim,
      NOW,
      "DISCORD_WEBHOOK_HTTP_ERROR_404",
    );
  });

  it("uses Discord Retry-After when it is longer than the local outbox backoff", async () => {
    const claim = fixtureClaim();
    const releaseForRetry = vi.fn();
    const dispatcher = new DiscordBookingDispatcher({
      outbox: {
        claimDue: vi
          .fn<(now: number) => DiscordOutboxClaim | null>()
          .mockReturnValueOnce(claim)
          .mockReturnValueOnce(null),
        readVerifiedPdf: vi.fn(async () => ({
          fileName: "receipt.pdf",
          bytes: new Uint8Array([1]),
        })),
        markSent: vi.fn(),
        releaseForRetry,
        markPermanentFailure: vi.fn(),
      },
      client: {
        sendPdf: vi.fn(async () => {
          throw new DiscordWebhookError(
            "DISCORD_WEBHOOK_HTTP_ERROR",
            1,
            429,
            45_000,
          );
        }),
      },
      webhookUrl: "https://discord.com/api/webhooks/100/token",
      retryBaseMs: 2_000,
      clock: () => new Date(NOW),
    });

    await dispatcher.drainDue();
    expect(releaseForRetry).toHaveBeenCalledWith(
      claim,
      NOW,
      45_000,
      "DISCORD_WEBHOOK_HTTP_ERROR_429",
    );
  });
});

describe("discordBookingPayload", () => {
  it("disables mentions and contains only the requested booking fields", () => {
    const payload = discordBookingPayload(
      fixtureNotification(),
      "receipt.pdf",
    );
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.content).toBe("✅ 预约成功");
    expect(JSON.stringify(payload)).not.toContain("NIE");
    expect(JSON.stringify(payload)).not.toContain("email");
    expect(JSON.stringify(payload)).not.toContain("phone");
    expect(payload.attachments).toEqual([
      {
        id: 0,
        filename: "receipt.pdf",
        description: "预约回执 PDF",
      },
    ]);
  });
});

function fixtureNotification(): DiscordBookingNotification {
  return {
    notificationId: "a".repeat(64),
    receiptTaskId: "receipt:task",
    fullName: "Test Person",
    procedure: "TOMA DE HUELLAS",
    office: "Office A",
    appointmentDate: "2026-08-04",
    appointmentTime: "09:30",
    locator: "LOCATOR-1",
    pdfUri: "file:///output/pdf/receipt.pdf",
    pdfSha256: `sha256:${"b".repeat(64)}`,
    pdfByteLength: 100,
  };
}

function fixtureClaim(): DiscordOutboxClaim {
  return {
    notification: fixtureNotification(),
    workerId: "worker-1",
    leaseVersion: 1,
    attempts: 1,
  };
}
