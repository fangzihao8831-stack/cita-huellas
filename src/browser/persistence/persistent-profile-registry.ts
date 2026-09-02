import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import {
  AdsPowerApiClient,
  type AdsPowerCreatedProfile,
  type AdsPowerCreateProfileInput,
  type AdsPowerProfile,
  type AdsPowerProfileStatus,
  type AdsPowerProxyInput,
  type AdsPowerStartOptions,
  type AdsPowerStartResult,
  type AdsPowerUserProxyConfig,
  toAdsPowerUserProxyConfig,
} from "../adspower/index.js";
import {
  assertNoLinkedAncestors,
  pathExists,
  readBoundedRegularFile,
} from "./persistent-profile-filesystem.js";
import {
  isAssignedRegistryRecord,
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

const SECRET_FILENAME = "installation.secret";
const SECRET_BYTES = 32;
const DEFAULT_MAX_PROFILES = 15;
const DEFAULT_PROTECTED_IDS = ["k1578wth"] as const;

export interface AdsPowerProfileClient {
  listAllProfiles(): Promise<readonly AdsPowerProfile[]>;
  createProfile(input?: AdsPowerCreateProfileInput): Promise<AdsPowerCreatedProfile>;
  updateProfile(profileId: string, proxy?: AdsPowerProxyInput): Promise<void>;
  startProfile(profileId: string, options?: AdsPowerStartOptions): Promise<AdsPowerStartResult>;
  getProfileStatus(profileId: string): Promise<AdsPowerProfileStatus>;
  stopProfile(profileId: string): Promise<void>;
  deleteProfile(profileId: string): Promise<void>;
}

export interface AcquirePersistentProfileOptions {
  readonly exitAddress: string;
  /** New AdsPower limit. Values above 15 are rejected. */
  readonly maxProfiles?: number;
  /** Transitional input alias removed when the local Chromium runtime is gone. */
  readonly maxPersistentProfiles?: number;
  readonly protectedIds?: readonly string[];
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

export interface ReadyPersistentProfileLease {
  /** Logical profile identity derived from the verified exit IP. */
  readonly logicalProfileId: string;
  /** Transitional alias for logicalProfileId. */
  readonly profileId: string;
  readonly exitIpHash: string;
  readonly adsPowerProfileId: string;
  readonly profileAction: RegistryProfileAction;
  /** Kept while Task 4 replaces the old phase-based runtime boundary. */
  readonly phase: "ready";
  readonly requiresReset: false;
  readonly lifecycle: RegistryLifecycleState;
  readonly state: RegistryLifecycleState;
  /** Starts the owned AdsPower profile and returns its CDP endpoint. */
  readonly start: (options?: AdsPowerStartOptions) => Promise<AdsPowerStartResult>;
  /** Stops the owned AdsPower profile and proves it is inactive. */
  readonly stop: () => Promise<void>;
  /** Releases only after the profile was never started or is proven inactive. */
  readonly release: () => Promise<void>;
  /** Alias useful to runtime owners. */
  readonly close: () => Promise<void>;
}

export type PersistentProfileLease = ReadyPersistentProfileLease;

export class AdsPowerProfileInUseError extends Error {
  readonly code = "PERSISTENT_PROFILE_IN_USE";

  constructor() {
    super("PERSISTENT_PROFILE_IN_USE");
    this.name = "AdsPowerProfileInUseError";
  }
}

export class AdsPowerProfileUnknownStateError extends Error {
  readonly code = "PERSISTENT_PROFILE_STATE_UNKNOWN";

  constructor() {
    super("PERSISTENT_PROFILE_STATE_UNKNOWN");
    this.name = "AdsPowerProfileUnknownStateError";
  }
}

export class AdsPowerProfileReleaseUnprovenError extends Error {
  readonly code = "PERSISTENT_PROFILE_RELEASE_UNPROVEN";

  constructor() {
    super("PERSISTENT_PROFILE_RELEASE_UNPROVEN");
    this.name = "AdsPowerProfileReleaseUnprovenError";
  }
}

/** Fatal batch-level error: no remote profile can safely be evicted. */
export class AdsPowerProfileCapacityError extends Error {
  readonly code = "PERSISTENT_PROFILE_CAPACITY_EXHAUSTED";
  readonly fatal = true;

  constructor() {
    super("PERSISTENT_PROFILE_CAPACITY_EXHAUSTED");
    this.name = "AdsPowerProfileCapacityError";
  }
}

export { AdsPowerProfileCapacityError as PersistentProfileCapacityError };
export { AdsPowerProfileCapacityError as ProfileCapacityError };

export async function acquirePersistentProfile(
  options: AcquirePersistentProfileOptions,
): Promise<ReadyPersistentProfileLease> {
  const maxProfiles = resolveMaxProfiles(options);
  const protectedIds = resolveProtectedIds(options.protectedIds);
  const store = await prepareStore(resolveProfileRoot(options));
  const installationSecret = await loadOrCreateInstallationSecret(store);
  const client = options.client ?? options.adsPowerClient ?? new AdsPowerApiClient();
  const registryLease = await acquireFileLease(join(store.root, ".ipc-registry-v2"), {
    busyError: "PERSISTENT_PROFILE_REGISTRY_BUSY",
    endpointSecret: installationSecret,
    waitMilliseconds: 5_000,
  });

  try {
    const key = createPersistentProfileKey(options, installationSecret);
    const loaded = await loadRegistry(store, installationSecret);
    const registry = loaded.registry;
    let remoteProfiles = [...await client.listAllProfiles()];
    let changed = loaded.recoveryPending;
    changed ||= await reconcileRegistry(
      registry,
      remoteProfiles,
      client,
      installationSecret,
      options,
    );
    if (changed) await writeRegistry(store, registry, installationSecret);

    const latestProfile = registry.profiles
      .filter(isAssignedRegistryRecord)
      .sort(compareMostRecent)[0];
    if (options.onExitIpChange === "stop" && latestProfile &&
      latestProfile.exitIpHash !== key.exitIpHash) {
      throw new Error("EXIT_IP_CHANGED");
    }

    const existing = registry.profiles.find((record) =>
      record.logicalProfileId === key.logicalProfileId);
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
          existing.lastUsedAt = timestamp(options.now);
          existing.accessSequence = nextAccessSequence(registry);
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
    );

    const marker = makeMarker(options);
    const createdAt = timestamp(options.now);
    const creating: ProfileRegistryRecord = {
      logicalProfileId: key.logicalProfileId,
      exitIpHash: key.exitIpHash,
      adsPowerProfileId: null,
      createdAt,
      lastUsedAt: createdAt,
      accessSequence: nextAccessSequence(registry),
      profileAction: "CREATED",
      state: "creating",
      marker,
      pendingOperation: pending(
        "create",
        options.now,
        marker,
        proxyFingerprint(options.proxy, installationSecret),
      ),
    };
    registry.profiles.push(creating);
    await writeRegistry(store, registry, installationSecret);

    let created: AdsPowerCreatedProfile;
    try {
      created = await client.createProfile({
        marker,
        ...(options.proxy === undefined ? {} : { proxy: options.proxy }),
      });
    } catch (error) {
      try {
        remoteProfiles = [...await client.listAllProfiles()];
      } catch (recoveryError) {
        creating.state = "unknown";
        await writeRegistry(store, registry, installationSecret);
        throw recoveryError;
      }
      const matches = remoteProfiles.filter((profile) => profile.remark === marker);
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

    creating.adsPowerProfileId = created.profileId;
    creating.state = "ready";
    creating.profileAction = "CREATED";
    creating.proxyFingerprint = proxyFingerprint(options.proxy, installationSecret);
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
  if (!Number.isSafeInteger(value) || value < 1 || value > DEFAULT_MAX_PROFILES) {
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

interface ProfileStore {
  readonly root: string;
  readonly registryPath: string;
  readonly secretPath: string;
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
  let changed = false;
  const remoteIds = new Set(remoteProfiles.map((profile) => profile.profileId));
  for (const record of [...registry.profiles]) {
    if (record.adsPowerProfileId !== null && !remoteIds.has(record.adsPowerProfileId)) {
      // A complete catalog is authoritative. A create still in flight has no
      // remote ID yet, so any record with an ID that is absent is stale.
      removeRecord(registry, record);
      changed = true;
      continue;
    }
    const result = await reconcilePendingRecord(record, remoteProfiles, client, secret, options);
    changed ||= result;
  }
  const liveIds = new Set(remoteProfiles.map((profile) => profile.profileId));
  const beforeUnknown = registry.unknownRemoteProfileIds.length;
  registry.unknownRemoteProfileIds = registry.unknownRemoteProfileIds.filter((id) => liveIds.has(id));
  changed ||= beforeUnknown !== registry.unknownRemoteProfileIds.length;
  return changed;
}

async function reconcilePendingRecord(
  record: ProfileRegistryRecord,
  remoteProfiles: readonly AdsPowerProfile[],
  client: AdsPowerProfileClient,
  secret: Uint8Array,
  options: AcquirePersistentProfileOptions,
): Promise<boolean> {
  const operation = record.pendingOperation;
  if (operation === undefined) return false;
  if (operation.kind === "create") {
    const matches = record.marker === undefined ? [] : remoteProfiles.filter((profile) =>
      profile.remark === record.marker);
    if (matches.length === 1) {
      record.adsPowerProfileId = matches[0]!.profileId;
      record.state = "ready";
      delete record.pendingOperation;
      record.proxyFingerprint = operation.targetProxyFingerprint ??
        record.proxyFingerprint ?? proxyFingerprint(options.proxy, secret);
      return true;
    }
    if (matches.length === 0) {
      record.state = "unknown";
      return true;
    }
    record.state = "unknown";
    return true;
  }
  if (record.adsPowerProfileId === null) {
    record.state = "unknown";
    return true;
  }
  const remote = remoteProfiles.find((profile) => profile.profileId === record.adsPowerProfileId);
  if (!remote) return false;
  if (operation.kind === "update") {
    const target = operation.targetProxyFingerprint;
    if (target !== undefined && proxyFingerprintFromCatalog(remote, secret) === target) {
      record.proxyFingerprint = target;
      record.state = "ready";
      delete record.pendingOperation;
      return true;
    }
    record.state = "unknown";
    return true;
  }
  if (operation.kind === "start") {
    const observed = await observeProfileState(client, remote.profileId);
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
  const status = await readActiveState(client, remote.profileId);
  if (operation.kind === "stop") {
    if (status === "inactive") {
      record.state = "ready";
      delete record.pendingOperation;
      return true;
    }
    record.state = "unknown";
    return true;
  }
  // A delete is complete only when the complete profile list proves absence.
  record.state = "unknown";
  return true;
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
): Promise<AdsPowerProfile[]> {
  let profiles = [...initialProfiles];
  while (profiles.length >= maxProfiles) {
    const candidates = profiles
      .filter((profile) => !protectedIds.has(profile.profileId))
      .filter((profile) => !registry.unknownRemoteProfileIds.includes(profile.profileId))
      .sort(compareLeastRecentRemote);
    let evicted = false;
    for (const candidate of candidates) {
      const mapped = registry.profiles.find((record) =>
        record.adsPowerProfileId === candidate.profileId);
      if (mapped && [
        "unknown", "active", "creating", "updating", "starting", "stopping", "deleting",
      ].includes(mapped.state)) continue;
      let candidateLease: FileLease;
      try {
        candidateLease = await acquireRemoteProfileLease(store, candidate.profileId, secret);
      } catch (error) {
        if (error instanceof Error && error.message === "PERSISTENT_PROFILE_IN_USE") continue;
        throw error;
      }
      try {
        const status = await readActiveState(client, candidate.profileId);
        if (status !== "inactive") {
          if (status === "active" && mapped) mapped.state = "active";
          if (status === "unknown") {
            addUnknownRemoteProfile(registry, candidate.profileId);
            if (mapped) mapped.state = "unknown";
          }
          if (mapped || status === "unknown") {
            await writeRegistry(store, registry, secret);
          }
          continue;
        }
        if (mapped) {
          mapped.state = "deleting";
          mapped.pendingOperation = pending("delete", now);
          await writeRegistry(store, registry, secret);
        }
        try {
          await client.deleteProfile(candidate.profileId);
        } catch {
          let afterError: readonly AdsPowerProfile[];
          try {
            afterError = await client.listAllProfiles();
          } catch {
            addUnknownRemoteProfile(registry, candidate.profileId);
            if (mapped) mapped.state = "unknown";
            await writeRegistry(store, registry, secret);
            continue;
          }
          if (afterError.some((profile) => profile.profileId === candidate.profileId)) {
            addUnknownRemoteProfile(registry, candidate.profileId);
            if (mapped) {
              mapped.state = "unknown";
            }
            await writeRegistry(store, registry, secret);
            continue;
          }
          // Complete list absence proves an ambiguous delete succeeded.
        }
        try {
          profiles = [...await client.listAllProfiles()];
        } catch {
          addUnknownRemoteProfile(registry, candidate.profileId);
          if (mapped) mapped.state = "unknown";
          await writeRegistry(store, registry, secret);
          continue;
        }
        if (profiles.some((profile) => profile.profileId === candidate.profileId)) {
          addUnknownRemoteProfile(registry, candidate.profileId);
          if (mapped) {
            mapped.state = "unknown";
          }
          await writeRegistry(store, registry, secret);
          continue;
        }
        if (mapped) removeRecord(registry, mapped);
        registry.unknownRemoteProfileIds = registry.unknownRemoteProfileIds.filter((id) =>
          id !== candidate.profileId);
        await writeRegistry(store, registry, secret);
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

function createPublicLease(
  store: ProfileStore,
  registry: RegistryData,
  record: ProfileRegistryRecord,
  profileLease: FileLease,
  client: AdsPowerProfileClient,
  secret: Uint8Array,
  now: (() => number) | undefined,
  profileAction: RegistryProfileAction,
): ReadyPersistentProfileLease {
  if (record.adsPowerProfileId === null) throw new AdsPowerProfileUnknownStateError();
  const remoteId = record.adsPowerProfileId;
  const logicalId = record.logicalProfileId;
  let lifecycle: RegistryLifecycleState = "ready";
  let startResult: AdsPowerStartResult | undefined;
  let closed = false;
  let releasePromise: Promise<void> | undefined;
  let startPromise: Promise<AdsPowerStartResult> | undefined;
  let stopPromise: Promise<void> | undefined;

  const lease = {
    logicalProfileId: logicalId,
    profileId: logicalId,
    exitIpHash: record.exitIpHash,
    adsPowerProfileId: remoteId,
    profileAction,
    phase: "ready" as const,
    requiresReset: false as const,
    get lifecycle(): RegistryLifecycleState { return lifecycle; },
    get state(): RegistryLifecycleState { return lifecycle; },
    start: (options?: AdsPowerStartOptions): Promise<AdsPowerStartResult> => {
      if (startPromise === undefined) {
        startPromise = startOwnedProfile().catch((error: unknown) => {
          startPromise = undefined;
          throw error;
        });
      }
      return startPromise;
      async function startOwnedProfile(): Promise<AdsPowerStartResult> {
        return withRegistryLock(store, secret, async () => {
          if (closed) throw new AdsPowerProfileReleaseUnprovenError();
          if (lifecycle === "active" && startResult !== undefined) return startResult;
          if (lifecycle === "unknown") {
            const observed = await observeProfileState(client, remoteId);
            if (observed.state === "active" && observed.cdpUrl !== undefined) {
              startResult = { profileId: remoteId, cdpUrl: observed.cdpUrl };
              lifecycle = "active";
              await updatePersistedState(store, registry, logicalId, "active", undefined, secret);
              return startResult;
            }
            if (observed.state === "inactive") {
              lifecycle = "ready";
              await updatePersistedState(store, registry, logicalId, "ready", undefined, secret);
            } else {
              throw new AdsPowerProfileUnknownStateError();
            }
          }
          if (lifecycle !== "ready") throw new AdsPowerProfileUnknownStateError();
          stopPromise = undefined;
          lifecycle = "starting";
          await updatePersistedState(
            store,
            registry,
            logicalId,
            "starting",
            pending("start", now),
            secret,
          );
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const result = await client.startProfile(remoteId, options);
              startResult = result;
              lifecycle = "active";
              await updatePersistedState(store, registry, logicalId, "active", undefined, secret);
              return result;
            } catch (error) {
              const observed = await observeProfileState(client, remoteId);
              if (observed.state === "active" && observed.cdpUrl !== undefined) {
                startResult = { profileId: remoteId, cdpUrl: observed.cdpUrl };
                lifecycle = "active";
                await updatePersistedState(store, registry, logicalId, "active", undefined, secret);
                return startResult;
              }
              if (observed.state === "inactive" && isAmbiguous(error) && attempt === 0) {
                lifecycle = "ready";
                await updatePersistedState(store, registry, logicalId, "ready", undefined, secret);
                lifecycle = "starting";
                await updatePersistedState(
                  store,
                  registry,
                  logicalId,
                  "starting",
                  pending("start", now),
                  secret,
                );
                continue;
              }
              lifecycle = "unknown";
              await updatePersistedState(
                store,
                registry,
                logicalId,
                "unknown",
                pending("start", now),
                secret,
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
        stopPromise = stopOwnedProfile().catch((error: unknown) => {
          stopPromise = undefined;
          throw error;
        });
      }
      return stopPromise;
      async function stopOwnedProfile(): Promise<void> {
        return withRegistryLock(store, secret, async () => {
          if (closed) return;
          if (lifecycle === "ready") return;
          if (lifecycle !== "active" && lifecycle !== "starting" && lifecycle !== "unknown") {
            throw new AdsPowerProfileUnknownStateError();
          }
          if (lifecycle === "unknown") {
            const observed = await readActiveState(client, remoteId);
            if (observed === "inactive") {
              lifecycle = "ready";
              await updatePersistedState(store, registry, logicalId, "ready", undefined, secret);
              startResult = undefined;
              startPromise = undefined;
              return;
            }
            if (observed === "unknown") {
              await updatePersistedState(
                store,
                registry,
                logicalId,
                "unknown",
                pending("stop", now),
                secret,
              );
              throw new AdsPowerProfileUnknownStateError();
            }
          }
          lifecycle = "stopping";
          await updatePersistedState(
            store,
            registry,
            logicalId,
            "stopping",
            pending("stop", now),
            secret,
          );
          try {
            await client.stopProfile(remoteId);
          } catch {
            // The status query below is authoritative for an ambiguous stop.
          }
          const status = await readActiveState(client, remoteId);
          if (status === "inactive") {
            lifecycle = "ready";
            await updatePersistedState(store, registry, logicalId, "ready", undefined, secret);
            startResult = undefined;
            startPromise = undefined;
            return;
          }
          lifecycle = "unknown";
          await updatePersistedState(
            store,
            registry,
            logicalId,
            "unknown",
            pending("stop", now),
            secret,
          );
          throw new AdsPowerProfileUnknownStateError();
        });
      }
    },
    release: (): Promise<void> => {
      releasePromise ??= releaseOwnedProfile().catch((error: unknown) => {
        releasePromise = undefined;
        throw error;
      });
      return releasePromise;
      async function releaseOwnedProfile(): Promise<void> {
        return withRegistryLock(store, secret, async () => {
          if (closed) return;
          const status = await readActiveState(client, remoteId);
          if (status !== "inactive") {
            lifecycle = status === "active" ? "active" : "unknown";
            await updatePersistedState(
              store,
              registry,
              logicalId,
              lifecycle,
              undefined,
              secret,
            );
            throw new AdsPowerProfileReleaseUnprovenError();
          }
          await updatePersistedState(store, registry, logicalId, "ready", undefined, secret);
          await profileLease.release();
          closed = true;
        });
      }
    },
    close: (): Promise<void> => lease.release(),
  } satisfies ReadyPersistentProfileLease;
  return Object.freeze(lease);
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

async function withRegistryLock<T>(
  store: ProfileStore,
  secret: Uint8Array,
  task: () => Promise<T>,
): Promise<T> {
  const lock = await acquireFileLease(join(store.root, ".ipc-registry-v2"), {
    busyError: "PERSISTENT_PROFILE_REGISTRY_BUSY",
    endpointSecret: secret,
    waitMilliseconds: 5_000,
  });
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

function compareMostRecent(left: ProfileRegistryRecord, right: ProfileRegistryRecord): number {
  return right.accessSequence - left.accessSequence ||
    right.lastUsedAt - left.lastUsedAt ||
    right.logicalProfileId.localeCompare(left.logicalProfileId);
}

function compareLeastRecentRemote(left: AdsPowerProfile, right: AdsPowerProfile): number {
  const leftTime = left.lastOpenTime ?? left.createdTime ?? 0;
  const rightTime = right.lastOpenTime ?? right.createdTime ?? 0;
  return leftTime - rightTime || left.profileId.localeCompare(right.profileId);
}

function nextAccessSequence(registry: RegistryData): number {
  const max = registry.profiles.reduce((value, record) => Math.max(value, record.accessSequence), 0);
  return max + 1;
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

function isAdsPowerUserProxyConfig(value: unknown): value is AdsPowerUserProxyConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    "proxy_soft" in value;
}

function isAmbiguous(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "retryable" in error &&
    (error as { retryable?: unknown }).retryable === true) return true;
  return error instanceof Error && /TIMEOUT|AMBIGUOUS|UNAVAILABLE|RATE_LIMIT/i.test(error.message);
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
