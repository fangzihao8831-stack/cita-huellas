const MAX_TIMER_DELAY_MS = 2_147_483_647;

export const DISCORD_NOTIFICATION_DEFAULTS = Object.freeze({
  browserStuckMs: 30_000,
  browserRepeatMs: 300_000,
  webhookTimeoutMs: 10_000,
  webhookMaxRetries: 5,
  webhookRetryBaseMs: 1_000,
});

export interface DiscordNotificationConfig {
  readonly enabled: boolean;
  readonly webhookUrl?: string;
  readonly browserStuckMs: number;
  readonly browserRepeatMs: number;
  readonly webhookTimeoutMs: number;
  readonly webhookMaxRetries: number;
  readonly webhookRetryBaseMs: number;
}

export function discordNotificationConfigFromUnifiedSettings(
  configuredWebhook: string,
): DiscordNotificationConfig {
  const trimmed = configuredWebhook.trim();
  let configuredWebhookUrl: string | undefined;
  if (trimmed !== "") {
    try {
      configuredWebhookUrl = validateWebhookValue(trimmed);
    } catch {
      throw new Error("INVALID_UNIFIED_SETTINGS:discordWebhook");
    }
  }
  return {
    enabled: configuredWebhookUrl !== undefined,
    ...(configuredWebhookUrl === undefined ? {} : { webhookUrl: configuredWebhookUrl }),
    ...DISCORD_NOTIFICATION_DEFAULTS,
  };
}

function optionalValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = environment[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  return raw.trim();
}

function booleanValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  defaultValue: boolean,
): boolean {
  const raw = optionalValue(environment, name);
  if (raw === undefined) return defaultValue;
  if (raw === "1" || raw.toLowerCase() === "true") return true;
  if (raw === "0" || raw.toLowerCase() === "false") return false;
  throw new Error(`INVALID_${name}`);
}

function integerValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
): number {
  const raw = optionalValue(environment, name);
  if (raw === undefined) return defaultValue;
  if (!/^(?:0|[1-9]\d*)$/.test(raw)) throw new Error(`INVALID_${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`INVALID_${name}`);
  }
  return value;
}

function webhookUrl(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = optionalValue(environment, name);
  if (raw === undefined) return undefined;

  try {
    return validateWebhookValue(raw);
  } catch {
    throw new Error(`INVALID_${name}`);
  }
}

function validateWebhookValue(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`INVALID_${name}`);
  }

  const validHosts = new Set([
    "discord.com",
    "canary.discord.com",
    "ptb.discord.com",
    "discordapp.com",
    "canary.discordapp.com",
    "ptb.discordapp.com",
  ]);
  const validPath = /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[^/]+$/.test(parsed.pathname);
  if (
    parsed.protocol !== "https:"
    || !validHosts.has(parsed.hostname.toLowerCase())
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.port !== ""
    || parsed.search !== ""
    || parsed.hash !== ""
    || !validPath
  ) {
    throw new Error("INVALID_DISCORD_WEBHOOK");
  }
  return parsed.toString();
}

export function loadDiscordNotificationConfig(
  environment: NodeJS.ProcessEnv = process.env,
): DiscordNotificationConfig {
  const enabled = booleanValue(environment, "DISCORD_NOTIFICATIONS_ENABLED", false);
  const configuredWebhookUrl = webhookUrl(environment, "DISCORD_WEBHOOK_URL");
  if (enabled && configuredWebhookUrl === undefined) {
    throw new Error("DISCORD_WEBHOOK_URL_REQUIRED");
  }

  const browserStuckSeconds = integerValue(
    environment,
    "DISCORD_BROWSER_STUCK_SECONDS",
    DISCORD_NOTIFICATION_DEFAULTS.browserStuckMs / 1_000,
    1,
    Math.floor(MAX_TIMER_DELAY_MS / 1_000),
  );
  const browserRepeatSeconds = integerValue(
    environment,
    "DISCORD_BROWSER_REPEAT_SECONDS",
    DISCORD_NOTIFICATION_DEFAULTS.browserRepeatMs / 1_000,
    0,
    Math.floor(MAX_TIMER_DELAY_MS / 1_000),
  );
  const webhookTimeoutMs = integerValue(
    environment,
    "DISCORD_WEBHOOK_TIMEOUT_MS",
    DISCORD_NOTIFICATION_DEFAULTS.webhookTimeoutMs,
    1,
    MAX_TIMER_DELAY_MS,
  );
  const webhookMaxRetries = integerValue(
    environment,
    "DISCORD_WEBHOOK_MAX_RETRIES",
    DISCORD_NOTIFICATION_DEFAULTS.webhookMaxRetries,
    0,
    20,
  );
  const webhookRetryBaseMs = integerValue(
    environment,
    "DISCORD_WEBHOOK_RETRY_BASE_MS",
    DISCORD_NOTIFICATION_DEFAULTS.webhookRetryBaseMs,
    1,
    MAX_TIMER_DELAY_MS,
  );

  return {
    enabled,
    ...(configuredWebhookUrl === undefined ? {} : { webhookUrl: configuredWebhookUrl }),
    browserStuckMs: browserStuckSeconds * 1_000,
    browserRepeatMs: browserRepeatSeconds * 1_000,
    webhookTimeoutMs,
    webhookMaxRetries,
    webhookRetryBaseMs,
  };
}
