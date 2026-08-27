import { randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  link,
  mkdir,
  open,
  opendir,
  realpath,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import {
  createPersistentProfileKey,
  type PersistentProfileKey,
} from "./persistent-profile-key.js";
import { acquireFileLease, type FileLease } from "./persistent-profile-lease.js";
import {
  assertNoLinkedAncestors,
  isDirectChild,
  isErrorCode,
  pathExists,
  readBoundedRegularFile,
  type BoundedFile,
} from "./persistent-profile-filesystem.js";
import {
  assignmentWitnessMatches,
  nextAssignmentGeneration,
  persistAssignmentWitness,
  prepareAssignmentWitnessRoot,
  reconcileAssignmentWitnesses,
} from "./persistent-profile-assignment-witness.js";
import {
  isAssignedRegistryRecord,
  type AssignedRegistryRecord,
  type RegistryData,
  type RetiredSlotTombstone,
} from "./persistent-profile-registry-codec.js";
import {
  loadRegistry as loadStoredRegistry,
  REGISTRY_FILENAME,
  writeRegistry as writeStoredRegistry,
  type LoadedRegistry,
} from "./persistent-profile-registry-storage.js";
import {
  profileDirectory as resolveProfileSlotDirectory,
  reconcilePhysicalSlots as reconcileStoredPhysicalSlots,
  requireSafeExistingProfileDirectory,
} from "./persistent-profile-slot-reconciliation.js";

const SECRET_FILENAME = "installation.secret";
const SECRET_BYTES = 32;

export interface AcquirePersistentProfileOptions {
  readonly exitAddress: string;
  readonly maxPersistentProfiles: number;
  readonly onExitIpChange: "switch-profile" | "stop";
  /** Test-only injection. Production storage is always under LocalAppData/XDG. */
  readonly testProfileRoot?: string;
  readonly now?: () => number;
  /** Test-only crash boundary injection; rejected outside NODE_ENV=test. */
  readonly testFaultInjection?: (
    point: PersistentProfileFaultPoint,
  ) => void | Promise<void>;
}

export type PersistentProfileFaultPoint =
  | "recovery-candidate-loaded"
  | "recovery-witnesses-downgraded"
  | "recovery-registry-committed"
  | "reassignment-witness-persisted"
  | "reset-witness-ready";

interface PersistentProfileLeaseBase {
  readonly profileId: string;
  readonly release: () => Promise<void>;
}

export interface ReadyPersistentProfileLease extends PersistentProfileLeaseBase {
  readonly phase: "ready";
  readonly requiresReset: false;
  readonly userDataDir: string;
}

export interface ResettingPersistentProfileLease extends PersistentProfileLeaseBase {
  readonly phase: "resetting";
  readonly requiresReset: true;
  readonly resetUserDataDir: string;
  readonly completeReset: () => Promise<ReadyPersistentProfileLease>;
}

export interface CapacityReductionMaintenanceLease extends PersistentProfileLeaseBase {
  readonly phase: "maintenance";
  readonly requiresReset: true;
  readonly reason: "capacity-reduction";
  readonly resetUserDataDir: string;
  readonly completeRetirement: () => Promise<void>;
}

export type PersistentProfileLease =
  | ReadyPersistentProfileLease
  | ResettingPersistentProfileLease
  | CapacityReductionMaintenanceLease;

interface ProfileStore {
  readonly root: string;
  readonly profilesRoot: string;
  readonly witnessRoot: string;
  readonly registryPath: string;
  readonly secretPath: string;
}

export async function acquirePersistentProfile(
  options: AcquirePersistentProfileOptions,
): Promise<PersistentProfileLease> {
  validateOptions(options);
  const store = await prepareStore(resolveProfileRoot(options));
  const installationSecret = await loadOrCreateInstallationSecret(store);
  const registryLease = await acquireFileLease(join(store.root, ".ipc-registry"), {
    busyError: "PERSISTENT_PROFILE_REGISTRY_BUSY",
    endpointSecret: installationSecret,
    waitMilliseconds: 5_000,
  });

  try {
    const key = createPersistentProfileKey(options, installationSecret);
    const loaded = await loadRegistry(store, installationSecret);
    const registry = loaded.registry;
    if (loaded.recoveryPending) {
      await injectTestFault(options, "recovery-candidate-loaded");
    }
    const physical = await reconcilePhysicalSlots(
      store,
      registry,
      options.maxPersistentProfiles,
    );
    const witnessesChanged = await reconcileAssignmentWitnesses(
      store.witnessRoot,
      registry,
      physical.slots,
      installationSecret,
      loaded.recoveryPending,
    );
    if (loaded.recoveryPending) {
      await injectTestFault(options, "recovery-witnesses-downgraded");
    }
    if (physical.changed || witnessesChanged || loaded.recoveryPending) {
      await writeRegistry(store, registry, installationSecret);
    }
    if (loaded.recoveryPending) {
      await injectTestFault(options, "recovery-registry-committed");
    }

    if (registry.profiles.some((record) =>
      isAssignedRegistryRecord(record) && record.state === "retiring") ||
      usableProfiles(registry).length > options.maxPersistentProfiles) {
      return acquireCapacityReductionMaintenanceLease(
        store,
        registry,
        key,
        options,
        installationSecret,
      );
    }

    const latestProfile = registry.profiles
      .filter((record): record is AssignedRegistryRecord =>
        isAssignedRegistryRecord(record) && record.state !== "retiring")
      .sort(compareMostRecent)[0];
    if (options.onExitIpChange === "stop" && latestProfile &&
      latestProfile.exitIpHash !== key.exitIpHash) {
      throw new Error("EXIT_IP_CHANGED");
    }

    const existing = registry.profiles.find((record): record is AssignedRegistryRecord =>
      isAssignedRegistryRecord(record) &&
      record.profileId === key.profileId &&
      record.state !== "retiring");
    if (existing) {
      const userDataDir = profileDirectory(store, existing.slotId);
      await requireSafeExistingProfileDirectory(store.profilesRoot, userDataDir);
      const profileLease = await acquireProfileLease(
        store,
        existing.slotId,
        installationSecret,
      );
      try {
        existing.lastUsedAt = now(options);
        existing.accessSequence = nextAccessSequence(registry);
        await writeRegistry(store, registry, installationSecret);
        return publicLease(
          store,
          existing,
          userDataDir,
          profileLease,
          installationSecret,
          options,
        );
      } catch (error) {
        await profileLease.release();
        throw error;
      }
    }

    if (usableProfiles(registry).length >= options.maxPersistentProfiles) {
      return recycleLeastRecentlyUsedSlot(
        store,
        registry,
        key,
        options,
        installationSecret,
      );
    }

    const retired = registry.profiles.find((record): record is RetiredSlotTombstone =>
      record.state === "retired");
    if (retired) {
      return activateRetiredSlot(
        store,
        registry,
        retired,
        key,
        options,
        installationSecret,
      );
    }

    if (physical.slots.size >= options.maxPersistentProfiles) {
      throw new Error("PERSISTENT_PROFILE_PHYSICAL_CAPACITY_UNSAFE");
    }

    const timestamp = now(options);
    const record: AssignedRegistryRecord = {
      profileId: key.profileId,
      slotId: `slot-${randomBytes(32).toString("hex")}`,
      exitIpHash: key.exitIpHash,
      createdAt: timestamp,
      lastUsedAt: timestamp,
      accessSequence: nextAccessSequence(registry),
      assignmentGeneration: 1,
      state: "creating",
    };
    registry.profiles.push(record);
    await writeRegistry(store, registry, installationSecret);
    const userDataDir = profileDirectory(store, record.slotId);
    await assertStoreSafeForMutation(store);
    await mkdir(userDataDir, { recursive: false, mode: 0o700 });
    const readyRecord: AssignedRegistryRecord = {
      ...record,
      assignmentGeneration: nextAssignmentGeneration(record.assignmentGeneration),
      state: "ready",
    };
    registry.profiles[registry.profiles.findIndex((candidate) =>
      candidate.slotId === record.slotId)] = readyRecord;
    await persistAssignmentWitness(
      store.witnessRoot,
      readyRecord,
      installationSecret,
    );
    await writeRegistry(store, registry, installationSecret);
    const profileLease = await acquireProfileLease(
      store,
      record.slotId,
      installationSecret,
    );
    return publicLease(
      store,
      readyRecord,
      userDataDir,
      profileLease,
      installationSecret,
      options,
    );
  } finally {
    await registryLease.release();
  }
}

export function defaultPersistentProfileRoot(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData || !isAbsolute(localAppData)) {
      throw new Error("LOCAL_APP_DATA_REQUIRED");
    }
    return resolve(localAppData, "cita-huellas", "browser-profiles", "v1");
  }
  const dataHome = process.env.XDG_DATA_HOME;
  const base = dataHome && isAbsolute(dataHome)
    ? dataHome
    : join(homedir(), ".local", "share");
  return resolve(base, "cita-huellas", "browser-profiles", "v1");
}

function resolveProfileRoot(options: AcquirePersistentProfileOptions): string {
  if (options.testProfileRoot === undefined) return defaultPersistentProfileRoot();
  if (process.env.NODE_ENV !== "test") throw new Error("TEST_PROFILE_ROOT_FORBIDDEN");
  if (!isAbsolute(options.testProfileRoot)) throw new Error("TEST_PROFILE_ROOT_MUST_BE_ABSOLUTE");
  return options.testProfileRoot;
}

function validateOptions(options: AcquirePersistentProfileOptions): void {
  if (!Number.isSafeInteger(options.maxPersistentProfiles) ||
    options.maxPersistentProfiles < 1 || options.maxPersistentProfiles > 1_000) {
    throw new Error("INVALID_MAX_PERSISTENT_PROFILES");
  }
  if (options.onExitIpChange !== "switch-profile" && options.onExitIpChange !== "stop") {
    throw new Error("INVALID_EXIT_IP_CHANGE_POLICY");
  }
  if (options.testFaultInjection !== undefined &&
    (process.env.NODE_ENV !== "test" || typeof options.testFaultInjection !== "function")) {
    throw new Error("PERSISTENT_PROFILE_TEST_FAULT_INJECTION_FORBIDDEN");
  }
}

async function injectTestFault(
  options: AcquirePersistentProfileOptions,
  point: PersistentProfileFaultPoint,
): Promise<void> {
  if (!options.testFaultInjection) return;
  await options.testFaultInjection(point);
}

async function prepareStore(root: string): Promise<ProfileStore> {
  const absoluteRoot = resolve(root);
  assertAllowedProfileRoot(absoluteRoot);
  await assertNoLinkedAncestors(absoluteRoot);
  await mkdir(absoluteRoot, { recursive: true, mode: 0o700 });
  await requirePlainDirectory(absoluteRoot, "UNSAFE_PROFILE_ROOT");
  const canonicalRoot = await realpath(absoluteRoot);
  if (resolve(canonicalRoot) !== absoluteRoot) throw new Error("UNSAFE_PROFILE_ROOT");
  const profilesRoot = join(canonicalRoot, "profiles");
  await assertNoLinkedAncestors(canonicalRoot);
  await requirePlainDirectory(canonicalRoot, "UNSAFE_PROFILE_ROOT");
  if (resolve(await realpath(canonicalRoot)) !== absoluteRoot) {
    throw new Error("UNSAFE_PROFILE_ROOT");
  }
  await mkdir(profilesRoot, { recursive: true, mode: 0o700 });
  await requirePlainDirectory(profilesRoot, "UNSAFE_PROFILE_ROOT");
  const witnessRoot = await prepareAssignmentWitnessRoot(canonicalRoot);
  return {
    root: canonicalRoot,
    profilesRoot,
    witnessRoot,
    registryPath: join(canonicalRoot, REGISTRY_FILENAME),
    secretPath: join(canonicalRoot, SECRET_FILENAME),
  };
}

async function loadOrCreateInstallationSecret(store: ProfileStore): Promise<Buffer> {
  if (await pathExists(store.secretPath)) return readInstallationSecret(store.secretPath);
  const candidates = await discoverSecretCandidates(store.root);
  for (const candidate of candidates.entries) {
    try {
      await readInstallationSecret(candidate.path);
      return await claimInstallationSecret(store, candidate.path);
    } catch {
      // Continue only among bounded, direct, randomly named candidates.
    }
  }
  if (await pathExists(store.registryPath)) {
    throw new Error("PERSISTENT_PROFILE_INSTALLATION_SECRET_MISSING");
  }
  const secret = randomBytes(SECRET_BYTES);
  const temporaryPath = join(store.root, `installation.secret.${randomUUID()}.tmp`);
  await writeExclusiveFile(store, temporaryPath, secret);
  return claimInstallationSecret(store, temporaryPath);
}

async function claimInstallationSecret(
  store: ProfileStore,
  candidatePath: string,
): Promise<Buffer> {
  try {
    await assertStoreSafeForMutation(store);
    await link(candidatePath, store.secretPath);
  } catch (error) {
    if (!isErrorCode(error, "EEXIST") && !isErrorCode(error, "ENOENT")) throw error;
  } finally {
    if (await pathExists(candidatePath)) {
      await assertStoreSafeForMutation(store);
      await unlink(candidatePath);
    }
  }
  return readInstallationSecret(store.secretPath);
}

async function readInstallationSecret(path: string): Promise<Buffer> {
  let result: BoundedFile;
  try {
    result = await readBoundedRegularFile(path, SECRET_BYTES);
  } catch {
    throw new Error("PERSISTENT_PROFILE_INSTALLATION_SECRET_INVALID");
  }
  if (result.bytes.byteLength !== SECRET_BYTES) {
    throw new Error("PERSISTENT_PROFILE_INSTALLATION_SECRET_INVALID");
  }
  if (process.platform !== "win32" && (result.mode & 0o077) !== 0) {
    throw new Error("PERSISTENT_PROFILE_INSTALLATION_SECRET_PERMISSIONS");
  }
  return result.bytes;
}

function loadRegistry(
  store: ProfileStore,
  installationSecret: Uint8Array,
): Promise<LoadedRegistry> {
  return loadStoredRegistry(
    store,
    installationSecret,
    () => assertStoreSafeForMutation(store),
  );
}

function writeRegistry(
  store: ProfileStore,
  registry: RegistryData,
  installationSecret: Uint8Array,
): Promise<void> {
  return writeStoredRegistry(
    store,
    registry,
    installationSecret,
    () => assertStoreSafeForMutation(store),
  );
}

function reconcilePhysicalSlots(
  store: ProfileStore,
  registry: RegistryData,
  configuredMax: number,
) {
  return reconcileStoredPhysicalSlots(
    store.profilesRoot,
    registry,
    configuredMax,
    () => assertStoreSafeForMutation(store),
  );
}

async function recycleLeastRecentlyUsedSlot(
  store: ProfileStore,
  registry: RegistryData,
  key: PersistentProfileKey,
  options: AcquirePersistentProfileOptions,
  installationSecret: Uint8Array,
): Promise<PersistentProfileLease> {
  const candidates = registry.profiles
    .filter((record): record is AssignedRegistryRecord =>
      isAssignedRegistryRecord(record) &&
      (record.state === "ready" || record.state === "resetting"))
    .sort(compareLeastRecent);
  for (const candidate of candidates) {
    let slotLease: FileLease;
    try {
      slotLease = await acquireProfileLease(
        store,
        candidate.slotId,
        installationSecret,
      );
    } catch (error) {
      if (error instanceof Error && error.message === "PERSISTENT_PROFILE_IN_USE") continue;
      throw error;
    }
    try {
      const userDataDir = profileDirectory(store, candidate.slotId);
      await requireSafeExistingProfileDirectory(store.profilesRoot, userDataDir);
      const timestamp = now(options);
      const replacement: AssignedRegistryRecord = {
        profileId: key.profileId,
        slotId: candidate.slotId,
        exitIpHash: key.exitIpHash,
        createdAt: timestamp,
        lastUsedAt: timestamp,
        accessSequence: nextAccessSequence(registry),
        assignmentGeneration: nextAssignmentGeneration(candidate.assignmentGeneration),
        state: "resetting",
      };
      registry.profiles[registry.profiles.indexOf(candidate)] = replacement;
      await persistAssignmentWitness(
        store.witnessRoot,
        replacement,
        installationSecret,
      );
      await injectTestFault(options, "reassignment-witness-persisted");
      await writeRegistry(store, registry, installationSecret);
      return publicLease(
        store,
        replacement,
        userDataDir,
        slotLease,
        installationSecret,
        options,
      );
    } catch (error) {
      await slotLease.release();
      throw error;
    }
  }
  throw new Error("PERSISTENT_PROFILE_CAPACITY_LOCKED");
}

function usableProfiles(registry: RegistryData): AssignedRegistryRecord[] {
  return registry.profiles.filter(isAssignedRegistryRecord);
}

async function activateRetiredSlot(
  store: ProfileStore,
  registry: RegistryData,
  retired: RetiredSlotTombstone,
  key: PersistentProfileKey,
  options: AcquirePersistentProfileOptions,
  installationSecret: Uint8Array,
): Promise<PersistentProfileLease> {
  const slotLease = await acquireProfileLease(
    store,
    retired.slotId,
    installationSecret,
  );
  try {
    const userDataDir = profileDirectory(store, retired.slotId);
    await requireSafeExistingProfileDirectory(store.profilesRoot, userDataDir);
    const timestamp = now(options);
    const replacement: AssignedRegistryRecord = {
      profileId: key.profileId,
      slotId: retired.slotId,
      exitIpHash: key.exitIpHash,
      createdAt: timestamp,
      lastUsedAt: timestamp,
      accessSequence: nextAccessSequence(registry),
      assignmentGeneration: nextAssignmentGeneration(retired.assignmentGeneration),
      state: "resetting",
    };
    registry.profiles[registry.profiles.indexOf(retired)] = replacement;
    await persistAssignmentWitness(
      store.witnessRoot,
      replacement,
      installationSecret,
    );
    await injectTestFault(options, "reassignment-witness-persisted");
    await writeRegistry(store, registry, installationSecret);
    return publicLease(
      store,
      replacement,
      userDataDir,
      slotLease,
      installationSecret,
      options,
    );
  } catch (error) {
    await slotLease.release();
    throw error;
  }
}

async function acquireCapacityReductionMaintenanceLease(
  store: ProfileStore,
  registry: RegistryData,
  requestedKey: PersistentProfileKey,
  options: AcquirePersistentProfileOptions,
  installationSecret: Uint8Array,
): Promise<CapacityReductionMaintenanceLease> {
  const usable = usableProfiles(registry);
  const candidates = [
    ...usable.filter((record) => record.state === "retiring"),
    ...usable
      .filter((record) => record.state !== "retiring" &&
        record.profileId !== requestedKey.profileId)
      .sort(compareLeastRecent),
    ...usable
      .filter((record) => record.state !== "retiring" &&
        record.profileId === requestedKey.profileId)
      .sort(compareLeastRecent),
  ];
  for (const candidate of candidates) {
    let slotLease: FileLease;
    try {
      slotLease = await acquireProfileLease(store, candidate.slotId, installationSecret);
    } catch (error) {
      if (error instanceof Error && error.message === "PERSISTENT_PROFILE_IN_USE") continue;
      throw error;
    }
    try {
      const resetUserDataDir = profileDirectory(store, candidate.slotId);
      await requireSafeExistingProfileDirectory(store.profilesRoot, resetUserDataDir);
      candidate.lastUsedAt = now(options);
      candidate.accessSequence = nextAccessSequence(registry);
      if (candidate.state !== "retiring") {
        candidate.state = "retiring";
        candidate.assignmentGeneration = nextAssignmentGeneration(
          candidate.assignmentGeneration,
        );
        await persistAssignmentWitness(
          store.witnessRoot,
          candidate,
          installationSecret,
        );
      }
      await writeRegistry(store, registry, installationSecret);
      return createMaintenanceLease(
        store,
        candidate,
        resetUserDataDir,
        slotLease,
        installationSecret,
      );
    } catch (error) {
      await slotLease.release();
      throw error;
    }
  }
  throw new Error("PERSISTENT_PROFILE_CAPACITY_REDUCTION_LOCKED");
}

function acquireProfileLease(
  store: ProfileStore,
  slotId: string,
  installationSecret: Uint8Array,
): Promise<FileLease> {
  return acquireFileLease(join(store.root, `.ipc-${slotId}`), {
    busyError: "PERSISTENT_PROFILE_IN_USE",
    endpointSecret: installationSecret,
  });
}

function publicLease(
  store: ProfileStore,
  record: AssignedRegistryRecord,
  userDataDir: string,
  lease: FileLease,
  installationSecret: Uint8Array,
  options: AcquirePersistentProfileOptions,
): PersistentProfileLease {
  if (record.state === "ready") {
    return createReadyLease(record.profileId, userDataDir, lease.release);
  }
  if (record.state !== "resetting") {
    throw new Error("PERSISTENT_PROFILE_RESET_STATE_CHANGED");
  }
  let completePromise: Promise<ReadyPersistentProfileLease> | undefined;
  let releasePromise: Promise<void> | undefined;
  let releaseRequested = false;
  const completeReset = (): Promise<ReadyPersistentProfileLease> => {
    if (releaseRequested) {
      return Promise.reject(new Error("PERSISTENT_PROFILE_LEASE_RELEASED"));
    }
    completePromise ??= completeSlotReset(
      store,
      record,
      installationSecret,
      options,
      () => releaseRequested,
    ).then(() => {
      if (releaseRequested) throw new Error("PERSISTENT_PROFILE_LEASE_RELEASED");
      return createReadyLease(record.profileId, userDataDir, release);
    });
    return completePromise;
  };
  const release = (): Promise<void> => {
    releaseRequested = true;
    releasePromise ??= releaseAfterPendingCompletion(completePromise, lease.release);
    return releasePromise;
  };
  return Object.freeze({
    profileId: record.profileId,
    phase: "resetting" as const,
    requiresReset: true as const,
    resetUserDataDir: userDataDir,
    completeReset,
    release,
  });
}

function createReadyLease(
  profileId: string,
  userDataDir: string,
  release: () => Promise<void>,
): ReadyPersistentProfileLease {
  return Object.freeze({
    profileId,
    phase: "ready" as const,
    requiresReset: false as const,
    userDataDir,
    release,
  });
}

function createMaintenanceLease(
  store: ProfileStore,
  record: AssignedRegistryRecord,
  resetUserDataDir: string,
  lease: FileLease,
  installationSecret: Uint8Array,
): CapacityReductionMaintenanceLease {
  let completionPromise: Promise<void> | undefined;
  let releasePromise: Promise<void> | undefined;
  const completeRetirement = (): Promise<void> => {
    if (releasePromise) return Promise.reject(new Error("PERSISTENT_PROFILE_LEASE_RELEASED"));
    completionPromise ??= completeSlotRetirement(store, record, installationSecret);
    return completionPromise;
  };
  const release = (): Promise<void> => {
    releasePromise ??= releaseAfterPendingCompletion(completionPromise, lease.release);
    return releasePromise;
  };
  return Object.freeze({
    profileId: record.profileId,
    phase: "maintenance" as const,
    requiresReset: true as const,
    reason: "capacity-reduction" as const,
    resetUserDataDir,
    completeRetirement,
    release,
  });
}

async function releaseAfterPendingCompletion(
  completionPromise: Promise<unknown> | undefined,
  releaseLease: () => Promise<void>,
): Promise<void> {
  try {
    await completionPromise;
  } catch {
    // Completion has its own returned rejection. Release must still settle only
    // after closing the exact OS-owned slot lease.
  }
  await releaseLease();
}

async function completeSlotReset(
  store: ProfileStore,
  leasedRecord: AssignedRegistryRecord,
  installationSecret: Uint8Array,
  options: AcquirePersistentProfileOptions,
  releaseRequested: () => boolean,
): Promise<void> {
  const currentSecret = await readInstallationSecret(store.secretPath);
  if (!currentSecret.equals(Buffer.from(installationSecret))) {
    throw new Error("PERSISTENT_PROFILE_INSTALLATION_SECRET_CHANGED");
  }
  if (releaseRequested()) throw new Error("PERSISTENT_PROFILE_LEASE_RELEASED");
  const registryLease = await acquireFileLease(join(store.root, ".ipc-registry"), {
    busyError: "PERSISTENT_PROFILE_REGISTRY_BUSY",
    endpointSecret: installationSecret,
    waitMilliseconds: 5_000,
  });
  try {
    if (releaseRequested()) throw new Error("PERSISTENT_PROFILE_LEASE_RELEASED");
    const loaded = await loadRegistry(store, installationSecret);
    if (loaded.recoveryPending) {
      throw new Error("PERSISTENT_PROFILE_RESET_STATE_CHANGED");
    }
    const registry = loaded.registry;
    const record = registry.profiles.find((candidate): candidate is AssignedRegistryRecord =>
      isAssignedRegistryRecord(candidate) &&
      candidate.profileId === leasedRecord.profileId &&
      candidate.slotId === leasedRecord.slotId);
    if (!record || record.state !== "resetting") {
      throw new Error("PERSISTENT_PROFILE_RESET_STATE_CHANGED");
    }
    await requireSafeExistingProfileDirectory(
      store.profilesRoot,
      profileDirectory(store, record.slotId),
    );
    if (!await assignmentWitnessMatches(
      store.witnessRoot,
      record,
      installationSecret,
    )) {
      throw new Error("PERSISTENT_PROFILE_RESET_STATE_CHANGED");
    }
    if (releaseRequested()) throw new Error("PERSISTENT_PROFILE_LEASE_RELEASED");
    const readyRecord: AssignedRegistryRecord = {
      ...record,
      assignmentGeneration: nextAssignmentGeneration(record.assignmentGeneration),
      state: "ready",
    };
    registry.profiles[registry.profiles.indexOf(record)] = readyRecord;
    await persistAssignmentWitness(
      store.witnessRoot,
      readyRecord,
      installationSecret,
    );
    await injectTestFault(options, "reset-witness-ready");
    if (releaseRequested()) throw new Error("PERSISTENT_PROFILE_LEASE_RELEASED");
    await writeRegistry(store, registry, installationSecret);
    if (releaseRequested()) throw new Error("PERSISTENT_PROFILE_LEASE_RELEASED");
  } finally {
    await registryLease.release();
  }
}

async function completeSlotRetirement(
  store: ProfileStore,
  leasedRecord: AssignedRegistryRecord,
  installationSecret: Uint8Array,
): Promise<void> {
  const currentSecret = await readInstallationSecret(store.secretPath);
  if (!currentSecret.equals(Buffer.from(installationSecret))) {
    throw new Error("PERSISTENT_PROFILE_INSTALLATION_SECRET_CHANGED");
  }
  const registryLease = await acquireFileLease(join(store.root, ".ipc-registry"), {
    busyError: "PERSISTENT_PROFILE_REGISTRY_BUSY",
    endpointSecret: installationSecret,
    waitMilliseconds: 5_000,
  });
  try {
    const loaded = await loadRegistry(store, installationSecret);
    if (loaded.recoveryPending) {
      throw new Error("PERSISTENT_PROFILE_RETIREMENT_STATE_CHANGED");
    }
    const registry = loaded.registry;
    const record = registry.profiles.find((candidate): candidate is AssignedRegistryRecord =>
      isAssignedRegistryRecord(candidate) &&
      candidate.profileId === leasedRecord.profileId &&
      candidate.slotId === leasedRecord.slotId);
    if (!record || record.state !== "retiring") {
      throw new Error("PERSISTENT_PROFILE_RETIREMENT_STATE_CHANGED");
    }
    await requireSafeExistingProfileDirectory(
      store.profilesRoot,
      profileDirectory(store, record.slotId),
    );
    if (!await assignmentWitnessMatches(
      store.witnessRoot,
      record,
      installationSecret,
    )) {
      throw new Error("PERSISTENT_PROFILE_RETIREMENT_STATE_CHANGED");
    }
    const tombstone: RetiredSlotTombstone = {
      slotId: record.slotId,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
      accessSequence: record.accessSequence,
      assignmentGeneration: nextAssignmentGeneration(record.assignmentGeneration),
      state: "retired",
    };
    await persistAssignmentWitness(
      store.witnessRoot,
      tombstone,
      installationSecret,
    );
    registry.profiles[registry.profiles.indexOf(record)] = tombstone;
    await writeRegistry(store, registry, installationSecret);
  } finally {
    await registryLease.release();
  }
}

function profileDirectory(store: ProfileStore, slotId: string): string {
  return resolveProfileSlotDirectory(store.profilesRoot, slotId);
}

function assertAllowedProfileRoot(root: string): void {
  const normalizedRoot = resolve(root);
  const normalizedCwd = resolve(process.cwd());
  if (isAtOrWithin(normalizedCwd, normalizedRoot) ||
    isAtOrWithin(normalizedRoot, normalizedCwd)) {
    throw new Error("UNSAFE_PROFILE_ROOT");
  }
  const segments = normalizedRoot.split(/[\\/]+/).map((segment) => segment.toLowerCase());
  if (segments.some((segment) =>
    segment.startsWith("onedrive") || segment.startsWith("dropbox") ||
    segment.startsWith("icloud") || segment.startsWith("google drive") ||
    segment.startsWith("googledrive") || segment.startsWith("syncthing"))) {
    throw new Error("UNSAFE_PROFILE_ROOT");
  }
}

function isAtOrWithin(parent: string, candidate: string): boolean {
  const child = relative(parent, candidate);
  return child === "" || (!isAbsolute(child) && child !== ".." &&
    !child.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
}

async function assertStoreSafeForMutation(store: ProfileStore): Promise<void> {
  assertAllowedProfileRoot(store.root);
  await assertNoLinkedAncestors(store.root);
  await requirePlainDirectory(store.root, "UNSAFE_PROFILE_ROOT");
  await requirePlainDirectory(store.profilesRoot, "UNSAFE_PROFILE_ROOT");
  await requirePlainDirectory(store.witnessRoot, "UNSAFE_PROFILE_ROOT");
  const [canonicalRoot, canonicalProfilesRoot, canonicalWitnessRoot] = await Promise.all([
    realpath(store.root),
    realpath(store.profilesRoot),
    realpath(store.witnessRoot),
  ]);
  if (resolve(canonicalRoot) !== resolve(store.root) ||
    resolve(canonicalProfilesRoot) !== resolve(store.profilesRoot) ||
    resolve(canonicalWitnessRoot) !== resolve(store.witnessRoot) ||
    !isDirectChild(canonicalRoot, canonicalProfilesRoot) ||
    !isDirectChild(canonicalRoot, canonicalWitnessRoot)) {
    throw new Error("UNSAFE_PROFILE_ROOT");
  }
}

async function requirePlainDirectory(path: string, errorCode: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(errorCode);
}

function now(options: AcquirePersistentProfileOptions): number {
  const value = options.now?.() ?? Date.now();
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("INVALID_PROFILE_CLOCK");
  return value;
}

function compareMostRecent(
  left: AssignedRegistryRecord,
  right: AssignedRegistryRecord,
): number {
  return right.accessSequence === left.accessSequence
    ? right.profileId.localeCompare(left.profileId)
    : right.accessSequence < left.accessSequence ? -1 : 1;
}

function compareLeastRecent(
  left: AssignedRegistryRecord,
  right: AssignedRegistryRecord,
): number {
  return left.accessSequence === right.accessSequence
    ? left.profileId.localeCompare(right.profileId)
    : left.accessSequence < right.accessSequence ? -1 : 1;
}

function nextAccessSequence(registry: RegistryData): number {
  let current = 0;
  for (const record of registry.profiles) {
    if (record.accessSequence > current) current = record.accessSequence;
  }
  if (current === Number.MAX_SAFE_INTEGER) {
    throw new Error("PERSISTENT_PROFILE_ACCESS_SEQUENCE_EXHAUSTED");
  }
  return current + 1;
}

interface SecretCandidateDiscovery {
  readonly entries: readonly {
    readonly path: string;
    readonly modifiedAt: number;
  }[];
}

async function discoverSecretCandidates(root: string): Promise<SecretCandidateDiscovery> {
  const directory = await opendir(root);
  const candidates: Array<{ readonly path: string; readonly modifiedAt: number }> = [];
  let visitedEntries = 0;
  try {
    for await (const entry of directory) {
      visitedEntries += 1;
      if (visitedEntries > 128) {
        throw new Error("PERSISTENT_PROFILE_RECOVERY_BUDGET_EXCEEDED");
      }
      if (!/^installation\.secret\.[0-9a-f-]{36}\.tmp$/.test(entry.name)) continue;
      const path = join(root, entry.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      candidates.push({ path, modifiedAt: info.mtimeMs });
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt ||
    right.path.localeCompare(left.path));
  return { entries: candidates };
}

async function writeExclusiveFile(
  store: ProfileStore,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  await assertStoreSafeForMutation(store);
  if (!isDirectChild(store.root, path)) throw new Error("UNSAFE_PROFILE_PATH");
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
