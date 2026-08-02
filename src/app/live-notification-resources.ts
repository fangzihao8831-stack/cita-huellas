import {
  DiscordBookingDispatcher,
  DiscordLiveStatusChannel,
  DiscordWebhookClient,
  SqliteDiscordOutbox,
  loadDiscordNotificationConfig,
  type BrowserStatusEvent,
} from "../notifications/index.js";
import type { PageChangeObservation } from "../observability/index.js";
import type { LiveCaseNotificationAdapter } from "./live-case-runner.js";

export interface LiveNotificationResources {
  createLive(): LiveCaseNotificationAdapter;
  drainBooked(): Promise<void>;
  startPeriodicDrain(milliseconds?: number): void;
  close(): Promise<void>;
}

export function createLiveNotificationResources(input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly stateDatabase: string;
  readonly receiptKey: Buffer;
  readonly workspaceRoot: string;
}): LiveNotificationResources {
  const config = loadDiscordNotificationConfig(input.environment);
  const liveClient = config.enabled
    ? new DiscordWebhookClient({
        timeoutMs: config.webhookTimeoutMs,
        maxRetries: config.webhookMaxRetries,
        retryBaseMs: config.webhookRetryBaseMs,
      })
    : null;
  const bookedClient = config.enabled
    ? new DiscordWebhookClient({
        timeoutMs: config.webhookTimeoutMs,
        maxRetries: 0,
        retryBaseMs: config.webhookRetryBaseMs,
      })
    : null;
  const outbox = config.enabled
    ? new SqliteDiscordOutbox(input.stateDatabase, input.receiptKey, {
        workspaceRoot: input.workspaceRoot,
        claimTtlMs: Math.max(60_000, config.webhookTimeoutMs + 30_000),
      })
    : null;
  const dispatcher =
    bookedClient !== null &&
      outbox !== null &&
      config.bookedWebhookUrl !== undefined
      ? new DiscordBookingDispatcher({
          outbox,
          client: bookedClient,
          webhookUrl: config.bookedWebhookUrl,
          retryBaseMs: config.webhookRetryBaseMs,
        })
      : null;
  let drain: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const drainBooked = async (): Promise<void> => {
    if (dispatcher === null) return;
    if (drain !== null) return drain;
    drain = dispatcher
      .drainDue()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        drain = null;
      });
    return drain;
  };

  return {
    createLive: () => {
      const channel =
        liveClient !== null && config.liveWebhookUrl !== undefined
          ? new DiscordLiveStatusChannel({
              client: liveClient,
              webhookUrl: config.liveWebhookUrl,
              stuckMs: config.browserStuckMs,
              repeatMs: config.browserRepeatMs,
            })
          : null;
      return {
        statusEnabled: channel !== null,
        publish: (event: BrowserStatusEvent) => channel?.publish(event),
        observe: async (observation: PageChangeObservation) => {
          await channel?.observe(observation);
        },
        flush: async () => {
          await channel?.flush();
        },
        drainBooked,
      };
    },
    drainBooked,
    startPeriodicDrain: (milliseconds = 30_000) => {
      if (dispatcher === null || timer !== null) return;
      timer = setInterval(() => {
        void drainBooked();
      }, milliseconds);
    },
    close: async () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      await drainBooked();
      outbox?.close();
    },
  };
}
