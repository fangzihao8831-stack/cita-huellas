import { createHmac, timingSafeEqual } from "node:crypto";

export const REGISTRY_MAX_RECORDS = 1_000;

const REGISTRY_VERSION = 1;
const STRICT_HASH = /^sha256:[a-f\d]{64}$/;
const STRICT_PROFILE_ID = /^profile-[a-f\d]{64}$/;
const STRICT_SLOT_ID = /^slot-[a-f\d]{64}$/;

export type RegistryAssignedState = "creating" | "ready" | "resetting" | "retiring";

export interface AssignedRegistryRecord {
  readonly profileId: string;
  readonly slotId: string;
  readonly exitIpHash: string;
  readonly createdAt: number;
  lastUsedAt: number;
  accessSequence: number;
  assignmentGeneration: number;
  state: RegistryAssignedState;
}

/**
 * A retired slot is clean physical maintenance capacity, not a logical
 * browser profile. It deliberately contains no prior profile or identity key.
 */
export interface RetiredSlotTombstone {
  readonly slotId: string;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly accessSequence: number;
  readonly assignmentGeneration: number;
  readonly state: "retired";
}

export type RegistryRecord = AssignedRegistryRecord | RetiredSlotTombstone;

export interface RegistryData {
  version: 1;
  generation: number;
  transactionId: string;
  profiles: RegistryRecord[];
  mac: string;
}

export function isAssignedRegistryRecord(
  record: RegistryRecord,
): record is AssignedRegistryRecord {
  return record.state !== "retired";
}

export function sanitizeRegistry(
  value: unknown,
  installationSecret: Uint8Array,
): RegistryData {
  if (!isExactRecord(value, [
    "version",
    "generation",
    "transactionId",
    "profiles",
    "mac",
  ]) ||
    value.version !== REGISTRY_VERSION || !Array.isArray(value.profiles) ||
    value.profiles.length > REGISTRY_MAX_RECORDS ||
    !Number.isSafeInteger(value.generation) || (value.generation as number) < 1 ||
    typeof value.transactionId !== "string" ||
    !/^tx-[a-f\d]{64}$/.test(value.transactionId) ||
    typeof value.mac !== "string" || !/^hmac-sha256:[a-f\d]{64}$/.test(value.mac)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  const profiles = value.profiles.map(sanitizeRegistryRecord);
  assertRegistryInvariants(profiles);
  const expected = registryMac(
    value.generation as number,
    value.transactionId,
    profiles,
    installationSecret,
  );
  const actualBytes = Buffer.from(value.mac.slice("hmac-sha256:".length), "hex");
  const expectedBytes = Buffer.from(expected.slice("hmac-sha256:".length), "hex");
  if (!timingSafeEqual(actualBytes, expectedBytes)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  return {
    version: REGISTRY_VERSION,
    generation: value.generation as number,
    transactionId: value.transactionId,
    profiles,
    mac: value.mac,
  };
}

export function createSignedRegistry(
  generation: number,
  transactionId: string,
  profiles: readonly RegistryRecord[],
  installationSecret: Uint8Array,
): RegistryData {
  if (!Number.isSafeInteger(generation) || generation < 0 ||
    !/^tx-[a-f\d]{64}$/.test(transactionId)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  const sanitizedProfiles = profiles.map(sanitizeRegistryRecord);
  // The write path enforces the exact same cross-record invariants as reads.
  assertRegistryInvariants(sanitizedProfiles);
  return {
    version: REGISTRY_VERSION,
    generation,
    transactionId,
    profiles: sanitizedProfiles,
    mac: registryMac(generation, transactionId, sanitizedProfiles, installationSecret),
  };
}

export function assertRegistryInvariants(profiles: readonly RegistryRecord[]): void {
  if (profiles.length > REGISTRY_MAX_RECORDS) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  const ids = new Set<string>();
  const slots = new Set<string>();
  const keys = new Set<string>();
  const accessSequences = new Set<number>();
  for (const record of profiles) {
    if (slots.has(record.slotId)) {
      throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
    }
    slots.add(record.slotId);
    if (accessSequences.has(record.accessSequence)) {
      throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
    }
    accessSequences.add(record.accessSequence);
    if (!isAssignedRegistryRecord(record)) continue;
    const key = record.exitIpHash;
    if (ids.has(record.profileId) || keys.has(key)) {
      throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
    }
    ids.add(record.profileId);
    keys.add(key);
  }
}

function registryMac(
  generation: number,
  transactionId: string,
  profiles: readonly RegistryRecord[],
  installationSecret: Uint8Array,
): string {
  const payload = JSON.stringify({
    version: REGISTRY_VERSION,
    generation,
    transactionId,
    profiles,
  });
  return `hmac-sha256:${createHmac("sha256", installationSecret)
    .update("cita-huellas-registry-v2\0", "utf8")
    .update(payload, "utf8")
    .digest("hex")}`;
}

function sanitizeRegistryRecord(value: unknown): RegistryRecord {
  if (isRetiredSlotTombstone(value)) {
    return {
      slotId: value.slotId,
      createdAt: value.createdAt as number,
      lastUsedAt: value.lastUsedAt as number,
      accessSequence: value.accessSequence as number,
      assignmentGeneration: value.assignmentGeneration as number,
      state: "retired",
    };
  }
  const keys = [
    "profileId",
    "slotId",
    "exitIpHash",
    "createdAt",
    "lastUsedAt",
    "accessSequence",
    "assignmentGeneration",
    "state",
  ] as const;
  if (!isExactRecord(value, keys) ||
    typeof value.profileId !== "string" || !STRICT_PROFILE_ID.test(value.profileId) ||
    typeof value.slotId !== "string" || !STRICT_SLOT_ID.test(value.slotId) ||
    typeof value.exitIpHash !== "string" || !STRICT_HASH.test(value.exitIpHash) ||
    !isNonNegativeSafeInteger(value.createdAt) ||
    !isNonNegativeSafeInteger(value.lastUsedAt) ||
    !isPositiveSafeInteger(value.accessSequence) ||
    !isPositiveSafeInteger(value.assignmentGeneration) ||
    !["creating", "ready", "resetting", "retiring"].includes(String(value.state))) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  return {
    profileId: value.profileId,
    slotId: value.slotId,
    exitIpHash: value.exitIpHash,
    createdAt: value.createdAt as number,
    lastUsedAt: value.lastUsedAt as number,
    accessSequence: value.accessSequence as number,
    assignmentGeneration: value.assignmentGeneration as number,
    state: value.state as RegistryAssignedState,
  };
}

function isRetiredSlotTombstone(
  value: unknown,
): value is Record<string, unknown> & { readonly slotId: string } {
  return isExactRecord(value, [
    "slotId",
    "createdAt",
    "lastUsedAt",
    "accessSequence",
    "assignmentGeneration",
    "state",
  ]) && value.state === "retired" &&
    typeof value.slotId === "string" && STRICT_SLOT_ID.test(value.slotId) &&
    isNonNegativeSafeInteger(value.createdAt) &&
    isNonNegativeSafeInteger(value.lastUsedAt) &&
    isPositiveSafeInteger(value.accessSequence) &&
    isPositiveSafeInteger(value.assignmentGeneration);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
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
