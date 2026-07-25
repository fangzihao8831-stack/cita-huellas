import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { interactionEventSigningPayload, type InteractionEvent } from "../src/interaction/index.js";
import { leaseStorageKey } from "../src/lease/index.js";

interface LiveRunConfig {
  readonly schemaVersion: 1 | 2;
  readonly interactionEventUri: string;
  readonly interactionHmacKeyPath: string;
  readonly cases?: readonly { readonly caseId: string; readonly interactionEventUri: string }[];
}

interface WaitingCheckpointRow {
  readonly checkpoint_id: string;
  readonly run_id: string;
  readonly worker_id: string;
  readonly lease_version: number;
  readonly case_key: string;
}

const localAppData = requireEnvironment("LOCALAPPDATA");
const configPath = join(
  localAppData,
  "cita-huellas-assistant",
  "live",
  "run-config.json",
);
const statePath = join(localAppData, "cita-huellas-assistant", "state.sqlite");
const config = JSON.parse(await readFile(configPath, "utf8")) as LiveRunConfig;
if (![1, 2].includes(config.schemaVersion)) throw new Error("live run config is invalid");
const database = new DatabaseSync(statePath, { readOnly: true });
let checkpoint: WaitingCheckpointRow | undefined;
try {
  checkpoint = database.prepare(`
    SELECT ic.checkpoint_id, ic.run_id, ic.worker_id, ic.lease_version, br.case_key
    FROM interaction_checkpoints ic
    JOIN booking_runs br ON br.run_id = ic.run_id
    WHERE state = 'WAITING'
    ORDER BY created_at DESC
    LIMIT 1
  `).get() as WaitingCheckpointRow | undefined;
} finally {
  database.close();
}
if (!checkpoint) throw new Error("no waiting interaction checkpoint exists");

const key = Buffer.from(
  (await readFile(config.interactionHmacKeyPath, "utf8")).trim(),
  "base64",
);
if (key.length !== 32) throw new Error("interaction HMAC key is invalid");
const unsigned: InteractionEvent = {
  eventId: randomUUID(),
  runId: checkpoint.run_id,
  workerId: checkpoint.worker_id,
  checkpointId: checkpoint.checkpoint_id,
  leaseVersion: checkpoint.lease_version,
  result: "COMPLETED",
};
const event: InteractionEvent = {
  ...unsigned,
  integrityProof: {
    algorithm: "HMAC-SHA256",
    keyId: pathToFileURL(config.interactionHmacKeyPath).href,
    signature: createHmac("sha256", key)
      .update(interactionEventSigningPayload(unsigned))
      .digest("hex"),
  },
};
key.fill(0);
const configuredCase = config.cases?.find(({ caseId }) =>
  leaseStorageKey(caseId) === checkpoint.case_key
);
if (config.schemaVersion === 2 && configuredCase === undefined) {
  throw new Error("waiting interaction case is not configured");
}
const interactionEventUri =
  configuredCase?.interactionEventUri ?? config.interactionEventUri;
const eventPath = new URL(interactionEventUri);
if (eventPath.protocol !== "file:") throw new Error("interaction event URI is invalid");
const path = fileURLToPath(eventPath);
await mkdir(dirname(path), { recursive: true, mode: 0o700 });
const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
await writeFile(temporary, JSON.stringify(event), { encoding: "utf8", mode: 0o600 });
await rename(temporary, path);
console.log(JSON.stringify({ schemaVersion: 1, interactionCompleted: true }));

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
