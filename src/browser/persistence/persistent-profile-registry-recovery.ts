import type { AdsPowerProfile, AdsPowerProxyInput } from "../adspower/index.js";
import type {
  ProfileRegistryRecord,
  RegistryData,
} from "./persistent-profile-registry-codec.js";
import type {
  ProfileState,
  ObserveProfileState,
} from "./persistent-profile-registry-types.js";

export interface ProfileRecoveryOptions {
  readonly proxy: AdsPowerProxyInput;
  readonly now?: () => number;
}

// A timed-out HTTP request may still finish remotely. Allow it to settle
// before treating absence from a fresh, complete catalog as a failed create.
const PENDING_CREATE_SETTLE_MS = 5 * 60_000;

export interface ProfileRecoveryContext {
  readonly supportsTrash?: boolean;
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
      if (context.supportsTrash) {
        // Keep the binding even if this profile is not today's selected proxy.
        // Query its trash entry on acquisition, never infer permanent deletion.
        if (record.pendingOperation?.kind !== "restore") {
          changed ||= record.state !== "trashed" || record.pendingOperation !== undefined;
          record.state = "trashed";
          delete record.pendingOperation;
        }
        continue;
      }
      // A complete catalog is authoritative. A create still in flight has no
      // remote ID yet, so any record with an ID that is absent is stale.
      context.removeRecord(record);
      changed = true;
      continue;
    }
    const result = await reconcilePendingRecord(context, record);
    changed ||= result;
    if (record.state === "trashed" && record.pendingOperation === undefined) {
      // The user may have restored it manually.
      const status = await context.readActiveState(record.adsPowerProfileId!);
      record.state = status === "inactive" ? "ready" : status;
      changed = true;
    }
    if (record.pendingOperation === undefined &&
      (record.state === "unknown" || record.state === "active") &&
      record.adsPowerProfileId !== null) {
      // Local active/unknown values are observations, not ownership. Refresh
      // them once from AdsPower, without changing the remote profile.
      const status = await context.readActiveState(record.adsPowerProfileId);
      const recoveredState = status === "inactive"
        ? "ready"
        : status;
      if (record.state !== recoveredState) {
        record.state = recoveredState;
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
    if (matches.length === 0 && marker !== undefined &&
      record.adsPowerProfileId === null &&
      (context.options.now ?? Date.now)() - operation.startedAt >= PENDING_CREATE_SETTLE_MS) {
      // The caller holds the registry's OS lease throughout create and this
      // recovery, so no other local owner can still be issuing this create.
      // Remove only the absent placeholder, never a remote browser. The next
      // acquisition can then create normally instead of failing forever.
      context.removeRecord(record);
      return true;
    }
    // Recent requests and duplicate/missing markers remain uncertain. Never
    // replace an environment while its creation may still be in flight.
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
  if (operation.kind === "stop" || operation.kind === "restore") {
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
