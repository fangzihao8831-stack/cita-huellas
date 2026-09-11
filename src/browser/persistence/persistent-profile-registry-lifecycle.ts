import type {
  AdsPowerProfileStatus,
  AdsPowerStartOptions,
  AdsPowerStartResult,
} from "../adspower/index.js";
import type { FileLease } from "./persistent-profile-lease.js";
import type {
  PendingProfileOperation,
  ProfileRegistryRecord,
  RegistryLifecycleState,
  RegistryOperationKind,
  RegistryProfileAction,
} from "./persistent-profile-registry-codec.js";
import {
  AdsPowerProfileInUseError,
  AdsPowerProfileReleaseUnprovenError,
  AdsPowerProfileUnknownStateError,
} from "./persistent-profile-registry-errors.js";
import type {
  AdsPowerProfileClient,
  ObserveProfileState,
  PersistentProfileLease,
  ProfileIdentityRekeyResult,
  ProfileState,
} from "./persistent-profile-registry-types.js";

export interface ProfileLifecycleContext {
  readonly record: ProfileRegistryRecord;
  readonly profileLease: FileLease;
  readonly client: AdsPowerProfileClient;
  readonly secret: Uint8Array;
  readonly now: (() => number) | undefined;
  readonly profileAction: RegistryProfileAction;
  /** The normalized protection list for this acquire operation. */
  readonly protectedProfileIds: ReadonlySet<string>;
  readonly withRegistryLock: <T>(task: () => Promise<T>) => Promise<T>;
  readonly updatePersistedState: (
    logicalProfileId: string,
    state: RegistryLifecycleState,
    operation: PendingProfileOperation | undefined,
  ) => Promise<void>;
  readonly readActiveState: (profileId: string) => Promise<ProfileState>;
  readonly observeProfileState: (profileId: string) => ObserveProfileState;
  /** Runs under the registry lock and changes the logical identity by remote ID. */
  readonly rekeyPersistedIdentity?: (
    logicalProfileId: string,
    remoteProfileId: string,
    exitAddress: string,
  ) => Promise<ProfileIdentityRekeyResult>;
  /** Runs under the registry lock and removes a proven-unused remote profile. */
  readonly discardPersistedProfile?: (
    logicalProfileId: string,
    remoteProfileId: string,
    protectedProfileIds: ReadonlySet<string>,
    requireCreated: boolean,
    profileLease: FileLease,
  ) => Promise<void>;
  readonly pending: (
    kind: RegistryOperationKind,
    now: (() => number) | undefined,
  ) => PendingProfileOperation;
  readonly isRetryableMutationError: (error: unknown) => boolean;
}

type LifecycleMutationKind =
  | "start"
  | "stop"
  | "release"
  | "rekey"
  | "discard"
  | "discard-rejection";

/**
 * Expose the single-owner AdsPower lease to the runtime boundary. The remote
 * profile lease remains held until release proves the profile is inactive.
 */
export function createPublicLease(
  context: ProfileLifecycleContext,
): PersistentProfileLease {
  const record = context.record;
  if (record.adsPowerProfileId === null) throw new AdsPowerProfileUnknownStateError();
  const remoteId = record.adsPowerProfileId;
  let logicalId = record.logicalProfileId;
  let exitIpHash = record.exitIpHash;
  let lifecycle: RegistryLifecycleState = "ready";
  let startResult: AdsPowerStartResult | undefined;
  let closed = false;
  // Remote deletion and registry removal happen before releasing the local
  // file lease. If that final release is interrupted, a retry must finish
  // only the release rather than re-entering the delete state machine.
  let deletionComplete = false;
  let ownedProfileLease = context.profileLease;
  let lifecycleQueue: Promise<void> = Promise.resolve();
  let inFlightMutation: {
    readonly kind: LifecycleMutationKind;
    readonly promise: Promise<unknown>;
  } | undefined;
  let rejectionDiscardInFlight: Promise<void> | undefined;
  let rejectionIntentRequested = false;
  let lastRejectionFailure: unknown;
  let rejectionFailureRecorded = false;
  let exclusiveReleasePromise: Promise<void> | undefined;
  let exclusiveReleaseSucceeded = false;

  function enqueueLifecycleMutation<T>(task: () => Promise<T>): Promise<T> {
    // The registry lock serializes processes, but it cannot preserve the
    // invocation order of two methods on this same lease when the first lock
    // attempt is still pending. Keep a local queue so stop cannot observe the
    // initial ready state and return before an earlier start reaches AdsPower.
    const run = lifecycleQueue.then(task);
    lifecycleQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  function enqueueOrJoin<T>(
    kind: LifecycleMutationKind,
    task: () => Promise<T>,
  ): Promise<T> {
    // Join only the currently in-flight operation of the same kind. Once a
    // different method is queued, a later call must become a new queue item
    // even if the first operation has not settled yet.
    if (inFlightMutation?.kind === kind) {
      return inFlightMutation.promise as Promise<T>;
    }
    const run = enqueueLifecycleMutation(task);
    inFlightMutation = { kind, promise: run };
    void run.then(
      () => clearInFlight(run),
      () => clearInFlight(run),
    );
    return run;
  }

  function clearInFlight(promise: Promise<unknown>): void {
    if (inFlightMutation?.promise === promise) inFlightMutation = undefined;
  }

  function trackRejectionDiscard(promise: Promise<void>): Promise<void> {
    const tracked = promise.then(
      () => {
        lastRejectionFailure = undefined;
        rejectionFailureRecorded = false;
      },
      (error: unknown) => {
        lastRejectionFailure = error;
        rejectionFailureRecorded = true;
        throw error;
      },
    );
    rejectionDiscardInFlight = tracked;
    void tracked.then(
      () => clearRejectionDiscard(tracked),
      () => clearRejectionDiscard(tracked),
    );
    return tracked;
  }

  function clearRejectionDiscard(promise: Promise<void>): void {
    if (rejectionDiscardInFlight === promise) rejectionDiscardInFlight = undefined;
  }

  async function waitForRejectionCleanup(): Promise<void> {
    if (deletionComplete) return;
    if (rejectionDiscardInFlight !== undefined) {
      await rejectionDiscardInFlight;
      if (deletionComplete) return;
    }
    if (rejectionFailureRecorded) throw lastRejectionFailure;
    throw new Error("ADSPOWER_PROFILE_DISCARD_REQUIRED");
  }

  async function releaseExclusiveLease(): Promise<void> {
    if (exclusiveReleaseSucceeded) return;
    if (exclusiveReleasePromise === undefined) {
      let attempt: Promise<void>;
      try {
        attempt = ownedProfileLease.release();
      } catch (error) {
        attempt = Promise.reject(error);
      }
      let tracked!: Promise<void>;
      tracked = attempt.then(
        () => {
          exclusiveReleaseSucceeded = true;
        },
        (error: unknown) => {
          if (exclusiveReleasePromise === tracked) exclusiveReleasePromise = undefined;
          throw error;
        },
      );
      exclusiveReleasePromise = tracked;
    }
    await exclusiveReleasePromise;
  }

  async function ensureExclusiveLeaseForDelete(): Promise<void> {
    if (ownedProfileLease.isActuallyHeld === true) return;
    const reacquire = ownedProfileLease.reacquire;
    if (reacquire === undefined) {
      throw new Error("PERSISTENT_PROFILE_LEASE_REACQUIRE_UNAVAILABLE");
    }
    const reacquired = await reacquire();
    if (reacquired.isActuallyHeld !== true) {
      await reacquired.release().catch(() => undefined);
      throw new Error("PERSISTENT_PROFILE_LEASE_OWNERSHIP_UNPROVEN");
    }
    ownedProfileLease = reacquired;
    exclusiveReleasePromise = undefined;
    exclusiveReleaseSucceeded = false;
  }

  async function stopBeforeDiscard(): Promise<void> {
    if (lifecycle === "ready") {
      const status = await context.readActiveState(remoteId);
      if (status !== "inactive") {
        lifecycle = status === "active" ? "active" : "unknown";
        throw new AdsPowerProfileUnknownStateError();
      }
      return;
    }
    if (lifecycle !== "active" && lifecycle !== "starting" && lifecycle !== "unknown") {
      throw new AdsPowerProfileUnknownStateError();
    }
    if (lifecycle === "unknown") {
      const status = await context.readActiveState(remoteId);
      if (status === "inactive") {
        lifecycle = "ready";
        startResult = undefined;
      } else {
        throw new AdsPowerProfileUnknownStateError();
      }
    }
    lifecycle = "stopping";
    await context.updatePersistedState(
      logicalId,
      "stopping",
      context.pending("stop", context.now),
    );
    try {
      await context.client.stopProfile(remoteId);
    } catch (error) {
      if (!context.isRetryableMutationError(error)) {
        // AdsPower rejects stop when CDP shutdown has already closed the
        // browser. Confirm remote inactivity instead of retrying that error
        // forever or assuming the profile is still active.
        const observed = await context.readActiveState(remoteId);
        lifecycle = observed === "inactive" ? "ready" : observed;
        await context.updatePersistedState(logicalId, lifecycle, undefined);
        if (observed === "inactive") {
          startResult = undefined;
          return;
        }
        throw error;
      }
    }
    const status = await context.readActiveState(remoteId);
    if (status !== "inactive") {
      lifecycle = "unknown";
      await context.updatePersistedState(
        logicalId,
        "unknown",
        context.pending("stop", context.now),
      );
      throw new AdsPowerProfileUnknownStateError();
    }
    lifecycle = "ready";
    startResult = undefined;
    await context.updatePersistedState(logicalId, "ready", undefined);
  }

  async function discardOwnedProfile(requireCreated: boolean): Promise<void> {
    let releaseAfterDelete = false;
    await context.withRegistryLock(async () => {
      if (closed) {
        if (deletionComplete) return;
        throw new Error("ADSPOWER_PROFILE_DISCARD_LEASE_RELEASED");
      }
      if (deletionComplete) {
        releaseAfterDelete = true;
        return;
      }
      if (requireCreated && context.profileAction !== "CREATED") {
        throw new Error("ADSPOWER_PROFILE_DISCARD_FORBIDDEN");
      }
      if (context.protectedProfileIds.has(remoteId)) {
        // Protection is checked before even writing a delete/stop journal.
        // The profile may have been marked protected after it was created,
        // so this guard must live on the lease as well as in the registry.
        throw new Error("ADSPOWER_PROFILE_DISCARD_PROTECTED");
      }
      if (context.discardPersistedProfile === undefined) {
        throw new Error("ADSPOWER_PROFILE_DISCARD_UNAVAILABLE");
      }
      await stopBeforeDiscard();
      await ensureExclusiveLeaseForDelete();
      lifecycle = "deleting";
      await context.updatePersistedState(
        logicalId,
        "deleting",
        context.pending("delete", context.now),
      );
      try {
        await context.discardPersistedProfile(
          logicalId,
          remoteId,
          context.protectedProfileIds,
          requireCreated,
          ownedProfileLease,
        );
      } catch (error) {
        lifecycle = "unknown";
        await context.updatePersistedState(
          logicalId,
          "unknown",
          context.pending("delete", context.now),
        ).catch(() => undefined);
        throw error;
      }
      deletionComplete = true;
      releaseAfterDelete = true;
    });
    if (releaseAfterDelete) {
      await releaseExclusiveLease();
      closed = true;
    }
  }

  const lease = {
    get logicalProfileId(): string { return logicalId; },
    get profileId(): string { return logicalId; },
    get exitIpHash(): string { return exitIpHash; },
    adsPowerProfileId: remoteId,
    profileAction: context.profileAction,
    phase: "ready" as const,
    requiresReset: false as const,
    get lifecycle(): RegistryLifecycleState { return lifecycle; },
    get state(): RegistryLifecycleState { return lifecycle; },
    get isActuallyHeld(): boolean { return ownedProfileLease.isActuallyHeld === true; },
    start: (options?: AdsPowerStartOptions): Promise<AdsPowerStartResult> => {
      return enqueueOrJoin("start", startOwnedProfile);

      async function startOwnedProfile(): Promise<AdsPowerStartResult> {
        return context.withRegistryLock(async () => {
          if (closed) throw new AdsPowerProfileReleaseUnprovenError();
          if (lifecycle === "active" && startResult !== undefined) return startResult;
          if (lifecycle === "unknown") {
            const observed = await context.observeProfileState(remoteId);
            if (observed.state === "active" && observed.cdpUrl !== undefined) {
              startResult = { profileId: remoteId, cdpUrl: observed.cdpUrl };
              lifecycle = "active";
              await context.updatePersistedState(logicalId, "active", undefined);
              return startResult;
            }
            if (observed.state === "inactive") {
              lifecycle = "ready";
              await context.updatePersistedState(logicalId, "ready", undefined);
            } else {
              throw new AdsPowerProfileUnknownStateError();
            }
          }
          if (lifecycle !== "ready") throw new AdsPowerProfileUnknownStateError();
          lifecycle = "starting";
          await context.updatePersistedState(
            logicalId,
            "starting",
            context.pending("start", context.now),
          );
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const result = await context.client.startProfile(remoteId, options);
              startResult = result;
              lifecycle = "active";
              await context.updatePersistedState(logicalId, "active", undefined);
              return result;
            } catch (error) {
              if (!context.isRetryableMutationError(error)) {
                lifecycle = "ready";
                await context.updatePersistedState(logicalId, "ready", undefined);
                throw error;
              }
              const observed = await context.observeProfileState(remoteId);
              if (observed.state === "active" && observed.cdpUrl !== undefined) {
                startResult = { profileId: remoteId, cdpUrl: observed.cdpUrl };
                lifecycle = "active";
                await context.updatePersistedState(logicalId, "active", undefined);
                return startResult;
              }
              if (observed.state === "inactive" && attempt === 0) {
                lifecycle = "ready";
                await context.updatePersistedState(logicalId, "ready", undefined);
                lifecycle = "starting";
                await context.updatePersistedState(
                  logicalId,
                  "starting",
                  context.pending("start", context.now),
                );
                continue;
              }
              lifecycle = "unknown";
              await context.updatePersistedState(
                logicalId,
                "unknown",
                context.pending("start", context.now),
              );
              if (observed.state === "active") {
                throw new AdsPowerProfileUnknownStateError();
              }
              throw error;
            }
          }
          throw new AdsPowerProfileUnknownStateError();
        });
      }
    },
    stop: (): Promise<void> => {
      return enqueueOrJoin("stop", stopOwnedProfile);

      async function stopOwnedProfile(): Promise<void> {
        return context.withRegistryLock(async () => {
          if (closed) return;
          if (lifecycle === "ready") return;
          if (lifecycle !== "active" && lifecycle !== "starting" && lifecycle !== "unknown") {
            throw new AdsPowerProfileUnknownStateError();
          }
          if (lifecycle === "unknown") {
            const observed = await context.readActiveState(remoteId);
            if (observed === "inactive") {
              lifecycle = "ready";
              await context.updatePersistedState(logicalId, "ready", undefined);
              startResult = undefined;
              return;
            }
            if (observed === "unknown") {
              await context.updatePersistedState(
                logicalId,
                "unknown",
                context.pending("stop", context.now),
              );
              throw new AdsPowerProfileUnknownStateError();
            }
          }
          lifecycle = "stopping";
          await context.updatePersistedState(
            logicalId,
            "stopping",
            context.pending("stop", context.now),
          );
          try {
            await context.client.stopProfile(remoteId);
          } catch (error) {
            if (!context.isRetryableMutationError(error)) {
              // A rejected stop can mean the browser is already closed.
              // Only an authoritative inactive status completes this step.
              const observed = await context.readActiveState(remoteId);
              lifecycle = observed === "inactive" ? "ready" : observed;
              await context.updatePersistedState(logicalId, lifecycle, undefined);
              if (observed === "inactive") {
                startResult = undefined;
                return;
              }
              throw error;
            }
            // The status query below is authoritative for an ambiguous stop.
          }
          const status = await context.readActiveState(remoteId);
          if (status === "inactive") {
            lifecycle = "ready";
            await context.updatePersistedState(logicalId, "ready", undefined);
            startResult = undefined;
            return;
          }
          lifecycle = "unknown";
          await context.updatePersistedState(
            logicalId,
            "unknown",
            context.pending("stop", context.now),
          );
          throw new AdsPowerProfileUnknownStateError();
        });
      }
    },
    release: (): Promise<void> => {
      return enqueueOrJoin("release", releaseOwnedProfile);

      async function releaseOwnedProfile(): Promise<void> {
        await context.withRegistryLock(async () => {
          if (closed) return;
          const status = await context.readActiveState(remoteId);
          if (status !== "inactive") {
            lifecycle = status === "active" ? "active" : "unknown";
            await context.updatePersistedState(logicalId, lifecycle, undefined);
            throw new AdsPowerProfileReleaseUnprovenError();
          }
          await context.updatePersistedState(logicalId, "ready", undefined);
        });
        if (closed) return;
        await releaseExclusiveLease();
        // A rejection may have arrived while the ordinary release was in
        // flight. Its destructive cleanup now owns the release boundary; do
        // not report success until that cleanup reaches a proven terminal
        // state. If deletion fails, `closed` remains false so the same owner
        // can retry with the lease still reachable.
        if (rejectionIntentRequested) await waitForRejectionCleanup();
        closed = true;
      }
    },
    rekeyToExitAddress: (exitAddress: string): Promise<ProfileIdentityRekeyResult> => {
      return enqueueOrJoin("rekey", rekeyOwnedProfile);

      async function rekeyOwnedProfile(): Promise<ProfileIdentityRekeyResult> {
        return context.withRegistryLock(async () => {
          if (closed) throw new AdsPowerProfileReleaseUnprovenError();
          if (context.profileAction !== "CREATED") {
            throw new Error("ADSPOWER_PROFILE_REKEY_FORBIDDEN");
          }
          if (lifecycle !== "active") {
            throw new AdsPowerProfileUnknownStateError();
          }
          if (context.rekeyPersistedIdentity === undefined) {
            throw new Error("ADSPOWER_PROFILE_REKEY_UNAVAILABLE");
          }
          const result = await context.rekeyPersistedIdentity(
            logicalId,
            remoteId,
            exitAddress,
          );
          if (result.kind === "REKEYED") {
            logicalId = result.logicalProfileId;
            exitIpHash = result.exitIpHash;
          }
          return result;
        });
      }
    },
    discardIfUnused: (): Promise<void> => {
      return enqueueOrJoin("discard", () => discardOwnedProfile(true));
    },
    /** Delete the current route's Profile after a definitive rejection or Shadow Ban. */
    discardForRejection: (): Promise<void> => {
      rejectionIntentRequested = true;
      if (rejectionDiscardInFlight !== undefined) return rejectionDiscardInFlight;
      // Rejection is stronger than every queued lifecycle operation. Enter
      // the registry mutex directly so a generic release waiting on the
      // exclusive file lease cannot close this handle before deletion settles.
      return trackRejectionDiscard(discardOwnedProfile(false));
    },
    close: (): Promise<void> => lease.release(),
  } satisfies PersistentProfileLease;
  return Object.freeze(lease);
}
