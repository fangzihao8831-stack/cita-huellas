import type { AdsPowerProfile, AdsPowerProxyInput } from "../adspower/index.js";
import type {
  ProfileRegistryRecord,
  RegistryData,
  RegistryOperationKind,
} from "./persistent-profile-registry-codec.js";
import type {
  ProfileState,
  ObserveProfileState,
} from "./persistent-profile-registry-types.js";

export interface ProfileRecoveryOptions {
  readonly proxy: AdsPowerProxyInput;
  readonly now: (() => number) | undefined;
}

export interface ProfileRecoveryContext {
  readonly registry: RegistryData;
  readonly remoteProfiles: readonly AdsPowerProfile[];
  readonly secret: Uint8Array;
  readonly options: ProfileRecoveryOptions;
  readonly removeRecord: (record: ProfileRegistryRecord) => void;
  readonly proxyFingerprint: (proxy: AdsPowerProxyInput, secret: Uint8Array) => string;
  readonly proxyFingerprintFromCatalog: (
    profile: AdsPowerProfile,
    secret: Uint8Array,
  ) => string;
  readonly pending: (
    kind: RegistryOperationKind,
    now: (() => number) | undefined,
  ) => NonNullable<ProfileRegistryRecord["pendingOperation"]>;
  readonly readActiveState: (profileId: string) => Promise<ProfileState>;
  readonly observeProfileState: (profileId: string) => ObserveProfileState;
}

/**
 * Recover every pending record in one pass. Each record is evaluated even if
 * an earlier record changed, so a crash with several in-flight operations is
 * repaired atomically on the next acquire.
 */
export async function reconcileRegistry(
  context: ProfileRecoveryContext,
): Promise<boolean> {
  let changed = false;
  const remoteIds = new Set(context.remoteProfiles.map((profile) => profile.profileId));
  for (const record of [...context.registry.profiles]) {
    if (record.adsPowerProfileId !== null && !remoteIds.has(record.adsPowerProfileId)) {
      // A complete catalog is authoritative. A create still in flight has no
      // remote ID yet, so any record with an ID that is absent is stale.
      context.removeRecord(record);
      changed = true;
      continue;
    }
    const result = await reconcilePendingRecord(context, record);
    changed ||= result;
    if (record.pendingOperation === undefined &&
      record.state === "unknown" && record.adsPowerProfileId !== null) {
      // Unknown is a recoverable observation, not a permanent tombstone. A
      // fresh status check can prove the profile is available again or show
      // that another worker still owns it. If the query itself fails, retain
      // unknown and make the next acquire try again.
      const status = await context.readActiveState(record.adsPowerProfileId);
      const recoveredState = status === "inactive"
        ? "ready"
        : status === "active"
          ? "active"
          : undefined;
      if (recoveredState !== undefined) {
        record.state = recoveredState;
        changed = true;
      }
    }
    if (record.pendingOperation === undefined &&
      record.state === "active" && record.adsPowerProfileId !== null) {
      // `active` is only a journaled observation. AdsPower is authoritative on
      // the next process start; repair a stale local active flag without ever
      // stopping, deleting, or otherwise mutating the remote profile.
      const status = await context.readActiveState(record.adsPowerProfileId);
      if (status === "inactive") {
        record.state = "ready";
        changed = true;
      } else if (status === "unknown") {
        record.state = "unknown";
        changed = true;
      }
    }
  }
  const beforeUnknown = context.registry.unknownRemoteProfileIds.length;
  context.registry.unknownRemoteProfileIds = context.registry.unknownRemoteProfileIds.filter((id) =>
    remoteIds.has(id));
  const unknownChanged = beforeUnknown !== context.registry.unknownRemoteProfileIds.length;
  changed ||= unknownChanged;
  return changed;
}

async function reconcilePendingRecord(
  context: ProfileRecoveryContext,
  record: ProfileRegistryRecord,
): Promise<boolean> {
  const operation = record.pendingOperation;
  if (operation === undefined) return false;
  if (operation.kind === "create") {
    const marker = operation.marker ?? record.marker;
    const matches = marker === undefined ? [] : context.remoteProfiles.filter((profile) =>
      profile.remark === marker);
    if (matches.length === 1) {
      record.adsPowerProfileId = matches[0]!.profileId;
      record.state = "ready";
      delete record.pendingOperation;
      record.proxyFingerprint = operation.targetProxyFingerprint ??
        record.proxyFingerprint ?? context.proxyFingerprint(context.options.proxy, context.secret);
      return true;
    }
    // Zero or multiple marker matches cannot prove ownership. Keep the
    // placeholder/ambiguous ID so a later explicit recovery can decide.
    record.state = "unknown";
    return true;
  }
  if (record.adsPowerProfileId === null) {
    record.state = "unknown";
    return true;
  }
  const remote = context.remoteProfiles.find((profile) =>
    profile.profileId === record.adsPowerProfileId);
  if (!remote) return false;
  if (operation.kind === "update") {
    const target = operation.targetProxyFingerprint;
    if (target !== undefined &&
      context.proxyFingerprintFromCatalog(remote, context.secret) === target) {
      record.proxyFingerprint = target;
      record.state = "ready";
      delete record.pendingOperation;
      return true;
    }
    record.state = "unknown";
    return true;
  }
  if (operation.kind === "start") {
    const observed = await context.observeProfileState(remote.profileId);
    if (observed.state === "active" && observed.cdpUrl !== undefined) {
      record.state = "active";
      delete record.pendingOperation;
      return true;
    }
    if (observed.state === "inactive") {
      record.state = "ready";
      delete record.pendingOperation;
      return true;
    }
    record.state = "unknown";
    return true;
  }
  const status = await context.readActiveState(remote.profileId);
  if (operation.kind === "stop") {
    if (status === "inactive") {
      record.state = "ready";
      delete record.pendingOperation;
      return true;
    }
    record.state = "unknown";
    return true;
  }
  // A delete is complete only when the complete profile list proves absence;
  // this branch means the record still appears in that list.
  record.state = "unknown";
  return true;
}
