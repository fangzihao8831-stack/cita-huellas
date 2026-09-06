import { mkdtemp, rm } from "node:fs/promises";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type {
  AdsPowerCreatedProfile,
  AdsPowerProfile,
  AdsPowerProfileStatus,
  AdsPowerProxyInput,
  AdsPowerStartResult,
} from "../../../src/browser/adspower/index.js";
import { createPublicLease } from "../../../src/browser/persistence/persistent-profile-registry-lifecycle.js";
import {
  acquireFileLease,
  type FileLease,
} from "../../../src/browser/persistence/persistent-profile-lease.js";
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
      profileLease: {
        isActuallyHeld: true,
        release: async (): Promise<void> => undefined,
      } satisfies FileLease,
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

  it("retries lease release after remote deletion and registry removal already completed", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-profile-lifecycle-release-"));
    const resourceKey = join(root, ".ipc-profile", "remote-delete-release");
    const profileLease = await acquireFileLease(resourceKey, {
      busyError: "PERSISTENT_PROFILE_IN_USE",
      endpointSecret: Buffer.alloc(32, 7),
      waitMilliseconds: 0,
    });
    const close = vi.spyOn(Server.prototype, "close").mockImplementationOnce(
      function (this: Server, callback?: (error?: Error) => void): Server {
        // Exercise the actual IPC lease with a failed first close while its
        // endpoint is still listening. The next lifecycle retry must invoke
        // the real close rather than reuse a permanently rejected Promise.
        callback?.(new Error("FILE_LEASE_RELEASE_FAILED"));
        return this;
      },
    );
    const logicalProfileId = `profile-${"e".repeat(64)}`;
    const record: ProfileRegistryRecord = {
      logicalProfileId,
      exitIpHash: `sha256:${"f".repeat(64)}`,
      adsPowerProfileId: "remote-delete-release",
      createdAt: 0,
      lastUsedAt: 0,
      accessSequence: 1,
      profileAction: "REUSED",
      state: "ready",
    };
    let releaseCalls = 0;
    let discardCalls = 0;
    const trackedProfileLease: FileLease = {
      get isActuallyHeld(): boolean { return profileLease.isActuallyHeld; },
      release: async () => {
        releaseCalls += 1;
        return profileLease.release();
      },
      reacquire: async () => profileLease.reacquire!(),
    };
    const context: ProfileLifecycleContext = {
      ...createImmediateHarness().context,
      record,
      profileLease: trackedProfileLease,
      profileAction: "REUSED",
      discardPersistedProfile: async () => { discardCalls += 1; },
    };
    const lease = createPublicLease(context);

    try {
      await expect(lease.discardForRejection?.()).rejects.toThrow(
        "PERSISTENT_PROFILE_LEASE_OWNERSHIP_LOST",
      );
      await expect(lease.discardForRejection?.()).resolves.toBeUndefined();

      expect(discardCalls).toBe(1);
      expect(releaseCalls).toBe(2);
      expect(lease.lifecycle).toBe("deleting");

      // The real endpoint is now gone, so another worker can safely acquire
      // and release the same profile lease key.
      const reacquired = await acquireFileLease(resourceKey, {
        busyError: "PERSISTENT_PROFILE_IN_USE",
        endpointSecret: Buffer.alloc(32, 7),
        waitMilliseconds: 0,
      });
      await reacquired.release();
    } finally {
      close.mockRestore();
      await profileLease.release().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lets a rejection discard settle before a generic release gate completes", async () => {
    const harness = createImmediateHarness();
    const order: string[] = [];
    let releaseProfile!: () => void;
    const releaseGate = new Promise<void>((resolve) => { releaseProfile = resolve; });
    let releasePromise: Promise<void> | undefined;
    const release = vi.fn(() => releasePromise ??= (async () => {
      order.push("release-start");
      await releaseGate;
      order.push("release-end");
    })());
    let discardCalls = 0;
    const lease = createPublicLease({
      ...harness.context,
      profileAction: "REUSED",
      profileLease: {
        isActuallyHeld: true,
        release,
      } satisfies FileLease,
      discardPersistedProfile: async () => {
        discardCalls += 1;
        order.push("discard");
      },
    });

    const genericRelease = lease.release();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    const rejectionDiscard = lease.discardForRejection!();

    await vi.waitFor(() => expect(discardCalls).toBe(1));
    expect(order).toEqual(["release-start", "discard"]);

    releaseProfile();
    await expect(Promise.all([genericRelease, rejectionDiscard])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(order).toEqual(["release-start", "discard", "release-end"]);
    expect(discardCalls).toBe(1);
  });

  it("retains the lease when a late rejection delete fails during generic release", async () => {
    const harness = createImmediateHarness();
    let releaseProfile!: () => void;
    const releaseGate = new Promise<void>((resolve) => { releaseProfile = resolve; });
    let releasePromise: Promise<void> | undefined;
    const release = vi.fn(() => releasePromise ??= (async () => {
      await releaseGate;
    })());
    let discardCalls = 0;
    const discardFailure = new Error("DELETE_FAILED");
    const lease = createPublicLease({
      ...harness.context,
      profileAction: "REUSED",
      profileLease: {
        isActuallyHeld: true,
        release,
      } satisfies FileLease,
      discardPersistedProfile: async () => {
        discardCalls += 1;
        if (discardCalls === 1) throw discardFailure;
      },
    });

    let genericSettled = false;
    const genericRelease = lease.release();
    void genericRelease.then(
      () => { genericSettled = true; },
      () => { genericSettled = true; },
    );
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    const firstDiscard = lease.discardForRejection!();

    await expect(firstDiscard).rejects.toBe(discardFailure);
    expect(genericSettled).toBe(false);
    expect(lease.lifecycle).toBe("unknown");

    releaseProfile();
    await expect(genericRelease).rejects.toBe(discardFailure);

    await expect(lease.discardForRejection!()).resolves.toBeUndefined();
    expect(discardCalls).toBe(2);
    expect(release).toHaveBeenCalledOnce();
  });

  it("does not retry a late rejection delete after a competitor acquires the released lease", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-profile-lifecycle-competitor-"));
    const resourceKey = join(root, ".ipc-profile", "remote-competitor");
    const physicalLease = await acquireFileLease(resourceKey, {
      busyError: "PERSISTENT_PROFILE_IN_USE",
      endpointSecret: Buffer.alloc(32, 17),
      waitMilliseconds: 0,
    });
    let releaseProfile!: () => void;
    const releaseGate = new Promise<void>((resolve) => { releaseProfile = resolve; });
    let deleteCount = 0;
    const deleteOwnership: boolean[] = [];
    const deleteFailure = new Error("DELETE_FAILED");
    const trackedLease: FileLease = {
      get isActuallyHeld(): boolean { return physicalLease.isActuallyHeld === true; },
      release: vi.fn(async () => {
        await releaseGate;
        await physicalLease.release();
      }),
      reacquire: async () => physicalLease.reacquire!(),
    } as FileLease;
    const harness = createImmediateHarness();
    const lease = createPublicLease({
      ...harness.context,
      profileAction: "REUSED",
      profileLease: trackedLease,
      discardPersistedProfile: async (...args: unknown[]) => {
        const candidateLease = args[4] as { readonly isActuallyHeld?: boolean } | undefined;
        deleteOwnership.push(candidateLease?.isActuallyHeld === true);
        deleteCount += 1;
        if (deleteCount === 1) throw deleteFailure;
      },
    });

    try {
      const genericRelease = lease.release();
      await vi.waitFor(() => expect(trackedLease.release).toHaveBeenCalledOnce());
      const firstDiscard = lease.discardForRejection!();

      await expect(firstDiscard).rejects.toBe(deleteFailure);
      expect(deleteOwnership).toEqual([true]);
      releaseProfile();
      await expect(genericRelease).rejects.toBe(deleteFailure);

      const competitor = await acquireFileLease(resourceKey, {
        busyError: "PERSISTENT_PROFILE_IN_USE",
        endpointSecret: Buffer.alloc(32, 17),
        waitMilliseconds: 0,
      });
      try {
        await expect(lease.discardForRejection!()).rejects.toThrow("PERSISTENT_PROFILE_IN_USE");
        expect(deleteOwnership).toEqual([true]);
        expect(lease.lifecycle).toBe("ready");
      } finally {
        await competitor.release();
      }
    } finally {
      await physicalLease.release().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reacquires a released lease before a successful late rejection retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-profile-lifecycle-reacquire-"));
    const resourceKey = join(root, ".ipc-profile", "remote-reacquire");
    const physicalLease = await acquireFileLease(resourceKey, {
      busyError: "PERSISTENT_PROFILE_IN_USE",
      endpointSecret: Buffer.alloc(32, 19),
      waitMilliseconds: 0,
    });
    let releaseProfile!: () => void;
    const releaseGate = new Promise<void>((resolve) => { releaseProfile = resolve; });
    let deleteCount = 0;
    const deleteOwnership: boolean[] = [];
    const trackedLease: FileLease = {
      get isActuallyHeld(): boolean { return physicalLease.isActuallyHeld === true; },
      release: vi.fn(async () => {
        await releaseGate;
        await physicalLease.release();
      }),
      reacquire: async () => physicalLease.reacquire!(),
    } as FileLease;
    const harness = createImmediateHarness();
    const deleteFailure = new Error("DELETE_FAILED");
    const lease = createPublicLease({
      ...harness.context,
      profileAction: "REUSED",
      profileLease: trackedLease,
      discardPersistedProfile: async (...args: unknown[]) => {
        const candidateLease = args[4] as { readonly isActuallyHeld?: boolean } | undefined;
        deleteOwnership.push(candidateLease?.isActuallyHeld === true);
        deleteCount += 1;
        if (deleteCount === 1) throw deleteFailure;
      },
    });

    try {
      const genericRelease = lease.release();
      await vi.waitFor(() => expect(trackedLease.release).toHaveBeenCalledOnce());
      await expect(lease.discardForRejection!()).rejects.toBe(deleteFailure);
      releaseProfile();
      await expect(genericRelease).rejects.toBe(deleteFailure);
      expect(physicalLease.isActuallyHeld).toBe(false);

      await expect(lease.discardForRejection!()).resolves.toBeUndefined();
      expect(deleteOwnership).toEqual([true, true]);
      expect(physicalLease.isActuallyHeld).toBe(false);
      expect(lease.lifecycle).toBe("deleting");
    } finally {
      await physicalLease.release().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});

function createImmediateHarness(protectedProfileIds: ReadonlySet<string> = new Set()): {
  readonly lease: ReturnType<typeof createPublicLease>;
  readonly calls: string[];
  readonly context: ProfileLifecycleContext;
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
    profileLease: {
      isActuallyHeld: true,
      release: async (): Promise<void> => undefined,
      reacquire: async (): Promise<FileLease> => ({
        isActuallyHeld: true,
        release: async (): Promise<void> => undefined,
      }),
    } satisfies FileLease,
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
  return { lease: createPublicLease(context), calls, context };
}
