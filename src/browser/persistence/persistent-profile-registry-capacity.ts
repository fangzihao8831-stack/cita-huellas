import type { AdsPowerProfile } from "../adspower/index.js";
import type { FileLease } from "./persistent-profile-lease.js";
import type {
  PendingProfileOperation,
  ProfileRegistryRecord,
  RegistryData,
  RegistryOperationKind,
} from "./persistent-profile-registry-codec.js";
import { AdsPowerProfileCapacityError } from "./persistent-profile-registry-errors.js";
import type { AdsPowerProfileClient, ProfileState } from "./persistent-profile-registry-types.js";

export interface ProfileCapacityContext {
  readonly registry: RegistryData;
  readonly initialProfiles: readonly AdsPowerProfile[];
  readonly maxProfiles: number;
  readonly protectedIds: ReadonlySet<string>;
  readonly client: AdsPowerProfileClient;
  readonly now: (() => number) | undefined;
  /** `true` reserves one free slot for a create; `false` only trims overflow. */
  readonly requireFreeSlot: boolean;
  readonly preserveRemoteIds: ReadonlySet<string>;
  readonly acquireRemoteProfileLease: (profileId: string) => Promise<FileLease>;
  readonly readActiveState: (profileId: string) => Promise<ProfileState>;
  readonly writeRegistry: () => Promise<void>;
  readonly removeRecord: (record: ProfileRegistryRecord) => void;
  readonly addUnknownRemoteProfile: (profileId: string) => void;
  readonly pending: (
    kind: RegistryOperationKind,
    now: (() => number) | undefined,
  ) => PendingProfileOperation;
  readonly isRetryableMutationError: (error: unknown) => boolean;
}

/**
 * Reconcile the complete remote catalog with the configured limit.
 *
 * The caller owns the registry lock. This helper deliberately re-lists after
 * every successful/ambiguous deletion so a chain of evictions cannot stop at
 * the first removal or make a stale catalog decision.
 */
export async function ensureRemoteCapacity(
  context: ProfileCapacityContext,
): Promise<AdsPowerProfile[]> {
  let profiles = [...context.initialProfiles];
  const capacityBoundary = context.requireFreeSlot
    ? context.maxProfiles
    : context.maxProfiles === Number.MAX_SAFE_INTEGER
      ? Number.POSITIVE_INFINITY
      : context.maxProfiles + 1;
  while (profiles.length >= capacityBoundary) {
    const candidates = profiles
      .filter((profile) => !context.protectedIds.has(profile.profileId))
      .filter((profile) => !context.preserveRemoteIds.has(profile.profileId))
      .filter((profile) => !context.registry.unknownRemoteProfileIds.includes(profile.profileId))
      .sort(compareLeastRecentRemote);
    let evicted = false;
    for (const candidate of candidates) {
      const mapped = context.registry.profiles.find((record) =>
        record.adsPowerProfileId === candidate.profileId);
      if (mapped && [
        "unknown", "active", "creating", "updating", "starting", "stopping", "deleting", "restoring",
      ].includes(mapped.state)) continue;

      let candidateLease: FileLease;
      try {
        candidateLease = await context.acquireRemoteProfileLease(candidate.profileId);
      } catch (error) {
        if (error instanceof Error && error.message === "PERSISTENT_PROFILE_IN_USE") continue;
        throw error;
      }
      try {
        const status = await context.readActiveState(candidate.profileId);
        if (status !== "inactive") {
          if (status === "active" && mapped) mapped.state = "active";
          if (status === "unknown") {
            markUnknown(context, candidate.profileId, mapped);
          }
          if (mapped || status === "unknown") await context.writeRegistry();
          continue;
        }
        if (mapped) {
          mapped.state = "deleting";
          mapped.pendingOperation = context.pending("delete", context.now);
          await context.writeRegistry();
        }
        if (candidateLease.isActuallyHeld !== true) {
          markUnknown(context, candidate.profileId, mapped);
          await context.writeRegistry();
          continue;
        }
        try {
          await context.client.deleteProfile(candidate.profileId);
        } catch (error) {
          if (!context.isRetryableMutationError(error)) {
            // A definitive rejection means the remote profile remains owned
            // in its previous stable state; it is eligible for a later retry.
            if (mapped) {
              mapped.state = "ready";
              delete mapped.pendingOperation;
              await context.writeRegistry();
            }
            continue;
          }
          let afterError: readonly AdsPowerProfile[];
          try {
            afterError = await context.client.listAllProfiles();
          } catch {
            markUnknown(context, candidate.profileId, mapped);
            await context.writeRegistry();
            continue;
          }
          if (afterError.some((profile) => profile.profileId === candidate.profileId)) {
            markUnknown(context, candidate.profileId, mapped);
            await context.writeRegistry();
            continue;
          }
          // Complete-list absence proves that an ambiguous delete succeeded.
        }
        // Always refresh the full catalog before counting the next slot.
        try {
          profiles = [...await context.client.listAllProfiles()];
        } catch {
          markUnknown(context, candidate.profileId, mapped);
          await context.writeRegistry();
          continue;
        }
        if (profiles.some((profile) => profile.profileId === candidate.profileId)) {
          markUnknown(context, candidate.profileId, mapped);
          await context.writeRegistry();
          continue;
        }
        if (mapped) {
          if (context.client.findTrashedProfile && context.client.restoreProfile) {
            mapped.state = "trashed";
            delete mapped.pendingOperation;
          } else context.removeRecord(mapped);
        }
        context.registry.unknownRemoteProfileIds = context.registry.unknownRemoteProfileIds.filter((id) =>
          id !== candidate.profileId);
        await context.writeRegistry();
        evicted = true;
        break;
      } finally {
        await candidateLease.release().catch(() => undefined);
      }
    }
    if (!evicted) throw new AdsPowerProfileCapacityError();
  }
  return profiles;
}

function markUnknown(
  context: ProfileCapacityContext,
  profileId: string,
  mapped: ProfileRegistryRecord | undefined,
): void {
  // A mapped record already carries the remote ID and its `unknown` state.
  // Adding that same ID to the external-ID set violates the codec invariant.
  if (mapped) mapped.state = "unknown";
  else context.addUnknownRemoteProfile(profileId);
}

/** Stable LRU ordering required for externally-created AdsPower profiles. */
export function compareLeastRecentRemote(
  left: AdsPowerProfile,
  right: AdsPowerProfile,
): number {
  return compareOptionalTimestamp(left.lastOpenTime, right.lastOpenTime) ||
    compareOptionalTimestamp(left.createdTime, right.createdTime) ||
    compareStableId(left.profileId, right.profileId);
}

function compareOptionalTimestamp(left: number | undefined, right: number | undefined): number {
  // AdsPower omits these fields for some manually-created profiles. Treat a
  // missing value as older than any valid timestamp, then use the next field
  // and finally the stable remote ID to make every ordering deterministic.
  return (left ?? -1) - (right ?? -1);
}

function compareStableId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
