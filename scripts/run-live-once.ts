import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  createDefaultProductionRuntime,
  deriveProductionSubkeys,
  main,
} from "../src/index.js";
import { ErrorKind, PageState } from "../src/domain/index.js";
import {
  DiscordBookingDispatcher,
  DiscordLiveStatusChannel,
  DiscordWebhookClient,
  SqliteDiscordOutbox,
  loadDiscordNotificationConfig,
} from "../src/notifications/index.js";
import { SqliteBookingRunRepository } from "../src/storage/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1 | 2;
  readonly caseId: string | null;
  readonly cases?: readonly {
    readonly caseId: string;
    readonly interactionEventUri: string;
  }[];
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly interactionEventUri: string;
}

const workspace = process.cwd();
loadWorkspaceEnvironment(resolve(workspace, ".env"));
const localAppData = requireEnvironment("LOCALAPPDATA");
const configPath = join(
  localAppData,
  "cita-huellas-assistant",
  "live",
  "run-config.json",
);
const config = JSON.parse(await readFile(configPath, "utf8")) as LiveRunConfig;
if (![1, 2].includes(config.schemaVersion)) throw new Error("live run config is invalid");
const caseId = process.env.CITA_CASE_ID ?? config.caseId;
if (!caseId) throw new Error("no enabled live case is configured");
const configuredCase = config.cases?.find((candidate) => candidate.caseId === caseId);
if (config.schemaVersion === 2 && !configuredCase) throw new Error("live case is not configured");
const bookingCaseKey = (await readFile(config.bookingCaseKeyPath, "utf8")).trim();
const masterKey = Buffer.from(bookingCaseKey, "base64");
const notificationKeys = deriveProductionSubkeys(masterKey);
masterKey.fill(0);
const notificationConfig = loadDiscordNotificationConfig(process.env);
const discordLiveClient = notificationConfig.enabled
  ? new DiscordWebhookClient({
      timeoutMs: notificationConfig.webhookTimeoutMs,
      maxRetries: notificationConfig.webhookMaxRetries,
      retryBaseMs: notificationConfig.webhookRetryBaseMs,
    })
  : null;
const discordBookedClient = notificationConfig.enabled
  ? new DiscordWebhookClient({
      timeoutMs: notificationConfig.webhookTimeoutMs,
      maxRetries: 0,
      retryBaseMs: notificationConfig.webhookRetryBaseMs,
    })
  : null;
const discordOutbox = notificationConfig.enabled
  ? new SqliteDiscordOutbox(
      join(localAppData, "cita-huellas-assistant", "state.sqlite"),
      notificationKeys.receipt,
      {
        workspaceRoot: workspace,
        claimTtlMs: Math.max(
          60_000,
          notificationConfig.webhookTimeoutMs + 30_000,
        ),
      },
    )
  : null;
const bookingDispatcher =
  discordBookedClient !== null &&
    discordOutbox !== null &&
    notificationConfig.bookedWebhookUrl !== undefined
    ? new DiscordBookingDispatcher({
        outbox: discordOutbox,
        client: discordBookedClient,
        webhookUrl: notificationConfig.bookedWebhookUrl,
        retryBaseMs: notificationConfig.webhookRetryBaseMs,
      })
    : null;
const liveChannel =
  discordLiveClient !== null && notificationConfig.liveWebhookUrl !== undefined
    ? new DiscordLiveStatusChannel({
        client: discordLiveClient,
        webhookUrl: notificationConfig.liveWebhookUrl,
        stuckMs: notificationConfig.browserStuckMs,
        repeatMs: notificationConfig.browserRepeatMs,
      })
    : null;

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  LIVE_ACCEPTANCE: "YES",
  BOOKING_CASE_URI: config.bookingCaseUri,
  BOOKING_CASE_KEY_REF: pathToFileURL(config.bookingCaseKeyPath).href,
  BOOKING_CASE_KEY: bookingCaseKey,
  BOOKING_CASE_ID: caseId,
  INTERACTION_PROVIDER_KIND: "PRODUCTION",
  INTERACTION_PROVIDER_URI: configuredCase?.interactionEventUri ?? config.interactionEventUri,
  CAPTCHA_MODEL_EVAL_DIR:
    process.env.CAPTCHA_MODEL_EVAL_DIR ??
    join(homedir(), "Downloads", "captcha_model_eval"),
};

await bookingDispatcher?.drainDue().catch(() => undefined);
const statusTimer = liveChannel === null
  ? null
  : setInterval(() => liveChannel.publish({ kind: "TICK" }), 1_000);
const outputLines: string[] = [];
try {
  process.exitCode = await main({
    environment,
    waitForActionRequiredOperatorStop: false,
    writeLine: (line) => {
      outputLines.push(line);
      console.log(line);
    },
    ...(liveChannel === null
      ? {}
      : {
          runtimeFactory: (options) =>
            createDefaultProductionRuntime({
              ...options,
              pageChangeObserver: liveChannel,
            }),
        }),
  });
  if (liveChannel !== null) {
    const line = parseProductionLine(outputLines);
    if (line.reason === "NO_SLOTS") {
      liveChannel.publish({ kind: "PAGE_STATE", state: PageState.NO_SLOTS });
    } else if (typeof line.runId === "string") {
      const runs = new SqliteBookingRunRepository(
        join(localAppData, "cita-huellas-assistant", "state.sqlite"),
        notificationKeys.state,
      );
      try {
        publishBrowserFailure(
          liveChannel,
          (await runs.get(line.runId))?.errorKind ?? null,
          process.env.CITA_REQUIRE_PROXY === "1" ? "PROXY" : "DIRECT",
        );
      } finally {
        runs.close();
      }
    }
  }
} catch (error) {
  liveChannel?.publish({ kind: "LOAD_FAILED" });
  throw error;
} finally {
  if (statusTimer !== null) clearInterval(statusTimer);
  liveChannel?.publish({ kind: "RUN_ENDED" });
  await liveChannel?.flush();
  await bookingDispatcher?.drainDue().catch(() => undefined);
  discordOutbox?.close();
  notificationKeys.state.fill(0);
  notificationKeys.receipt.fill(0);
}

function parseProductionLine(
  lines: readonly string[],
): { readonly reason?: unknown; readonly runId?: unknown } {
  for (const line of [...lines].reverse()) {
    try {
      const value = JSON.parse(line) as {
        readonly phase?: unknown;
        readonly reason?: unknown;
        readonly runId?: unknown;
      };
      if (value.phase === "PRODUCTION_RUN") return value;
    } catch {
      // Ignore non-JSON diagnostic lines.
    }
  }
  return {};
}

function publishBrowserFailure(
  channel: DiscordLiveStatusChannel,
  errorKind: ErrorKind | null,
  route: "DIRECT" | "PROXY",
): void {
  switch (errorKind) {
    case null:
      return;
    case ErrorKind.BLOCKED:
      channel.publish({ kind: "HTTP_STATUS", status: 403 });
      return;
    case ErrorKind.RATE_LIMITED:
      channel.publish({ kind: "HTTP_STATUS", status: 429 });
      return;
    case ErrorKind.PROXY_TRANSPORT_ERROR:
      channel.publish({ kind: "NETWORK_TIMEOUT", route: "PROXY" });
      return;
    case ErrorKind.NETWORK_ERROR:
    case ErrorKind.UNKNOWN_NETWORK:
    case ErrorKind.ORIGIN_ERROR:
      channel.publish({ kind: "NETWORK_TIMEOUT", route });
      return;
    case ErrorKind.SITE_UNAVAILABLE:
      channel.publish({ kind: "SITE_UNAVAILABLE" });
      return;
    case ErrorKind.PAGE_CHANGED:
    case ErrorKind.AMBIGUOUS_PAGE:
    case ErrorKind.INTERACTION_REQUIRED:
      channel.publish({ kind: "TICK" });
      return;
    default:
      channel.publish({ kind: "LOAD_FAILED" });
  }
}

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function loadWorkspaceEnvironment(path: string): void {
  try {
    process.loadEnvFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
