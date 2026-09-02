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
  ProfileState,
} from "./persistent-profile-registry-types.js";

export interface ProfileLifecycleContext {
  readonly record: ProfileRegistryRecord;
  readonly profileLease: FileLease;
  readonly client: AdsPowerProfileClient;
  readonly secret: Uint8Array;
  readonly now: (() => number) | undefined;
  readonly profileAction: RegistryProfileAction;
  readonly withRegistryLock: <T>(task: () => Promise<T>) => Promise<T>;
  readonly updatePersistedState: (
    logicalProfileId: string,
    state: RegistryLifecycleState,
    operation: PendingProfileOperation | undefined,
  ) => Promise<void>;
  readonly readActiveState: (profileId: string) => Promise<ProfileState>;
  readonly observeProfileState: (profileId: string) => ObserveProfileState;
  readonly pending: (
    kind: RegistryOperationKind,
    now: (() => number) | undefined,
  ) => PendingProfileOperation;
  readonly isRetryableMutationError: (error: unknown) => boolean;
}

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
  const logicalId = record.logicalProfileId;
  let lifecycle: RegistryLifecycleState = "ready";
  let startResult: AdsPowerStartResult | undefined;
  let closed = false;
  let releasePromise: Promise<void> | undefined;
  let startPromise: Promise<AdsPowerStartResult> | undefined;
  let stopPromise: Promise<void> | undefined;
  let lifecycleQueue: Promise<void> = Promise.resolve();

  function enqueueLifecycleMutation<T>(task: () => Promise<T>): Promise<T> {
    // The registry lock serializes processes, but it cannot preserve the
    // invocation order of two methods on this same lease when the first lock
    // attempt is still pending. Keep a local queue so stop cannot observe the
    // initial ready state and return before an earlier start reaches AdsPower.
    const run = lifecycleQueue.then(task);
    lifecycleQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  const lease = {
    logicalProfileId: logicalId,
    profileId: logicalId,
    exitIpHash: record.exitIpHash,
    adsPowerProfileId: remoteId,
    profileAction: context.profileAction,
    phase: "ready" as const,
    requiresReset: false as const,
    get lifecycle(): RegistryLifecycleState { return lifecycle; },
    get state(): RegistryLifecycleState { return lifecycle; },
    start: (options?: AdsPowerStartOptions): Promise<AdsPowerStartResult> => {
      if (startPromise === undefined) {
        startPromise = enqueueLifecycleMutation(startOwnedProfile).catch((error: unknown) => {
          startPromise = undefined;
          throw error;
        });
      }
      return startPromise;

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
          stopPromise = undefined;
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
      if (stopPromise === undefined) {
        stopPromise = enqueueLifecycleMutation(stopOwnedProfile).catch((error: unknown) => {
          stopPromise = undefined;
          throw error;
        });
      }
      return stopPromise;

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
              startPromise = undefined;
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
              lifecycle = "active";
              await context.updatePersistedState(logicalId, "active", undefined);
              throw error;
            }
            // The status query below is authoritative for an ambiguous stop.
          }
          const status = await context.readActiveState(remoteId);
          if (status === "inactive") {
            lifecycle = "ready";
            await context.updatePersistedState(logicalId, "ready", undefined);
            startResult = undefined;
            startPromise = undefined;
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
      releasePromise ??= enqueueLifecycleMutation(releaseOwnedProfile).catch((error: unknown) => {
        releasePromise = undefined;
        throw error;
      });
      return releasePromise;

      async function releaseOwnedProfile(): Promise<void> {
        return context.withRegistryLock(async () => {
          if (closed) return;
          const status = await context.readActiveState(remoteId);
          if (status !== "inactive") {
            lifecycle = status === "active" ? "active" : "unknown";
            await context.updatePersistedState(logicalId, lifecycle, undefined);
            throw new AdsPowerProfileReleaseUnprovenError();
          }
          await context.updatePersistedState(logicalId, "ready", undefined);
          await context.profileLease.release();
          closed = true;
        });
      }
    },
    close: (): Promise<void> => lease.release(),
  } satisfies PersistentProfileLease;
  return Object.freeze(lease);
}
