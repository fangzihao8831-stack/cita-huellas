import { describe, expect, it } from "vitest";

import type {
  AdsPowerCreatedProfile,
  AdsPowerProfile,
  AdsPowerProfileStatus,
  AdsPowerProxyInput,
  AdsPowerStartResult,
} from "../../../src/browser/adspower/index.js";
import { createPublicLease } from "../../../src/browser/persistence/persistent-profile-registry-lifecycle.js";
import type { FileLease } from "../../../src/browser/persistence/persistent-profile-lease.js";
import type {
  PendingProfileOperation,
  ProfileRegistryRecord,
  RegistryLifecycleState,
  RegistryOperationKind,
} from "../../../src/browser/persistence/persistent-profile-registry-codec.js";
import type {
  ProfileLifecycleContext,
} from "../../../src/browser/persistence/persistent-profile-registry-lifecycle.js";
import type { AdsPowerProfileClient } from "../../../src/browser/persistence/persistent-profile-registry-types.js";

describe("AdsPower profile lease lifecycle", () => {
  it("serializes overlapping start then stop calls in invocation order", async () => {
    const logicalProfileId = `profile-${"a".repeat(64)}`;
    const record: ProfileRegistryRecord = {
      logicalProfileId,
      exitIpHash: `sha256:${"b".repeat(64)}`,
      adsPowerProfileId: "remote-1",
      createdAt: 0,
      lastUsedAt: 0,
      accessSequence: 1,
      profileAction: "CREATED",
      state: "ready",
    };
    const calls: string[] = [];
    const active = new Set<string>();
    const client: AdsPowerProfileClient = {
      listAllProfiles: async (): Promise<readonly AdsPowerProfile[]> => [],
      createProfile: async (): Promise<AdsPowerCreatedProfile> => ({
        profileId: "unused",
        profileNo: "unused",
      }),
      updateProfile: async (_profileId: string, _proxy?: AdsPowerProxyInput): Promise<void> => undefined,
      startProfile: async (profileId: string): Promise<AdsPowerStartResult> => {
        calls.push("start");
        active.add(profileId);
        return { profileId, cdpUrl: `http://127.0.0.1/devtools/${profileId}` };
      },
      getProfileStatus: async (profileId: string): Promise<AdsPowerProfileStatus> =>
        active.has(profileId)
          ? {
            profileId,
            status: "ACTIVE",
            cdpUrl: `http://127.0.0.1/devtools/${profileId}`,
          }
          : { profileId, status: "INACTIVE" },
      stopProfile: async (profileId: string): Promise<void> => {
        calls.push("stop");
        active.delete(profileId);
      },
      deleteProfile: async (): Promise<void> => undefined,
    };
    let releaseFirstLock!: () => void;
    let firstLock = true;
    const withRegistryLock = <T>(task: () => Promise<T>): Promise<T> => {
      if (!firstLock) return task();
      firstLock = false;
      return new Promise<T>((resolve, reject) => {
        releaseFirstLock = () => {
          void task().then(resolve, reject);
        };
      });
    };
    const updatePersistedState = async (
      _logicalId: string,
      state: RegistryLifecycleState,
      operation: PendingProfileOperation | undefined,
    ): Promise<void> => {
      record.state = state;
      if (operation === undefined) delete record.pendingOperation;
      else record.pendingOperation = operation;
    };
    const readActiveState = async (profileId: string): Promise<"active" | "inactive" | "unknown"> =>
      (await client.getProfileStatus(profileId)).status === "ACTIVE" ? "active" : "inactive";
    const observeProfileState = async (profileId: string): Promise<{
      readonly state: "active" | "inactive" | "unknown";
      readonly cdpUrl?: string;
    }> => {
      const status = await client.getProfileStatus(profileId);
      return status.status === "ACTIVE"
        ? {
          state: "active",
          ...(status.cdpUrl === undefined ? {} : { cdpUrl: status.cdpUrl }),
        }
        : { state: "inactive" };
    };
    const context: ProfileLifecycleContext = {
      record,
      profileLease: { release: async (): Promise<void> => undefined } satisfies FileLease,
      client,
      secret: Buffer.alloc(32),
      now: () => 0,
      profileAction: "CREATED",
      withRegistryLock,
      updatePersistedState,
      readActiveState,
      observeProfileState,
      pending: (kind: RegistryOperationKind): PendingProfileOperation => ({
        kind,
        startedAt: 0,
        attemptId: "attempt/lifecycle",
      }),
      isRetryableMutationError: () => false,
    };
    const lease = createPublicLease(context);

    const startPromise = lease.start();
    const stopPromise = lease.stop();
    await Promise.resolve();
    releaseFirstLock();
    await Promise.all([startPromise, stopPromise]);

    expect(calls).toEqual(["start", "stop"]);
    expect(lease.lifecycle).toBe("ready");
  });
});
