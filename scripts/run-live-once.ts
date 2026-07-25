import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { main } from "../src/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly bookingCaseUri: string;
  readonly bookingCaseKeyPath: string;
  readonly interactionEventUri: string;
}

const localAppData = requireEnvironment("LOCALAPPDATA");
const configPath = join(
  localAppData,
  "cita-huellas-assistant",
  "live",
  "run-config.json",
);
const config = JSON.parse(await readFile(configPath, "utf8")) as LiveRunConfig;
if (config.schemaVersion !== 1) throw new Error("live run config is invalid");
const bookingCaseKey = (await readFile(config.bookingCaseKeyPath, "utf8")).trim();

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  LIVE_ACCEPTANCE: "YES",
  BOOKING_CASE_URI: config.bookingCaseUri,
  BOOKING_CASE_KEY_REF: pathToFileURL(config.bookingCaseKeyPath).href,
  BOOKING_CASE_KEY: bookingCaseKey,
  BOOKING_CASE_ID: config.caseId,
  INTERACTION_PROVIDER_KIND: "PRODUCTION",
  INTERACTION_PROVIDER_URI: config.interactionEventUri,
  CAPTCHA_MODEL_EVAL_DIR:
    process.env.CAPTCHA_MODEL_EVAL_DIR ??
    join(homedir(), "Downloads", "captcha_model_eval"),
};

process.exitCode = await main({ environment });

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
