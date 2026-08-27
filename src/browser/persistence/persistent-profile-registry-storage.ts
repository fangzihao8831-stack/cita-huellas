import { randomBytes, randomUUID } from "node:crypto";
import { lstat, open, opendir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import {
  isDirectChild,
  pathExists,
  readBoundedRegularFile,
  syncDirectory,
} from "./persistent-profile-filesystem.js";
import {
  createSignedRegistry,
  sanitizeRegistry,
  type RegistryData,
} from "./persistent-profile-registry-codec.js";

export const REGISTRY_FILENAME = "registry.v1.json";

const REGISTRY_MAX_BYTES = 1_048_576;
const RECOVERY_SCAN_BUDGET = 128;

export interface RegistryStorageStore {
  readonly root: string;
  readonly registryPath: string;
}

export interface LoadedRegistry {
  readonly registry: RegistryData;
  /** A candidate is only in memory and must be committed after reset downgrade. */
  readonly recoveryPending: boolean;
}

interface RecoveryCandidate {
  readonly path: string;
  readonly modifiedAt: number;
}

interface ParsedRegistryCandidate extends RecoveryCandidate {
  readonly registry: RegistryData;
}

interface CandidateDiscovery {
  readonly entries: readonly RecoveryCandidate[];
  readonly sawRegistryArtifact: boolean;
}

export async function loadRegistry(
  store: RegistryStorageStore,
  installationSecret: Uint8Array,
  assertSafeForMutation: () => Promise<void>,
): Promise<LoadedRegistry> {
  const candidates = await discoverCandidates(
    store.root,
    /^registry\.v1\.[0-9a-f-]{36}\.(?:tmp|backup)$/,
    "registry.v1.",
  );
  const validCandidates = await parseValidRegistryCandidates(
    candidates.entries,
    installationSecret,
  );
  if (await pathExists(store.registryPath)) {
    try {
      const current = await parseRegistryFile(store.registryPath, installationSecret);
      const newest = selectUniqueNewestRegistry(validCandidates);
      if (newest && newest.registry.generation > current.generation) {
        return { registry: newest.registry, recoveryPending: true };
      }
      if (newest && newest.registry.generation === current.generation &&
        newest.registry.transactionId !== current.transactionId) {
        throw new Error("PERSISTENT_PROFILE_REGISTRY_AMBIGUOUS");
      }
      await cleanupCommittedRegistryCandidates(
        store,
        validCandidates,
        current.generation,
        assertSafeForMutation,
      );
      return { registry: current, recoveryPending: false };
    } catch (error) {
      if (error instanceof Error &&
        error.message === "PERSISTENT_PROFILE_REGISTRY_AMBIGUOUS") {
        throw error;
      }
      const recovered = selectUniqueNewestRegistry(validCandidates);
      if (recovered) return { registry: recovered.registry, recoveryPending: true };
      if (error instanceof Error &&
        error.message === "PERSISTENT_PROFILE_REGISTRY_TOO_LARGE") {
        throw error;
      }
      throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
    }
  }
  const recovered = selectUniqueNewestRegistry(validCandidates);
  if (recovered) return { registry: recovered.registry, recoveryPending: true };
  if (candidates.sawRegistryArtifact) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  return {
    registry: createSignedRegistry(0, `tx-${"0".repeat(64)}`, [], installationSecret),
    recoveryPending: false,
  };
}

export async function writeRegistry(
  store: RegistryStorageStore,
  registry: RegistryData,
  installationSecret: Uint8Array,
  assertSafeForMutation: () => Promise<void>,
): Promise<void> {
  await assertSafeForMutation();
  const next = createSignedRegistry(
    registry.generation + 1,
    `tx-${randomBytes(32).toString("hex")}`,
    registry.profiles,
    installationSecret,
  );
  const serialized = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, "utf8");
  if (serialized.byteLength > REGISTRY_MAX_BYTES) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_TOO_LARGE");
  }
  const temporaryPath = join(store.root, `registry.v1.${randomUUID()}.tmp`);
  await writeExclusiveFile(store, temporaryPath, serialized, assertSafeForMutation);
  let backupPath: string | undefined;
  try {
    if (await pathExists(store.registryPath)) {
      backupPath = join(store.root, `registry.v1.${randomUUID()}.backup`);
      await assertSafeForMutation();
      await rename(store.registryPath, backupPath);
    }
    await assertSafeForMutation();
    await rename(temporaryPath, store.registryPath);
    await syncDirectory(store.root);
    registry.generation = next.generation;
    registry.transactionId = next.transactionId;
    registry.profiles = next.profiles;
    registry.mac = next.mac;
    if (backupPath) {
      await assertSafeForMutation();
      await unlink(backupPath);
    }
    const remaining = await discoverCandidates(
      store.root,
      /^registry\.v1\.[0-9a-f-]{36}\.(?:tmp|backup)$/,
      "registry.v1.",
    );
    await cleanupCommittedRegistryCandidates(
      store,
      await parseValidRegistryCandidates(remaining.entries, installationSecret),
      registry.generation,
      assertSafeForMutation,
    );
  } catch (error) {
    if (backupPath && !await pathExists(store.registryPath) && await pathExists(backupPath)) {
      await assertSafeForMutation();
      await rename(backupPath, store.registryPath);
    }
    throw error;
  } finally {
    if (await pathExists(temporaryPath)) {
      await assertSafeForMutation();
      await unlink(temporaryPath);
    }
  }
}

async function parseValidRegistryCandidates(
  candidates: readonly RecoveryCandidate[],
  installationSecret: Uint8Array,
): Promise<ParsedRegistryCandidate[]> {
  const parsed: ParsedRegistryCandidate[] = [];
  for (const candidate of candidates) {
    try {
      parsed.push({
        ...candidate,
        registry: await parseRegistryFile(candidate.path, installationSecret),
      });
    } catch {
      // Invalid or unauthenticated metadata never participates in recovery.
    }
  }
  return parsed;
}

function selectUniqueNewestRegistry(
  candidates: readonly ParsedRegistryCandidate[],
): ParsedRegistryCandidate | null {
  if (candidates.length === 0) return null;
  const newestGeneration = Math.max(...candidates.map((candidate) =>
    candidate.registry.generation));
  const newest = candidates.filter((candidate) =>
    candidate.registry.generation === newestGeneration);
  const identities = new Set(newest.map((candidate) =>
    `${candidate.registry.transactionId}\0${candidate.registry.mac}`));
  if (identities.size !== 1) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_AMBIGUOUS");
  }
  return newest.sort((left, right) =>
    right.modifiedAt - left.modifiedAt || right.path.localeCompare(left.path))[0]!;
}

async function parseRegistryFile(
  path: string,
  installationSecret: Uint8Array,
): Promise<RegistryData> {
  let value: unknown;
  try {
    const file = await readBoundedRegularFile(path, REGISTRY_MAX_BYTES);
    value = JSON.parse(file.bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof Error && error.message === "FILE_BUDGET_EXCEEDED") {
      throw new Error("PERSISTENT_PROFILE_REGISTRY_TOO_LARGE");
    }
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  return sanitizeRegistry(value, installationSecret);
}

async function cleanupCommittedRegistryCandidates(
  store: RegistryStorageStore,
  candidates: readonly ParsedRegistryCandidate[],
  committedGeneration: number,
  assertSafeForMutation: () => Promise<void>,
): Promise<void> {
  for (const candidate of candidates) {
    if (candidate.registry.generation > committedGeneration ||
      !isDirectChild(store.root, candidate.path) ||
      !/^registry\.v1\.[0-9a-f-]{36}\.(?:tmp|backup)$/.test(
        candidate.path.slice(store.root.length + 1),
      )) {
      continue;
    }
    await unlinkRegistryMetadata(store, candidate.path, assertSafeForMutation);
  }
}

async function unlinkRegistryMetadata(
  store: RegistryStorageStore,
  path: string,
  assertSafeForMutation: () => Promise<void>,
): Promise<void> {
  const filename = path.slice(store.root.length + 1);
  if (!isDirectChild(store.root, path) ||
    !/^registry\.v1\.[0-9a-f-]{36}\.(?:tmp|backup)$/.test(filename)) {
    throw new Error("UNSAFE_PROFILE_PATH");
  }
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("UNSAFE_PROFILE_PATH");
  await assertSafeForMutation();
  await unlink(path);
}

async function discoverCandidates(
  root: string,
  acceptedName: RegExp,
  artifactPrefix?: string,
): Promise<CandidateDiscovery> {
  const directory = await opendir(root);
  const candidates: RecoveryCandidate[] = [];
  let visitedEntries = 0;
  let sawRegistryArtifact = false;
  try {
    for await (const entry of directory) {
      visitedEntries += 1;
      if (visitedEntries > RECOVERY_SCAN_BUDGET) {
        throw new Error("PERSISTENT_PROFILE_RECOVERY_BUDGET_EXCEEDED");
      }
      if (artifactPrefix && entry.name.startsWith(artifactPrefix) &&
        entry.name !== REGISTRY_FILENAME) {
        sawRegistryArtifact = true;
      }
      if (!acceptedName.test(entry.name)) continue;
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
  return { entries: candidates, sawRegistryArtifact };
}

async function writeExclusiveFile(
  store: RegistryStorageStore,
  path: string,
  bytes: Uint8Array,
  assertSafeForMutation: () => Promise<void>,
): Promise<void> {
  await assertSafeForMutation();
  if (!isDirectChild(store.root, path)) throw new Error("UNSAFE_PROFILE_PATH");
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
