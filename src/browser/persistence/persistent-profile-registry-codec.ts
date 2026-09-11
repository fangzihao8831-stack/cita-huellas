import { createHmac, timingSafeEqual } from "node:crypto";

/** The local file is only a logical mapping and recovery journal. */
export const REGISTRY_VERSION = 2;
export const REGISTRY_MAX_RECORDS = 1_000;

const STRICT_HASH = /^sha256:[a-f\d]{64}$/;
const STRICT_PROFILE_ID = /^profile-[a-f\d]{64}$/;
const STRICT_PROXY_FINGERPRINT = /^sha256:[a-f\d]{64}$/;
const STRICT_TRANSACTION_ID = /^tx-[a-f\d]{64}$/;
const STRICT_MARKER = /^[^\0\r\n]{1,100}$/;
const REMOTE_ID_MAX_LENGTH = 256;

export type RegistryLifecycleState =
  | "creating"
  | "updating"
  | "ready"
  | "starting"
  | "active"
  | "stopping"
  | "deleting"
  | "trashed"
  | "restoring"
  | "unknown";

export type RegistryProfileAction = "CREATED" | "REUSED";

export type RegistryOperationKind =
  | "create"
  | "update"
  | "start"
  | "stop"
  | "restore"
  | "delete";

export interface PendingProfileOperation {
  readonly kind: RegistryOperationKind;
  readonly startedAt: number;
  readonly attemptId: string;
  readonly marker?: string;
  readonly targetProxyFingerprint?: string;
}

/**
 * A record has no browser path, slot, userDataDir, or proxy credentials.
 * `adsPowerProfileId: null` is used for a create that is still ambiguous.
 */
export interface ProfileRegistryRecord {
  /** Mutable only under the registry lock during a browser-verified rekey. */
  logicalProfileId: string;
  exitIpHash: string;
  adsPowerProfileId: string | null;
  /** Legacy fields accepted for signed-file migration; AdsPower owns recency. */
  readonly createdAt?: number;
  readonly lastUsedAt?: number;
  readonly accessSequence?: number;
  profileAction: RegistryProfileAction;
  state: RegistryLifecycleState;
  readonly marker?: string;
  proxyFingerprint?: string;
  pendingOperation?: PendingProfileOperation;
}

export type AssignedRegistryRecord = ProfileRegistryRecord;
export type RegistryRecord = ProfileRegistryRecord;

export interface RegistryData {
  version: 2;
  generation: number;
  transactionId: string;
  profiles: RegistryRecord[];
  /** Remote IDs whose mutation/active state was ambiguous; never evict them. */
  unknownRemoteProfileIds: string[];
  mac: string;
}

export function isAssignedRegistryRecord(
  record: RegistryRecord,
): record is AssignedRegistryRecord {
  return true;
}

export function sanitizeRegistry(
  value: unknown,
  installationSecret: Uint8Array,
): RegistryData {
  if (!isRecord(value) || !hasExactKeys(value, [
    "version",
    "generation",
    "transactionId",
    "profiles",
    "unknownRemoteProfileIds",
    "mac",
  ]) ||
    value.version !== REGISTRY_VERSION ||
    !Array.isArray(value.profiles) ||
    value.profiles.length > REGISTRY_MAX_RECORDS ||
    !Array.isArray(value.unknownRemoteProfileIds) ||
    value.unknownRemoteProfileIds.length > REGISTRY_MAX_RECORDS ||
    !isNonNegativeSafeInteger(value.generation) ||
    typeof value.transactionId !== "string" ||
    !STRICT_TRANSACTION_ID.test(value.transactionId) ||
    typeof value.mac !== "string" ||
    !/^hmac-sha256:[a-f\d]{64}$/.test(value.mac)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  const profiles = value.profiles.map(sanitizeRegistryRecord);
  const unknownRemoteProfileIds = value.unknownRemoteProfileIds.map(sanitizeRemoteId);
  assertRegistryInvariants(profiles, unknownRemoteProfileIds);
  const expected = registryMac(
    value.generation,
    value.transactionId,
    profiles,
    installationSecret,
    unknownRemoteProfileIds,
  );
  const actual = Buffer.from(value.mac.slice("hmac-sha256:".length), "hex");
  const expectedBytes = Buffer.from(expected.slice("hmac-sha256:".length), "hex");
  if (actual.length !== expectedBytes.length || !timingSafeEqual(actual, expectedBytes)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  return {
    version: REGISTRY_VERSION,
    generation: value.generation,
    transactionId: value.transactionId,
    profiles,
    unknownRemoteProfileIds,
    mac: value.mac,
  };
}

export function createSignedRegistry(
  generation: number,
  transactionId: string,
  profiles: readonly RegistryRecord[],
  installationSecret: Uint8Array,
  unknownRemoteProfileIds: readonly string[] = [],
): RegistryData {
  if (!isNonNegativeSafeInteger(generation) || !STRICT_TRANSACTION_ID.test(transactionId)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  const sanitizedProfiles = profiles.map((record) => {
    const { createdAt, lastUsedAt, accessSequence, ...mapping } = sanitizeRegistryRecord(record);
    return mapping;
  });
  const sanitizedUnknownIds = unknownRemoteProfileIds.map(sanitizeRemoteId);
  assertRegistryInvariants(sanitizedProfiles, sanitizedUnknownIds);
  return {
    version: REGISTRY_VERSION,
    generation,
    transactionId,
    profiles: sanitizedProfiles,
    unknownRemoteProfileIds: sanitizedUnknownIds,
    mac: registryMac(
      generation,
      transactionId,
      sanitizedProfiles,
      installationSecret,
      sanitizedUnknownIds,
    ),
  };
}

export function assertRegistryInvariants(
  profiles: readonly RegistryRecord[],
  unknownRemoteProfileIds: readonly string[] = [],
): void {
  if (profiles.length > REGISTRY_MAX_RECORDS) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  const logicalIds = new Set<string>();
  const remoteIds = new Set<string>();
  const unknownIds = new Set<string>();
  for (const id of unknownRemoteProfileIds) {
    if (!isRemoteId(id) || id === null || unknownIds.has(id)) {
      throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
    }
    unknownIds.add(id);
  }
  for (const record of profiles) {
    if (logicalIds.has(record.logicalProfileId) ||
      (record.adsPowerProfileId !== null &&
        (remoteIds.has(record.adsPowerProfileId) || unknownIds.has(record.adsPowerProfileId)))) {
      throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
    }
    logicalIds.add(record.logicalProfileId);
    if (record.adsPowerProfileId !== null) remoteIds.add(record.adsPowerProfileId);
  }
}

function sanitizeRegistryRecord(value: unknown): RegistryRecord {
  if (!isRecord(value)) throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  const requiredKeys = [
    "logicalProfileId",
    "exitIpHash",
    "adsPowerProfileId",
    "profileAction",
    "state",
  ];
  const optionalKeys = [
    "createdAt",
    "lastUsedAt",
    "accessSequence",
    "marker",
    "proxyFingerprint",
    "pendingOperation",
  ];
  if (!hasOptionalExactKeys(value, requiredKeys, optionalKeys) ||
    typeof value.logicalProfileId !== "string" ||
    !STRICT_PROFILE_ID.test(value.logicalProfileId) ||
    typeof value.exitIpHash !== "string" ||
    !STRICT_HASH.test(value.exitIpHash) ||
    !isRemoteId(value.adsPowerProfileId) ||
    (value.createdAt !== undefined && !isNonNegativeSafeInteger(value.createdAt)) ||
    (value.lastUsedAt !== undefined && !isNonNegativeSafeInteger(value.lastUsedAt)) ||
    (value.accessSequence !== undefined && !isPositiveSafeInteger(value.accessSequence)) ||
    (value.profileAction !== "CREATED" && value.profileAction !== "REUSED") ||
    !isLifecycleState(value.state)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  if (value.marker !== undefined &&
    (typeof value.marker !== "string" || !STRICT_MARKER.test(value.marker))) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  if (value.proxyFingerprint !== undefined &&
    (typeof value.proxyFingerprint !== "string" ||
      !STRICT_PROXY_FINGERPRINT.test(value.proxyFingerprint))) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  const pendingOperation = value.pendingOperation === undefined
    ? undefined
    : sanitizePendingOperation(value.pendingOperation);
  return {
    logicalProfileId: value.logicalProfileId,
    exitIpHash: value.exitIpHash,
    adsPowerProfileId: value.adsPowerProfileId,
    // Preserve legacy key order until its original MAC has been verified.
    ...(value.createdAt === undefined ? {} : { createdAt: value.createdAt }),
    ...(value.lastUsedAt === undefined ? {} : { lastUsedAt: value.lastUsedAt }),
    ...(value.accessSequence === undefined ? {} : { accessSequence: value.accessSequence }),
    profileAction: value.profileAction,
    state: value.state,
    ...(value.marker === undefined ? {} : { marker: value.marker }),
    ...(value.proxyFingerprint === undefined ? {} : { proxyFingerprint: value.proxyFingerprint }),
    ...(pendingOperation === undefined ? {} : { pendingOperation }),
  };
}

function sanitizeRemoteId(value: unknown): string {
  if (!isRemoteId(value) || value === null) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  return value;
}

function sanitizePendingOperation(value: unknown): PendingProfileOperation {
  if (!isRecord(value) || !hasOptionalExactKeys(value, [
    "kind",
    "startedAt",
    "attemptId",
  ], ["marker", "targetProxyFingerprint"]) ||
    !isOperationKind(value.kind) ||
    !isNonNegativeSafeInteger(value.startedAt) ||
    typeof value.attemptId !== "string" ||
    !STRICT_MARKER.test(value.attemptId)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  if (value.marker !== undefined &&
    (typeof value.marker !== "string" || !STRICT_MARKER.test(value.marker))) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  if (value.targetProxyFingerprint !== undefined &&
    (typeof value.targetProxyFingerprint !== "string" ||
      !STRICT_PROXY_FINGERPRINT.test(value.targetProxyFingerprint))) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  return {
    kind: value.kind,
    startedAt: value.startedAt,
    attemptId: value.attemptId,
    ...(value.marker === undefined ? {} : { marker: value.marker }),
    ...(value.targetProxyFingerprint === undefined
      ? {}
      : { targetProxyFingerprint: value.targetProxyFingerprint }),
  };
}

function registryMac(
  generation: number,
  transactionId: string,
  profiles: readonly RegistryRecord[],
  installationSecret: Uint8Array,
  unknownRemoteProfileIds: readonly string[],
): string {
  const payload = JSON.stringify({
    version: REGISTRY_VERSION,
    generation,
    transactionId,
    profiles,
    unknownRemoteProfileIds,
  });
  return `hmac-sha256:${createHmac("sha256", installationSecret)
    .update("cita-huellas-remote-registry-v1\0", "utf8")
    .update(payload, "utf8")
    .digest("hex")}`;
}

function isRemoteId(value: unknown): value is string | null {
  return value === null || (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= REMOTE_ID_MAX_LENGTH &&
    !/[\0\r\n]/.test(value)
  );
}

function isLifecycleState(value: unknown): value is RegistryLifecycleState {
  return value === "creating" || value === "updating" || value === "ready" ||
    value === "starting" || value === "active" || value === "stopping" ||
    value === "deleting" || value === "trashed" || value === "restoring" || value === "unknown";
}

function isOperationKind(value: unknown): value is RegistryOperationKind {
  return value === "create" || value === "update" || value === "start" ||
    value === "stop" || value === "delete" || value === "restore";
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length &&
    expected.slice().sort().every((key, index) => actual[index] === key);
}

function hasOptionalExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => key in value) &&
    Object.keys(value).every((key) => allowed.has(key));
}
