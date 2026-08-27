import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import {
  isAssignedRegistryRecord,
  REGISTRY_MAX_RECORDS,
  type AssignedRegistryRecord,
  type RegistryData,
  type RegistryRecord,
} from "./persistent-profile-registry-codec.js";

export const ASSIGNMENT_WITNESS_DIRECTORY = "assignment-witnesses";

const WITNESS_VERSION = 1;
const WITNESS_MAX_BYTES = 16_384;
const WITNESS_SCAN_BUDGET = REGISTRY_MAX_RECORDS * 3;
const SLOT_ID = /^slot-[a-f\d]{64}$/;
const PROFILE_ID = /^profile-[a-f\d]{64}$/;
const HASH = /^sha256:[a-f\d]{64}$/;

interface LogicalAssignment {
  readonly profileId: string;
  readonly exitIpHash: string;
}

interface AssignmentWitness {
  readonly version: 1;
  readonly slotId: string;
  readonly assignmentGeneration: number;
  readonly state: RegistryRecord["state"];
  readonly assignment: LogicalAssignment | null;
  readonly mac: string;
}

export async function prepareAssignmentWitnessRoot(storeRoot: string): Promise<string> {
  const witnessRoot = join(storeRoot, ASSIGNMENT_WITNESS_DIRECTORY);
  if (!isDirectChild(storeRoot, witnessRoot)) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_LAYOUT_INVALID");
  }
  await mkdir(witnessRoot, { recursive: true, mode: 0o700 });
  await assertWitnessRootSafe(witnessRoot);
  return witnessRoot;
}

/**
 * Compares every physical slot with its independent signed assignment file.
 * Any absent, invalid, older, or disagreeing witness moves an assigned slot to
 * resetting before the caller can make a registry commit or expose bytes.
 */
export async function reconcileAssignmentWitnesses(
  witnessRoot: string,
  registry: RegistryData,
  physicalSlots: ReadonlySet<string>,
  installationSecret: Uint8Array,
  forceReset: boolean,
): Promise<boolean> {
  const witnessPaths = await scanWitnessPaths(witnessRoot);
  for (const slotId of witnessPaths.keys()) {
    if (!physicalSlots.has(slotId)) {
      throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_LAYOUT_INVALID");
    }
  }
  let changed = false;
  for (let index = 0; index < registry.profiles.length; index += 1) {
    const record = registry.profiles[index]!;
    if (!physicalSlots.has(record.slotId)) {
      throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_LAYOUT_INVALID");
    }
    const witnessPath = witnessPaths.get(record.slotId);
    const witness = witnessPath
      ? await readAssignmentWitness(witnessPath, installationSecret)
      : null;
    if (!forceReset && witness && witnessMatchesRecord(witness, record)) continue;

    const assignmentGeneration = nextAssignmentGeneration(
      record.assignmentGeneration,
      witness?.assignmentGeneration,
    );
    const replacement: RegistryRecord = isAssignedRegistryRecord(record)
      ? {
          ...record,
          assignmentGeneration,
          state: "resetting",
        }
      : {
          ...record,
          assignmentGeneration,
        };
    registry.profiles[index] = replacement;
    await persistAssignmentWitness(
      witnessRoot,
      replacement,
      installationSecret,
    );
    changed = true;
  }
  return changed;
}

export async function persistAssignmentWitness(
  witnessRoot: string,
  record: RegistryRecord,
  installationSecret: Uint8Array,
): Promise<void> {
  await assertWitnessRootSafe(witnessRoot);
  const witness = createAssignmentWitness(record, installationSecret);
  const serialized = Buffer.from(`${JSON.stringify(witness, null, 2)}\n`, "utf8");
  if (serialized.byteLength > WITNESS_MAX_BYTES) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_INVALID");
  }
  const finalPath = witnessPath(witnessRoot, record.slotId);
  const temporaryPath = join(
    witnessRoot,
    `${record.slotId}.${randomUUID()}.tmp`,
  );
  const obsoletePath = join(
    witnessRoot,
    `${record.slotId}.${randomUUID()}.obsolete`,
  );
  await writeExclusiveFile(witnessRoot, temporaryPath, serialized);
  let displaced = false;
  try {
    if (await pathExists(finalPath)) {
      await requirePlainWitnessFile(finalPath);
      await assertWitnessRootSafe(witnessRoot);
      await rename(finalPath, obsoletePath);
      displaced = true;
    }
    await assertWitnessRootSafe(witnessRoot);
    await rename(temporaryPath, finalPath);
    await syncDirectory(witnessRoot);
    if (displaced && await pathExists(obsoletePath)) {
      await requirePlainWitnessFile(obsoletePath);
      await assertWitnessRootSafe(witnessRoot);
      await unlink(obsoletePath);
    }
  } finally {
    if (await pathExists(temporaryPath)) {
      await requirePlainWitnessFile(temporaryPath);
      await assertWitnessRootSafe(witnessRoot);
      await unlink(temporaryPath);
    }
    // An obsolete witness is never restored. A crash/failure therefore leaves
    // the slot missing a final witness, which reconciliation treats as reset.
    if (await pathExists(obsoletePath)) {
      await requirePlainWitnessFile(obsoletePath);
      await assertWitnessRootSafe(witnessRoot);
      await unlink(obsoletePath);
    }
  }
}

export async function assignmentWitnessMatches(
  witnessRoot: string,
  record: RegistryRecord,
  installationSecret: Uint8Array,
): Promise<boolean> {
  const path = witnessPath(witnessRoot, record.slotId);
  if (!await pathExists(path)) return false;
  const witness = await readAssignmentWitness(path, installationSecret);
  return witness !== null && witnessMatchesRecord(witness, record);
}

export function nextAssignmentGeneration(...values: Array<number | undefined>): number {
  const current = Math.max(0, ...values.filter((value): value is number =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0));
  if (!Number.isSafeInteger(current + 1)) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_GENERATION_EXHAUSTED");
  }
  return current + 1;
}

function createAssignmentWitness(
  record: RegistryRecord,
  installationSecret: Uint8Array,
): AssignmentWitness {
  if (installationSecret.byteLength !== 32 || !SLOT_ID.test(record.slotId) ||
    !Number.isSafeInteger(record.assignmentGeneration) || record.assignmentGeneration < 1) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_INVALID");
  }
  const assignment = isAssignedRegistryRecord(record)
    ? logicalAssignment(record)
    : null;
  const payload = {
    version: 1 as const,
    slotId: record.slotId,
    assignmentGeneration: record.assignmentGeneration,
    state: record.state,
    assignment,
  };
  return {
    ...payload,
    mac: witnessMac(payload, installationSecret),
  };
}

function logicalAssignment(record: AssignedRegistryRecord): LogicalAssignment {
  return {
    profileId: record.profileId,
    exitIpHash: record.exitIpHash,
  };
}

function witnessMac(
  payload: Omit<AssignmentWitness, "mac">,
  installationSecret: Uint8Array,
): string {
  return `hmac-sha256:${createHmac("sha256", installationSecret)
    .update("cita-huellas-assignment-witness-v1\0", "utf8")
    .update(JSON.stringify(payload), "utf8")
    .digest("hex")}`;
}

async function scanWitnessPaths(witnessRoot: string): Promise<Map<string, string>> {
  await assertWitnessRootSafe(witnessRoot);
  const directory = await opendir(witnessRoot);
  const witnesses = new Map<string, string>();
  const leftovers: string[] = [];
  let visited = 0;
  try {
    for await (const entry of directory) {
      visited += 1;
      if (visited > WITNESS_SCAN_BUDGET) {
        throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_SCAN_BUDGET_EXCEEDED");
      }
      const final = /^(slot-[a-f\d]{64})\.json$/.exec(entry.name);
      if (final) {
        const path = join(witnessRoot, entry.name);
        await requirePlainWitnessFile(path);
        witnesses.set(final[1]!, path);
        continue;
      }
      if (/^slot-[a-f\d]{64}\.[0-9a-f-]{36}\.(?:tmp|obsolete)$/.test(entry.name)) {
        const path = join(witnessRoot, entry.name);
        await requirePlainWitnessFile(path);
        leftovers.push(path);
        continue;
      }
      throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_LAYOUT_INVALID");
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  for (const path of leftovers) {
    await assertWitnessRootSafe(witnessRoot);
    await unlink(path);
  }
  return witnesses;
}

async function readAssignmentWitness(
  path: string,
  installationSecret: Uint8Array,
): Promise<AssignmentWitness | null> {
  let value: unknown;
  try {
    value = JSON.parse((await readBoundedRegularFile(path)).toString("utf8"));
  } catch (error) {
    if (error instanceof Error && error.message === "PERSISTENT_PROFILE_ASSIGNMENT_UNSAFE") {
      throw error;
    }
    return null;
  }
  if (!isExactRecord(value, [
    "version",
    "slotId",
    "assignmentGeneration",
    "state",
    "assignment",
    "mac",
  ]) || value.version !== WITNESS_VERSION ||
    typeof value.slotId !== "string" || !SLOT_ID.test(value.slotId) ||
    !Number.isSafeInteger(value.assignmentGeneration) ||
    (value.assignmentGeneration as number) < 1 ||
    !["creating", "ready", "resetting", "retiring", "retired"].includes(String(value.state)) ||
    typeof value.mac !== "string" || !/^hmac-sha256:[a-f\d]{64}$/.test(value.mac)) {
    return null;
  }
  const state = value.state as RegistryRecord["state"];
  const assignment = state === "retired"
    ? value.assignment === null ? null : undefined
    : sanitizeLogicalAssignment(value.assignment);
  if (assignment === undefined) return null;
  const payload = {
    version: 1 as const,
    slotId: value.slotId,
    assignmentGeneration: value.assignmentGeneration as number,
    state,
    assignment,
  };
  const expected = witnessMac(payload, installationSecret);
  const actualBytes = Buffer.from(value.mac.slice("hmac-sha256:".length), "hex");
  const expectedBytes = Buffer.from(expected.slice("hmac-sha256:".length), "hex");
  if (!timingSafeEqual(actualBytes, expectedBytes)) return null;
  return { ...payload, mac: value.mac };
}

function sanitizeLogicalAssignment(value: unknown): LogicalAssignment | undefined {
  if (!isExactRecord(value, [
    "profileId",
    "exitIpHash",
  ]) || typeof value.profileId !== "string" || !PROFILE_ID.test(value.profileId) ||
    typeof value.exitIpHash !== "string" || !HASH.test(value.exitIpHash)) {
    return undefined;
  }
  return {
    profileId: value.profileId,
    exitIpHash: value.exitIpHash,
  };
}

function witnessMatchesRecord(witness: AssignmentWitness, record: RegistryRecord): boolean {
  if (witness.slotId !== record.slotId ||
    witness.assignmentGeneration !== record.assignmentGeneration ||
    witness.state !== record.state) {
    return false;
  }
  if (!isAssignedRegistryRecord(record)) return witness.assignment === null;
  return witness.assignment !== null &&
    witness.assignment.profileId === record.profileId &&
    witness.assignment.exitIpHash === record.exitIpHash;
}

function witnessPath(witnessRoot: string, slotId: string): string {
  if (!SLOT_ID.test(slotId)) throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_INVALID");
  const path = resolve(witnessRoot, `${slotId}.json`);
  if (!isDirectChild(witnessRoot, path)) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_LAYOUT_INVALID");
  }
  return path;
}

async function assertWitnessRootSafe(witnessRoot: string): Promise<void> {
  const info = await lstat(witnessRoot);
  if (!info.isDirectory() || info.isSymbolicLink() ||
    resolve(await realpath(witnessRoot)) !== resolve(witnessRoot)) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_UNSAFE");
  }
}

async function requirePlainWitnessFile(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_UNSAFE");
  }
}

async function writeExclusiveFile(
  witnessRoot: string,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  await assertWitnessRootSafe(witnessRoot);
  if (!isDirectChild(witnessRoot, path)) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_LAYOUT_INVALID");
  }
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readBoundedRegularFile(path: string): Promise<Buffer> {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() ||
    (process.platform === "win32" && before.ino === 0n)) {
    throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_UNSAFE");
  }
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(path, fsConstants.O_RDONLY | noFollow);
  try {
    const current = await handle.stat({ bigint: true });
    const after = await lstat(path, { bigint: true });
    if (!current.isFile() || !after.isFile() || after.isSymbolicLink() ||
      before.dev !== current.dev || before.ino !== current.ino ||
      current.dev !== after.dev || current.ino !== after.ino) {
      throw new Error("PERSISTENT_PROFILE_ASSIGNMENT_UNSAFE");
    }
    if (current.size > BigInt(WITNESS_MAX_BYTES)) return Buffer.alloc(0);
    const bytes = Buffer.alloc(WITNESS_MAX_BYTES + 1);
    let total = 0;
    while (total <= WITNESS_MAX_BYTES) {
      const result = await handle.read(
        bytes,
        total,
        WITNESS_MAX_BYTES + 1 - total,
        total,
      );
      if (result.bytesRead === 0) break;
      total += result.bytesRead;
    }
    return total > WITNESS_MAX_BYTES ? Buffer.alloc(0) : bytes.subarray(0, total);
  } finally {
    await handle.close();
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isDirectChild(root: string, candidate: string): boolean {
  const child = relative(resolve(root), resolve(candidate));
  return child !== "" && !child.startsWith("..") &&
    !child.includes("/") && !child.includes("\\");
}

function isExactRecord(
  value: unknown,
  expectedKeys: readonly string[],
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actualKeys = Object.keys(value).sort();
  return actualKeys.length === expectedKeys.length &&
    [...expectedKeys].sort().every((key, index) => key === actualKeys[index]);
}
