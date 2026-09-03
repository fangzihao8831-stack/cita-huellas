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
  it("refuses to discard a protected created profile before any lifecycle mutation", async () => {
    const harness = createImmediateHarness(new Set(["remote-immediate"]));

    await expect(harness.lease.discardIfUnused?.()).rejects.toThrow(
      "ADSPOWER_PROFILE_DISCARD_PROTECTED",
    );
    expect(harness.calls).toEqual([]);
    expect(harness.lease.lifecycle).toBe("ready");
  });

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
      protectedProfileIds: new Set(),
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

  it("does not reuse a pre-interleave start result for start-stop-start", async () => {
    const harness = createImmediateHarness();
    const firstStart = harness.lease.start();
    const stop = harness.lease.stop();
    const secondStart = harness.lease.start();

    const [firstResult, , secondResult] = await Promise.all([firstStart, stop, secondStart]);
    expect(firstResult).not.toBe(secondResult);
    expect(harness.calls).toEqual(["start", "stop", "start"]);
    expect(harness.lease.lifecycle).toBe("active");
    await harness.lease.stop();
    await harness.lease.release();
  });

  it("does not reuse a pre-interleave stop result for stop-start-stop", async () => {
    const harness = createImmediateHarness();
    const firstStop = harness.lease.stop();
    const start = harness.lease.start();
    const secondStop = harness.lease.stop();

    await Promise.all([firstStop, start, secondStop]);
    expect(harness.calls).toEqual(["start", "stop"]);
    expect(harness.lease.lifecycle).toBe("ready");
    await harness.lease.release();
  });

  it("does not let a start queued after release return an old success", async () => {
    const harness = createImmediateHarness();
    const firstStart = harness.lease.start();
    const stop = harness.lease.stop();
    const release = harness.lease.release();
    const secondStart = harness.lease.start();

    await firstStart;
    await stop;
    await release;
    await expect(secondStart).rejects.toThrow("PERSISTENT_PROFILE_RELEASE_UNPROVEN");
    expect(harness.calls).toEqual(["start", "stop"]);
    expect(harness.lease.lifecycle).toBe("ready");
  });
});

function createImmediateHarness(protectedProfileIds: ReadonlySet<string> = new Set()): {
  readonly lease: ReturnType<typeof createPublicLease>;
  readonly calls: string[];
} {
  const logicalProfileId = `profile-${"c".repeat(64)}`;
  const record: ProfileRegistryRecord = {
    logicalProfileId,
    exitIpHash: `sha256:${"d".repeat(64)}`,
    adsPowerProfileId: "remote-immediate",
    createdAt: 0,
    lastUsedAt: 0,
    accessSequence: 1,
    profileAction: "CREATED",
    state: "ready",
  };
  const calls: string[] = [];
  const active = new Set<string>();
  let startNumber = 0;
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
      startNumber += 1;
      return { profileId, cdpUrl: `http://127.0.0.1/devtools/${startNumber}` };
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
    protectedProfileIds,
    withRegistryLock: async <T>(task: () => Promise<T>): Promise<T> => task(),
    updatePersistedState,
    readActiveState,
    observeProfileState,
    pending: (kind: RegistryOperationKind): PendingProfileOperation => ({
      kind,
      startedAt: 0,
      attemptId: "attempt/lifecycle-immediate",
    }),
    isRetryableMutationError: () => false,
  };
  return { lease: createPublicLease(context), calls };
}
