import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import {
  AdsPowerApiError,
  getDefaultAdsPowerApiClient,
  type AdsPowerBrowserSystem,
  type AdsPowerCreatedProfile,
  type AdsPowerProfile,
  type AdsPowerProfileStatus,
  type AdsPowerProxyInput,
  type AdsPowerUserProxyConfig,
  toAdsPowerUserProxyConfig,
} from "../adspower/index.js";
import {
  assertNoLinkedAncestors,
  pathExists,
  readBoundedRegularFile,
} from "./persistent-profile-filesystem.js";
import {
  REGISTRY_MAX_RECORDS,
  type PendingProfileOperation,
  type ProfileRegistryRecord,
  type RegistryData,
  type RegistryLifecycleState,
  type RegistryOperationKind,
  type RegistryProfileAction,
} from "./persistent-profile-registry-codec.js";
import {
  loadRegistry as loadStoredRegistry,
  REGISTRY_FILENAME,
  writeRegistry as writeStoredRegistry,
  type LoadedRegistry,
} from "./persistent-profile-registry-storage.js";
import { acquireFileLease, type FileLease } from "./persistent-profile-lease.js";
import { createPersistentProfileKey, type PersistentProfileKey } from "./persistent-profile-key.js";
import {
  ensureRemoteCapacity,
} from "./persistent-profile-registry-capacity.js";
import { reconcileRegistry as reconcileProfileRegistry } from "./persistent-profile-registry-recovery.js";
import { createPublicLease as createAdsPowerLease } from "./persistent-profile-registry-lifecycle.js";
import {
  AdsPowerProfileInUseError,
  AdsPowerProfileReleaseUnprovenError,
  AdsPowerProfileUnknownStateError,
} from "./persistent-profile-registry-errors.js";
import type {
  AdsPowerProfileClient,
  ProfileStore,
  ProfileIdentityRekeyResult,
  ReadyPersistentProfileLease,
} from "./persistent-profile-registry-types.js";

const SECRET_FILENAME = "installation.secret";
const SECRET_BYTES = 32;
const DEFAULT_MAX_PROFILES = 15;
const DEFAULT_PROTECTED_IDS = ["k1578wth"] as const;
const REGISTRY_LOCK_ATTEMPT_MS = 60_000;
const REGISTRY_LOCK_RETRY_WINDOW_MS = 10 * 60_000;

export type {
  AdsPowerProfileClient,
  ProfileIdentityRekeyResult,
  ReadyPersistentProfileLease,
} from "./persistent-profile-registry-types.js";
export type { PersistentProfileLease } from "./persistent-profile-registry-types.js";

export interface AcquirePersistentProfileOptions {
  readonly exitAddress: string;
  /** Per-deployment AdsPower catalog limit; the default remains 15. */
  readonly maxProfiles?: number;
  /** Transitional input alias removed when the local Chromium runtime is gone. */
  readonly maxPersistentProfiles?: number;
  readonly protectedIds?: readonly string[];
  /** Desktop systems eligible when AdsPower creates a new profile. */
  readonly browserSystems?: readonly AdsPowerBrowserSystem[];
  readonly proxy?: AdsPowerProxyInput;
  readonly client?: AdsPowerProfileClient;
  readonly adsPowerClient?: AdsPowerProfileClient;
  /** Test-only metadata root. No browser data is created below this root. */
  readonly testProfileRoot?: string;
  readonly now?: () => number;
  readonly marker?: () => string;
  /** Kept for callers that still enforce the existing exit-IP stop policy. */
  readonly onExitIpChange?: "switch-profile" | "stop";
}

export type PersistentProfileFaultPoint = never;

export {
  AdsPowerProfileCapacityError,
  AdsPowerProfileInUseError,
  AdsPowerProfileReleaseUnprovenError,
  AdsPowerProfileUnknownStateError,
} from "./persistent-profile-registry-errors.js";
export {
  AdsPowerProfileCapacityError as PersistentProfileCapacityError,
  AdsPowerProfileCapacityError as ProfileCapacityError,
} from "./persistent-profile-registry-errors.js";

export async function acquirePersistentProfile(
  options: AcquirePersistentProfileOptions,
): Promise<ReadyPersistentProfileLease> {
  const maxProfiles = resolveMaxProfiles(options);
  const protectedIds = resolveProtectedIds(options.protectedIds);
  const store = await prepareStore(resolveProfileRoot(options));
  const installationSecret = await loadOrCreateInstallationSecret(store);
  const client = options.client ?? options.adsPowerClient ?? getDefaultAdsPowerApiClient();
  const registryLease = await acquireRegistryLease(store, installationSecret);

  try {
    const requestedProxyFingerprint = proxyFingerprint(options.proxy, installationSecret);
    const key = createPersistentProfileKey({
      exitAddress: options.exitAddress,
      identityKey: requestedProxyFingerprint,
    }, installationSecret);
    const loaded = await loadRegistry(store, installationSecret);
    const registry = loaded.registry;
    let remoteProfiles = [...await client.listAllProfiles()];
    let changed = loaded.recoveryPending;
    const reconciliationChanged = await reconcileRegistry(
      registry,
      remoteProfiles,
      client,
      installationSecret,
      options,
    );
    changed ||= reconciliationChanged;
    if (changed) await writeRegistry(store, registry, installationSecret);

    // Locate a stable route/proxy mapping before capacity accounting. Older
    // registry records used the observed exit IP as their logical key; adopt a
    // matching proxy fingerprint (or a remote catalog's proxy config) in
    // place, so a rotating exit does not create a second remote profile.
    let existing = registry.profiles.find((record) =>
      record.logicalProfileId === key.logicalProfileId);
    if (existing === undefined) {
      existing = registry.profiles.find((record) => {
        if (record.proxyFingerprint === requestedProxyFingerprint) return true;
        if (record.adsPowerProfileId === null) return false;
        const remote = remoteProfiles.find((profile) =>
          profile.profileId === record.adsPowerProfileId);
        return remote !== undefined &&
          proxyFingerprintFromCatalog(remote, installationSecret) === requestedProxyFingerprint;
      });
      if (existing !== undefined) {
        const conflicting = registry.profiles.find((record) =>
          record !== existing && record.logicalProfileId === key.logicalProfileId);
        if (conflicting !== undefined) {
          throw new AdsPowerProfileUnknownStateError();
        }
        existing.logicalProfileId = key.logicalProfileId;
        existing.exitIpHash = key.exitIpHash;
        existing.proxyFingerprint = requestedProxyFingerprint;
        await writeRegistry(store, registry, installationSecret);
      }
    }

    if (existing?.adsPowerProfileId && client.findTrashedProfile && client.restoreProfile &&
      !remoteProfiles.some((profile) => profile.profileId === existing!.adsPowerProfileId)) {
      const id = existing.adsPowerProfileId;
      // A timed-out restore can still finish remotely. Keep its journal and
      // mapping until it has settled; never create a duplicate in that window.
      if (existing.pendingOperation?.kind === "restore" &&
        (options.now ?? Date.now)() - existing.pendingOperation.startedAt < 300_000) {
        throw new AdsPowerProfileUnknownStateError();
      }
      const trashed = await client.findTrashedProfile(id);
      if (trashed === null) {
        // A manual or delayed restore may have moved it between the two
        // catalog reads. Prove normal-list absence again before replacing it.
        remoteProfiles = [...await client.listAllProfiles()];
        if (!remoteProfiles.some((profile) => profile.profileId === id)) {
          removeRecord(registry, existing);
          await writeRegistry(store, registry, installationSecret);
          existing = undefined;
        }
      } else {
        if (trashed.profileId !== id || protectedIds.has(id)) {
          throw new AdsPowerProfileUnknownStateError();
        }
        const restoreLease = await acquireRemoteProfileLease(store, id, installationSecret);
        try {
          remoteProfiles = await ensureCapacity(store, registry, remoteProfiles,
            maxProfiles, protectedIds, client, installationSecret, options.now, true,
            new Set([id]));
          existing.state = "restoring";
          existing.pendingOperation = pending("restore", options.now);
          await writeRegistry(store, registry, installationSecret);
          let restoreError: unknown;
          try { await client.restoreProfile(id, trashed.groupId); }
          catch (error) { restoreError = error; }
          remoteProfiles = [...await client.listAllProfiles()];
          if (!remoteProfiles.some((profile) => profile.profileId === id)) {
            throw restoreError ?? new AdsPowerProfileUnknownStateError();
          }
          existing.state = "ready";
          delete existing.pendingOperation;
          await writeRegistry(store, registry, installationSecret);
        } finally { await restoreLease.release(); }
      }
    }

    // Retained trash bindings also consume local metadata capacity. Reject a
    // new identity before evicting anything when no mapping can be persisted.
    if (existing === undefined && registry.profiles.length >= REGISTRY_MAX_RECORDS) {
      throw new Error("PERSISTENT_PROFILE_MAPPING_CAPACITY_EXCEEDED");
    }

    // Even a reuse must bring an over-capacity remote catalog back under the
    // configured limit. Preserve the requested mapping while evicting extras;
    // a create below capacity is handled by the second pass below.
    remoteProfiles = await ensureCapacity(
      store,
      registry,
      remoteProfiles,
      maxProfiles,
      protectedIds,
      client,
      installationSecret,
      options.now,
      false,
      existing?.adsPowerProfileId === null || existing === undefined
        ? new Set<string>()
        : new Set([existing.adsPowerProfileId]),
    );
    if (existing) {
      if (existing.state === "unknown" || existing.adsPowerProfileId === null) {
        throw new AdsPowerProfileUnknownStateError();
      }
      const remote = remoteProfiles.find((profile) =>
        profile.profileId === existing.adsPowerProfileId);
      if (!remote) {
        removeRecord(registry, existing);
        await writeRegistry(store, registry, installationSecret);
      } else {
        const status = await readActiveState(client, remote.profileId);
        if (status === "active") {
          existing.state = "active";
          await writeRegistry(store, registry, installationSecret);
          throw new AdsPowerProfileInUseError();
        }
        if (status === "unknown") {
          existing.state = "unknown";
          await setPendingIfMissing(existing, "start", options.now);
          await writeRegistry(store, registry, installationSecret);
          throw new AdsPowerProfileUnknownStateError();
        }
        let profileLease: FileLease;
        try {
          profileLease = await acquireRemoteProfileLease(
            store,
            remote.profileId,
            installationSecret,
          );
        } catch (error) {
          if (error instanceof Error && error.message === "PERSISTENT_PROFILE_IN_USE") {
            throw new AdsPowerProfileInUseError();
          }
          throw error;
        }
        try {
          const secondStatus = await readActiveState(client, remote.profileId);
          if (secondStatus === "active") {
            existing.state = "active";
            await writeRegistry(store, registry, installationSecret);
            throw new AdsPowerProfileInUseError();
          }
          if (secondStatus === "unknown") {
            existing.state = "unknown";
            await writeRegistry(store, registry, installationSecret);
            throw new AdsPowerProfileUnknownStateError();
          }
          await ensureProxyConfiguration(
            store,
            registry,
            existing,
            remote,
            options.proxy,
            client,
            installationSecret,
            options.now,
          );
          existing.exitIpHash = key.exitIpHash;
          existing.proxyFingerprint = requestedProxyFingerprint;
          existing.profileAction = "REUSED";
          existing.state = "ready";
          delete existing.pendingOperation;
          await writeRegistry(store, registry, installationSecret);
          return createPublicLease(
            store,
            registry,
            existing,
            profileLease,
            client,
            installationSecret,
            options.now,
            "REUSED",
            protectedIds,
          );
        } catch (error) {
          await profileLease.release().catch(() => undefined);
          throw error;
        }
      }
      remoteProfiles = [...await client.listAllProfiles()];
    }

    // A create-timeout placeholder for another logical key remains an
    // ownership record, but does not count against the remote catalog limit.
    remoteProfiles = await ensureCapacity(
      store,
      registry,
      remoteProfiles,
      maxProfiles,
      protectedIds,
      client,
      installationSecret,
      options.now,
      true,
    );

    const marker = makeMarker(options);
    const creating: ProfileRegistryRecord = {
      logicalProfileId: key.logicalProfileId,
      exitIpHash: key.exitIpHash,
      adsPowerProfileId: null,
      profileAction: "CREATED",
      state: "creating",
      marker,
      pendingOperation: pending(
        "create",
        options.now,
        marker,
        requestedProxyFingerprint,
      ),
    };
    registry.profiles.push(creating);
    await writeRegistry(store, registry, installationSecret);

    let created: AdsPowerCreatedProfile;
    let verifiedCatalog: readonly AdsPowerProfile[] | undefined;
    try {
      created = await client.createProfile({
        marker,
        ...(options.browserSystems === undefined
          ? {}
          : { browserSystems: options.browserSystems }),
        ...(options.proxy === undefined ? {} : { proxy: options.proxy }),
      });
    } catch (error) {
      if (!isRetryableMutationError(error)) {
        removeRecord(registry, creating);
        await writeRegistry(store, registry, installationSecret);
        throw error;
      }
      try {
        verifiedCatalog = [...await client.listAllProfiles()];
      } catch (recoveryError) {
        creating.state = "unknown";
        await writeRegistry(store, registry, installationSecret);
        throw recoveryError;
      }
      const matches = verifiedCatalog.filter((profile) => profile.remark === marker);
      if (matches.length !== 1) {
        creating.state = "unknown";
        await writeRegistry(store, registry, installationSecret);
        throw error;
      }
      created = {
        profileId: matches[0]!.profileId,
        profileNo: matches[0]!.profileNo,
      };
    }

    if (verifiedCatalog === undefined) {
      try {
        verifiedCatalog = [...await client.listAllProfiles()];
      } catch (error) {
        creating.adsPowerProfileId = created.profileId;
        creating.state = "unknown";
        await writeRegistry(store, registry, installationSecret);
        throw error;
      }
    }
    const verified = verifyCreatedCatalog(
      verifiedCatalog,
      created.profileId,
      marker,
      requestedProxyFingerprint,
      installationSecret,
    );
    if (verified === undefined) {
      creating.adsPowerProfileId = created.profileId;
      creating.state = "unknown";
      await writeRegistry(store, registry, installationSecret);
      throw new AdsPowerProfileUnknownStateError();
    }
    creating.adsPowerProfileId = created.profileId;
    creating.state = "ready";
    creating.profileAction = "CREATED";
    creating.proxyFingerprint = requestedProxyFingerprint;
    delete creating.pendingOperation;
    await writeRegistry(store, registry, installationSecret);
    const profileLease = await acquireRemoteProfileLease(
      store,
      created.profileId,
      installationSecret,
    );
    try {
      const status = await readActiveState(client, created.profileId);
      if (status === "active") {
        creating.state = "active";
        await writeRegistry(store, registry, installationSecret);
        throw new AdsPowerProfileInUseError();
      }
      if (status === "unknown") {
        creating.state = "unknown";
        await writeRegistry(store, registry, installationSecret);
        throw new AdsPowerProfileUnknownStateError();
      }
      return createPublicLease(
        store,
        registry,
        creating,
        profileLease,
        client,
        installationSecret,
        options.now,
        "CREATED",
        protectedIds,
      );
    } catch (error) {
      await profileLease.release().catch(() => undefined);
      throw error;
    }
  } finally {
    await registryLease.release();
  }
}

export function defaultPersistentProfileRoot(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData || !isAbsolute(localAppData)) throw new Error("LOCAL_APP_DATA_REQUIRED");
    return resolve(localAppData, "cita-huellas", "browser-profiles", "v2");
  }
  const dataHome = process.env.XDG_DATA_HOME;
  const base = dataHome && isAbsolute(dataHome) ? dataHome : join(homedir(), ".local", "share");
  return resolve(base, "cita-huellas", "browser-profiles", "v2");
}

function resolveProfileRoot(options: AcquirePersistentProfileOptions): string {
  if (options.testProfileRoot === undefined) return defaultPersistentProfileRoot();
  if (process.env.NODE_ENV !== "test") throw new Error("TEST_PROFILE_ROOT_FORBIDDEN");
  if (!isAbsolute(options.testProfileRoot)) throw new Error("TEST_PROFILE_ROOT_MUST_BE_ABSOLUTE");
  return options.testProfileRoot;
}

function resolveMaxProfiles(options: AcquirePersistentProfileOptions): number {
  if (options.maxProfiles !== undefined && options.maxPersistentProfiles !== undefined &&
    options.maxProfiles !== options.maxPersistentProfiles) {
    throw new Error("PROFILE_LIMIT_CONFLICT");
  }
  const value = options.maxProfiles ?? options.maxPersistentProfiles ?? DEFAULT_MAX_PROFILES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("INVALID_MAX_PROFILES");
  }
  return value;
}

function resolveProtectedIds(ids: readonly string[] | undefined): ReadonlySet<string> {
  const values = ids ?? DEFAULT_PROTECTED_IDS;
  if (!Array.isArray(values) || values.some((id) =>
    typeof id !== "string" || id.trim() === "" || id.length > 256 || /[\0\r\n]/.test(id)
  )) throw new Error("INVALID_PROTECTED_PROFILE_IDS");
  if (new Set(values).size !== values.length) throw new Error("DUPLICATE_PROTECTED_PROFILE_ID");
  return new Set(values);
}

async function prepareStore(root: string): Promise<ProfileStore> {
  const absoluteRoot = resolve(root);
  if (absoluteRoot === resolve(absoluteRoot, "..") || absoluteRoot === resolve("/")) {
    throw new Error("UNSAFE_PROFILE_ROOT");
  }
  await assertNoLinkedAncestors(absoluteRoot);
  await mkdir(absoluteRoot, { recursive: true, mode: 0o700 });
  const canonicalRoot = resolve(await realpath(absoluteRoot));
  if (canonicalRoot !== absoluteRoot) throw new Error("UNSAFE_PROFILE_ROOT");
  return {
    root: canonicalRoot,
    registryPath: join(canonicalRoot, REGISTRY_FILENAME),
    secretPath: join(canonicalRoot, SECRET_FILENAME),
  };
}

async function loadOrCreateInstallationSecret(store: ProfileStore): Promise<Buffer> {
  if (await pathExists(store.secretPath)) return readInstallationSecret(store.secretPath);
  const secret = randomBytes(SECRET_BYTES);
  try {
    const handle = await open(store.secretPath, "wx", 0o600);
    try {
      await handle.writeFile(secret);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return secret;
  } catch (error) {
    if (isNodeError(error, "EEXIST")) return readInstallationSecret(store.secretPath);
    throw error;
  }
}

async function readInstallationSecret(path: string): Promise<Buffer> {
  try {
    const file = await readBoundedRegularFile(path, SECRET_BYTES);
    if (file.bytes.byteLength !== SECRET_BYTES) throw new Error("invalid");
    return file.bytes;
  } catch {
    throw new Error("PERSISTENT_PROFILE_INSTALLATION_SECRET_INVALID");
  }
}

function loadRegistry(store: ProfileStore, secret: Uint8Array): Promise<LoadedRegistry> {
  return loadStoredRegistry(store, secret, async () => undefined);
}

function writeRegistry(
  store: ProfileStore,
  registry: RegistryData,
  secret: Uint8Array,
): Promise<void> {
  return writeStoredRegistry(store, registry, secret, async () => undefined);
}

async function reconcileRegistry(
  registry: RegistryData,
  remoteProfiles: readonly AdsPowerProfile[],
  client: AdsPowerProfileClient,
  secret: Uint8Array,
  options: AcquirePersistentProfileOptions,
): Promise<boolean> {
  return reconcileProfileRegistry({
    supportsTrash: !!client.findTrashedProfile && !!client.restoreProfile,
    registry,
    remoteProfiles,
    secret,
    options: { proxy: options.proxy, ...(options.now === undefined ? {} : { now: options.now }) },
    removeRecord: (recordToRemove) => removeRecord(registry, recordToRemove),
    proxyFingerprint,
    proxyFingerprintFromCatalog,
    readActiveState: (profileId) => readActiveState(client, profileId),
    observeProfileState: (profileId) => observeProfileState(client, profileId),
  });
}

async function ensureProxyConfiguration(
  store: ProfileStore,
  registry: RegistryData,
  record: ProfileRegistryRecord,
  remote: AdsPowerProfile,
  proxy: AdsPowerProxyInput,
  client: AdsPowerProfileClient,
  secret: Uint8Array,
  now: (() => number) | undefined,
): Promise<void> {
  const requestedFingerprint = proxyFingerprint(proxy, secret);
  const currentFingerprint = proxyFingerprintFromCatalog(remote, secret);
  if (requestedFingerprint === currentFingerprint) {
    record.proxyFingerprint = requestedFingerprint;
    return;
  }
  record.state = "updating";
  record.pendingOperation = pending(
    "update",
    now,
    undefined,
    requestedFingerprint,
  );
  await writeRegistry(store, registry, secret);
  try {
    await client.updateProfile(remote.profileId, proxy);
  } catch (error) {
    if (!isRetryableMutationError(error)) {
      record.state = "ready";
      delete record.pendingOperation;
      await writeRegistry(store, registry, secret);
      throw error;
    }
    let after: readonly AdsPowerProfile[];
    try {
      after = await client.listAllProfiles();
    } catch (recoveryError) {
      record.state = "unknown";
      await writeRegistry(store, registry, secret);
      throw recoveryError;
    }
    const catalog = after.find((profile) => profile.profileId === remote.profileId);
    if (catalog && proxyFingerprintFromCatalog(catalog, secret) === requestedFingerprint) {
      record.state = "ready";
      record.proxyFingerprint = requestedFingerprint;
      delete record.pendingOperation;
      await writeRegistry(store, registry, secret);
      return;
    }
    record.state = "unknown";
    await writeRegistry(store, registry, secret);
    throw error;
  }
  let after: readonly AdsPowerProfile[];
  try {
    after = await client.listAllProfiles();
  } catch (error) {
    record.state = "unknown";
    await writeRegistry(store, registry, secret);
    throw error;
  }
  const catalog = after.find((profile) => profile.profileId === remote.profileId);
  if (catalog === undefined || proxyFingerprintFromCatalog(catalog, secret) !== requestedFingerprint) {
    record.state = "unknown";
    await writeRegistry(store, registry, secret);
    throw new AdsPowerProfileUnknownStateError();
  }
  record.state = "ready";
  record.proxyFingerprint = requestedFingerprint;
  delete record.pendingOperation;
  await writeRegistry(store, registry, secret);
}

async function ensureCapacity(
  store: ProfileStore,
  registry: RegistryData,
  initialProfiles: readonly AdsPowerProfile[],
  maxProfiles: number,
  protectedIds: ReadonlySet<string>,
  client: AdsPowerProfileClient,
  secret: Uint8Array,
  now: (() => number) | undefined,
  requireFreeSlot: boolean,
  preserveRemoteIds: ReadonlySet<string> = new Set(),
): Promise<AdsPowerProfile[]> {
  return ensureRemoteCapacity({
    registry,
    initialProfiles,
    maxProfiles,
    protectedIds,
    client,
    now,
    requireFreeSlot,
    preserveRemoteIds,
    acquireRemoteProfileLease: (profileId) => acquireRemoteProfileLease(store, profileId, secret),
    readActiveState: (profileId) => readActiveState(client, profileId),
    writeRegistry: () => writeRegistry(store, registry, secret),
    removeRecord: (record) => removeRecord(registry, record),
    addUnknownRemoteProfile: (profileId) => addUnknownRemoteProfile(registry, profileId),
    pending: (kind, pendingNow) => pending(kind, pendingNow),
    isRetryableMutationError,
  });
}

function createPublicLease(
  store: ProfileStore,
  registry: RegistryData,
  record: ProfileRegistryRecord,
  profileLease: FileLease,
  client: AdsPowerProfileClient,
  secret: Uint8Array,
  now: (() => number) | undefined,
  profileAction: RegistryProfileAction,
  protectedProfileIds: ReadonlySet<string>,
): ReadyPersistentProfileLease {
  return createAdsPowerLease({
    record,
    profileLease,
    client,
    secret,
    now,
    profileAction,
    protectedProfileIds,
    withRegistryLock: (task) => withRegistryLock(store, secret, task),
    updatePersistedState: (logicalProfileId, state, operation) =>
      updatePersistedState(store, registry, logicalProfileId, state, operation, secret),
    readActiveState: (profileId) => readActiveState(client, profileId),
    observeProfileState: (profileId) => observeProfileState(client, profileId),
    rekeyPersistedIdentity: (logicalProfileId, remoteProfileId, exitAddress) =>
      rekeyPersistedIdentity(
        store,
        logicalProfileId,
        remoteProfileId,
        exitAddress,
        secret,
        now,
      ),
    discardPersistedProfile: (
      logicalProfileId,
      remoteProfileId,
      protectedIds,
      requireCreated,
      profileLease,
    ) =>
      discardPersistedProfile(
        store,
        logicalProfileId,
        remoteProfileId,
        client,
        secret,
        protectedIds,
        requireCreated,
        profileLease,
      ),
    pending: (kind, pendingNow) => pending(kind, pendingNow),
    isRetryableMutationError,
  });
}

/**
 * Rekey only the profile currently owned by the caller. The caller already
 * holds the process-wide registry lock; the remote ID check prevents a stale
 * lease from changing a different mapping after a concurrent recovery.
 */
async function rekeyPersistedIdentity(
  store: ProfileStore,
  logicalProfileId: string,
  remoteProfileId: string,
  exitAddress: string,
  secret: Uint8Array,
  now: (() => number) | undefined,
): Promise<ProfileIdentityRekeyResult> {
  const registry = (await loadRegistry(store, secret)).registry;
  const current = registry.profiles.find((record) =>
    record.logicalProfileId === logicalProfileId &&
    record.adsPowerProfileId === remoteProfileId);
  if (current === undefined) throw new AdsPowerProfileUnknownStateError();
  const key = createPersistentProfileKey({
    exitAddress,
    identityKey: current.proxyFingerprint ?? "DIRECT",
  }, secret);
  const conflict = registry.profiles.find((record) =>
    record.logicalProfileId === key.logicalProfileId && record !== current);
  if (conflict !== undefined) {
    return Object.freeze({
      kind: "CONFLICT" as const,
      existingLogicalProfileId: conflict.logicalProfileId,
      ...(conflict.adsPowerProfileId === null
        ? {}
        : { existingAdsPowerProfileId: conflict.adsPowerProfileId }),
    });
  }
  if (current.logicalProfileId !== key.logicalProfileId ||
    current.exitIpHash !== key.exitIpHash) {
    current.logicalProfileId = key.logicalProfileId;
    current.exitIpHash = key.exitIpHash;
    await writeRegistry(store, registry, secret);
  }
  return Object.freeze({
    kind: "REKEYED" as const,
    logicalProfileId: key.logicalProfileId,
    exitIpHash: key.exitIpHash,
  });
}

/**
 * Delete one empty CREATED candidate after its profile has been stopped. A
 * complete catalog absence is the only proof accepted after a mutation error;
 * otherwise the record remains recoverable and is never silently removed.
 */
async function discardPersistedProfile(
  store: ProfileStore,
  logicalProfileId: string,
  remoteProfileId: string,
  client: AdsPowerProfileClient,
  secret: Uint8Array,
  protectedProfileIds: ReadonlySet<string>,
  requireCreated: boolean,
  profileLease: FileLease,
): Promise<void> {
  // Keep this second guard at the destructive registry boundary. It must run
  // before loading/journaling the record so a stale caller cannot stop or
  // delete a profile protected by this acquire operation.
  if (protectedProfileIds.has(remoteProfileId)) {
    throw new Error("ADSPOWER_PROFILE_DISCARD_PROTECTED");
  }
  const registry = (await loadRegistry(store, secret)).registry;
  const record = registry.profiles.find((candidate) =>
    candidate.logicalProfileId === logicalProfileId &&
    candidate.adsPowerProfileId === remoteProfileId);
  if (record === undefined || (requireCreated && record.profileAction !== "CREATED")) {
    throw new AdsPowerProfileUnknownStateError();
  }
  // Recheck immediately before the destructive call. The lifecycle helper
  // already proved inactivity while stopping the browser, but AdsPower can
  // also be manipulated outside this process between those two operations.
  // Never turn that race into a delete of a profile that is active or whose
  // status is unknown.
  if (await readActiveState(client, remoteProfileId) !== "inactive") {
    throw new AdsPowerProfileUnknownStateError();
  }
  let profiles: readonly AdsPowerProfile[];
  if (profileLease.isActuallyHeld !== true) {
    throw new Error("PERSISTENT_PROFILE_LEASE_OWNERSHIP_UNPROVEN");
  }
  try {
    await client.deleteProfile(remoteProfileId);
    profiles = await client.listAllProfiles();
  } catch (error) {
    try {
      profiles = await client.listAllProfiles();
    } catch (recoveryError) {
      throw recoveryError;
    }
    if (profiles.some((profile) => profile.profileId === remoteProfileId)) {
      throw error;
    }
  }
  if (profiles.some((profile) => profile.profileId === remoteProfileId)) {
    throw new AdsPowerProfileUnknownStateError();
  }
  if (client.findTrashedProfile && client.restoreProfile) {
    record.state = "trashed";
    delete record.pendingOperation;
  } else removeRecord(registry, record);
  registry.unknownRemoteProfileIds = registry.unknownRemoteProfileIds.filter((id) =>
    id !== remoteProfileId);
  await writeRegistry(store, registry, secret);
}

async function updatePersistedState(
  store: ProfileStore,
  _registry: RegistryData,
  logicalProfileId: string,
  state: RegistryLifecycleState,
  operation: PendingProfileOperation | undefined,
  secret: Uint8Array,
): Promise<void> {
  // A different worker may have added another logical mapping while this
  // worker held its per-profile lease. Reload the whole metadata document so
  // a state transition cannot overwrite that unrelated mapping.
  const registry = (await loadRegistry(store, secret)).registry;
  const record = registry.profiles.find((candidate) =>
    candidate.logicalProfileId === logicalProfileId);
  if (!record) throw new AdsPowerProfileUnknownStateError();
  record.state = state;
  if (operation === undefined) delete record.pendingOperation;
  else record.pendingOperation = operation;
  await writeRegistry(store, registry, secret);
}

async function acquireRegistryLease(
  store: ProfileStore,
  secret: Uint8Array,
): Promise<FileLease> {
  const deadline = Date.now() + REGISTRY_LOCK_RETRY_WINDOW_MS;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("PERSISTENT_PROFILE_REGISTRY_BUSY");
    try {
      return await acquireFileLease(join(store.root, ".ipc-registry-v2"), {
        busyError: "PERSISTENT_PROFILE_REGISTRY_BUSY",
        endpointSecret: secret,
        waitMilliseconds: Math.min(REGISTRY_LOCK_ATTEMPT_MS, remaining),
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "PERSISTENT_PROFILE_REGISTRY_BUSY") {
        throw error;
      }
    }
  }
}

async function withRegistryLock<T>(
  store: ProfileStore,
  secret: Uint8Array,
  task: () => Promise<T>,
): Promise<T> {
  const lock = await acquireRegistryLease(store, secret);
  try {
    return await task();
  } finally {
    await lock.release();
  }
}

async function readActiveState(
  client: AdsPowerProfileClient,
  profileId: string,
): Promise<"active" | "inactive" | "unknown"> {
  return (await observeProfileState(client, profileId)).state;
}

async function observeProfileState(
  client: AdsPowerProfileClient,
  profileId: string,
): Promise<{ readonly state: "active" | "inactive" | "unknown"; readonly cdpUrl?: string }> {
  try {
    const status = await client.getProfileStatus(profileId);
    return status.status === "ACTIVE"
      ? { state: "active", ...(status.cdpUrl === undefined ? {} : { cdpUrl: status.cdpUrl }) }
      : { state: "inactive" };
  } catch {
    return { state: "unknown" };
  }
}

async function acquireRemoteProfileLease(
  store: ProfileStore,
  profileId: string,
  secret: Uint8Array,
): Promise<FileLease> {
  return acquireFileLease(join(store.root, ".ipc-profile", encodeURIComponent(profileId)), {
    busyError: "PERSISTENT_PROFILE_IN_USE",
    endpointSecret: secret,
    waitMilliseconds: 0,
  });
}

function removeRecord(registry: RegistryData, record: ProfileRegistryRecord): void {
  const index = registry.profiles.indexOf(record);
  if (index >= 0) registry.profiles.splice(index, 1);
}

function addUnknownRemoteProfile(registry: RegistryData, profileId: string): void {
  if (!registry.unknownRemoteProfileIds.includes(profileId)) {
    registry.unknownRemoteProfileIds.push(profileId);
  }
}

function timestamp(now: (() => number) | undefined): number {
  const value = now?.() ?? Date.now();
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("PERSISTENT_PROFILE_CLOCK_INVALID");
  return value;
}

function makeMarker(options: AcquirePersistentProfileOptions): string {
  const value = options.marker?.() ?? `cita-huellas/${randomUUID()}`;
  if (typeof value !== "string" || value.length === 0 || value.length > 100 || /[\0\r\n]/.test(value)) {
    throw new Error("PERSISTENT_PROFILE_MARKER_INVALID");
  }
  return value;
}

function pending(
  kind: RegistryOperationKind,
  now: (() => number) | undefined,
  marker?: string,
  targetProxyFingerprint?: string,
): PendingProfileOperation {
  return {
    kind,
    startedAt: timestamp(now),
    attemptId: `attempt/${randomUUID()}`,
    ...(marker === undefined ? {} : { marker }),
    ...(targetProxyFingerprint === undefined ? {} : { targetProxyFingerprint }),
  };
}

async function setPendingIfMissing(
  record: ProfileRegistryRecord,
  kind: RegistryOperationKind,
  now: (() => number) | undefined,
): Promise<void> {
  if (record.pendingOperation !== undefined) return;
  record.pendingOperation = pending(kind, now);
}

function proxyFingerprint(
  proxy: AdsPowerProxyInput | AdsPowerUserProxyConfig,
  secret: Uint8Array,
): string {
  const value = isAdsPowerUserProxyConfig(proxy)
    ? proxy
    : toAdsPowerUserProxyConfig(proxy);
  const canonical = JSON.stringify(value);
  return `sha256:${createHmac("sha256", secret)
    .update("cita-huellas-proxy-fingerprint\0", "utf8")
    .update(canonical, "utf8")
    .digest("hex")}`;
}

function proxyFingerprintFromCatalog(profile: AdsPowerProfile, secret: Uint8Array): string {
  const config = profile.userProxyConfig;
  return proxyFingerprint(config, secret);
}

function verifyCreatedCatalog(
  profiles: readonly AdsPowerProfile[],
  profileId: string,
  marker: string,
  expectedProxyFingerprint: string,
  secret: Uint8Array,
): AdsPowerProfile | undefined {
  const markerMatches = profiles.filter((profile) => profile.remark === marker);
  if (markerMatches.length !== 1 || markerMatches[0]!.profileId !== profileId) {
    return undefined;
  }
  const profile = profiles.find((candidate) => candidate.profileId === profileId);
  if (profile === undefined || proxyFingerprintFromCatalog(profile, secret) !== expectedProxyFingerprint) {
    return undefined;
  }
  return profile;
}

function isAdsPowerUserProxyConfig(value: unknown): value is AdsPowerUserProxyConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    "proxy_soft" in value;
}

function isRetryableMutationError(error: unknown): boolean {
  return error instanceof AdsPowerApiError && error.retryable && error.ambiguous;
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
