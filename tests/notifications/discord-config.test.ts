import { describe, expect, it } from "vitest";

import {
  DISCORD_NOTIFICATION_DEFAULTS,
  discordNotificationConfigFromUnifiedSettings,
  loadDiscordNotificationConfig,
} from "../../src/notifications/discord-config.js";

const LIVE_URL = "https://discord.com/api/webhooks/100/live-token";

describe("Discord notification configuration", () => {
  it("uses a blank unified webhook as disabled and fixed internal defaults", () => {
    expect(discordNotificationConfigFromUnifiedSettings("")).toEqual({
      enabled: false,
      browserStuckMs: 30_000,
      browserRepeatMs: 300_000,
      webhookTimeoutMs: 10_000,
      webhookMaxRetries: 5,
      webhookRetryBaseMs: 1_000,
    });
    expect(discordNotificationConfigFromUnifiedSettings(LIVE_URL)).toMatchObject({
      enabled: true, webhookUrl: LIVE_URL,
    });
  });

  it("rejects a unified webhook without exposing its value", () => {
    const secret = "https://example.test/api/webhooks/123/private-token";
    expect(() => discordNotificationConfigFromUnifiedSettings(secret))
      .toThrow("INVALID_UNIFIED_SETTINGS:discordWebhook");
    try { discordNotificationConfigFromUnifiedSettings(secret); } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });
  it("is disabled by default and supplies operational defaults", () => {
    expect(loadDiscordNotificationConfig({})).toEqual({
      enabled: false,
      browserStuckMs: 30_000,
      browserRepeatMs: 300_000,
      webhookTimeoutMs: 10_000,
      webhookMaxRetries: 5,
      webhookRetryBaseMs: 1_000,
    });
    expect(DISCORD_NOTIFICATION_DEFAULTS).toEqual({
      browserStuckMs: 30_000,
      browserRepeatMs: 300_000,
      webhookTimeoutMs: 10_000,
      webhookMaxRetries: 5,
      webhookRetryBaseMs: 1_000,
    });
  });

  it("loads one channel and converts browser seconds to milliseconds", () => {
    expect(loadDiscordNotificationConfig({
      DISCORD_NOTIFICATIONS_ENABLED: "1",
      DISCORD_WEBHOOK_URL: LIVE_URL,
      DISCORD_BROWSER_STUCK_SECONDS: "45",
      DISCORD_BROWSER_REPEAT_SECONDS: "0",
      DISCORD_WEBHOOK_TIMEOUT_MS: "2500",
      DISCORD_WEBHOOK_MAX_RETRIES: "3",
      DISCORD_WEBHOOK_RETRY_BASE_MS: "125",
    })).toEqual({
      enabled: true,
      webhookUrl: LIVE_URL,
      browserStuckMs: 45_000,
      browserRepeatMs: 0,
      webhookTimeoutMs: 2_500,
      webhookMaxRetries: 3,
      webhookRetryBaseMs: 125,
    });
  });

  it("accepts explicit boolean words but rejects ambiguous flags", () => {
    expect(loadDiscordNotificationConfig({
      DISCORD_NOTIFICATIONS_ENABLED: "TRUE",
      DISCORD_WEBHOOK_URL: LIVE_URL,
    }).enabled).toBe(true);
    expect(loadDiscordNotificationConfig({
      DISCORD_NOTIFICATIONS_ENABLED: "false",
    }).enabled).toBe(false);
    expect(() => loadDiscordNotificationConfig({
      DISCORD_NOTIFICATIONS_ENABLED: "yes",
    })).toThrow("INVALID_DISCORD_NOTIFICATIONS_ENABLED");
  });

  it("strictly requires the single current destination key", () => {
    expect(() => loadDiscordNotificationConfig({
      DISCORD_NOTIFICATIONS_ENABLED: "1",
    })).toThrow("DISCORD_WEBHOOK_URL_REQUIRED");
    expect(() => loadDiscordNotificationConfig({
      DISCORD_NOTIFICATIONS_ENABLED: "1",
      DISCORD_LIVE_WEBHOOK_URL: LIVE_URL,
    })).toThrow("DISCORD_WEBHOOK_URL_REQUIRED");
  });

  it.each([
    ["DISCORD_BROWSER_STUCK_SECONDS", "0"],
    ["DISCORD_BROWSER_STUCK_SECONDS", "1.5"],
    ["DISCORD_BROWSER_REPEAT_SECONDS", "-1"],
    ["DISCORD_WEBHOOK_TIMEOUT_MS", "1e3"],
    ["DISCORD_WEBHOOK_TIMEOUT_MS", "+1000"],
    ["DISCORD_WEBHOOK_MAX_RETRIES", "21"],
    ["DISCORD_WEBHOOK_RETRY_BASE_MS", "0"],
  ])("strictly rejects invalid numeric %s=%s", (name, value) => {
    expect(() => loadDiscordNotificationConfig({ [name]: value }))
      .toThrow(`INVALID_${name}`);
  });

  it("accepts canonical and versioned Discord webhook endpoints", () => {
    const config = loadDiscordNotificationConfig({
      DISCORD_WEBHOOK_URL:
        "https://canary.discord.com/api/v10/webhooks/123/a-valid_token-token",
    });
    expect(config.webhookUrl)
      .toBe("https://canary.discord.com/api/v10/webhooks/123/a-valid_token-token");
  });

  it.each([
    "http://discord.com/api/webhooks/123/token",
    "https://discord.com.evil.test/api/webhooks/123/token",
    "https://discord.com/api/webhooks/not-an-id/token",
    "https://discord.com/api/webhooks/123/token?wait=true",
    "not a url",
  ])("rejects an invalid webhook without exposing its value", (value) => {
    let error: unknown;
    try {
      loadDiscordNotificationConfig({ DISCORD_WEBHOOK_URL: value });
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toBe("Error: INVALID_DISCORD_WEBHOOK_URL");
    expect(String(error)).not.toContain(value);
  });
});
