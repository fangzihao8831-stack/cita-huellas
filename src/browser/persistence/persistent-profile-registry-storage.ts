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

/** Versioned metadata only; the old v1 physical registry is never consumed. */
export const REGISTRY_FILENAME = "registry.v2.json";

const REGISTRY_MAX_BYTES = 1_048_576;
const RECOVERY_SCAN_BUDGET = 128;
const REGISTRY_ARTIFACT = /^registry\.v2\.[0-9a-f-]{36}\.(?:tmp|backup)$/;
const RECOVERY_ARTIFACT = /^registry\.v2\..+\.(?:tmp|backup)$/;

export interface RegistryStorageStore {
  readonly root: string;
  readonly registryPath: string;
}

export interface LoadedRegistry {
  readonly registry: RegistryData;
  /** A candidate is in memory and must be committed before use. */
  readonly recoveryPending: boolean;
}

interface RecoveryCandidate {
  readonly path: string;
  readonly modifiedAt: number;
}

interface ParsedRegistryCandidate extends RecoveryCandidate {
  readonly registry: RegistryData;
}

interface DiscoveredCandidates {
  readonly candidates: RecoveryCandidate[];
  /** Any v2 tmp/backup entry, including malformed or unsafe entries. */
  readonly hasRecoveryArtifacts: boolean;
  /** A v2 artifact had an invalid name or filesystem type. */
  readonly hasInvalidArtifact: boolean;
}

interface ParsedCandidates {
  readonly candidates: ParsedRegistryCandidate[];
  /** A matching artifact existed but could not be authenticated/parsed. */
  readonly hasInvalidCandidate: boolean;
}

export async function loadRegistry(
  store: RegistryStorageStore,
  installationSecret: Uint8Array,
  assertSafeForMutation: () => Promise<void>,
): Promise<LoadedRegistry> {
  const discovered = await discoverCandidates(store.root);
  const parsedCandidates = await parseValidRegistryCandidates(
    discovered.candidates,
    installationSecret,
  );
  const validCandidates = parsedCandidates.candidates;
  if (discovered.hasInvalidArtifact || parsedCandidates.hasInvalidCandidate) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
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
  if (discovered.hasRecoveryArtifacts) {
    // An empty v2 directory is the only safe first-start state. Once a
    // transaction artifact exists, silently starting from an empty registry
    // could create duplicate remote profiles after a crash.
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  // `registry.v1.json` and its old artifacts are intentionally ignored. They
  // may describe local browser directories and are not a migration source.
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
    registry.unknownRemoteProfileIds,
  );
  const serialized = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, "utf8");
  if (serialized.byteLength > REGISTRY_MAX_BYTES) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_TOO_LARGE");
  }
  const temporaryPath = join(store.root, `registry.v2.${randomUUID()}.tmp`);
  await writeExclusiveFile(store, temporaryPath, serialized, assertSafeForMutation);
  let backupPath: string | undefined;
  try {
    if (await pathExists(store.registryPath)) {
      backupPath = join(store.root, `registry.v2.${randomUUID()}.backup`);
      await assertSafeForMutation();
      await rename(store.registryPath, backupPath);
    }
    await assertSafeForMutation();
    await rename(temporaryPath, store.registryPath);
    await syncDirectory(store.root);
    registry.generation = next.generation;
    registry.transactionId = next.transactionId;
    // Preserve object identity for the in-flight lease manager. The registry
    // mutates records around remote calls, so replacing the array with the
    // codec's sanitized copies would leave those closures holding stale
    // `creating`/`starting` records.
    const existingByLogicalId = new Map(registry.profiles.map((record) =>
      [record.logicalProfileId, record] as const));
    const currentProfiles = next.profiles.map((sanitized) => {
      const current = existingByLogicalId.get(sanitized.logicalProfileId);
      if (current === undefined) return sanitized;
      Object.assign(current, sanitized);
      return current;
    });
    registry.profiles.splice(0, registry.profiles.length, ...currentProfiles);
    registry.unknownRemoteProfileIds = next.unknownRemoteProfileIds;
    registry.mac = next.mac;
    if (backupPath) {
      await assertSafeForMutation();
      await unlink(backupPath);
    }
    const remaining = await discoverCandidates(store.root);
    await cleanupCommittedRegistryCandidates(
      store,
      (await parseValidRegistryCandidates(remaining.candidates, installationSecret)).candidates,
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
): Promise<ParsedCandidates> {
  const parsed: ParsedRegistryCandidate[] = [];
  let hasInvalidCandidate = false;
  for (const candidate of candidates) {
    try {
      parsed.push({
        ...candidate,
        registry: await parseRegistryFile(candidate.path, installationSecret),
      });
    } catch {
      hasInvalidCandidate = true;
    }
  }
  return { candidates: parsed, hasInvalidCandidate };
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
  if (identities.size !== 1) throw new Error("PERSISTENT_PROFILE_REGISTRY_AMBIGUOUS");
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
    value = JSON.parse(file.bytes.toString("utf8")) as unknown;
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
      !REGISTRY_ARTIFACT.test(candidate.path.slice(store.root.length + 1))) continue;
    const info = await lstat(candidate.path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("UNSAFE_PROFILE_PATH");
    await assertSafeForMutation();
    await unlink(candidate.path);
  }
}

async function discoverCandidates(root: string): Promise<DiscoveredCandidates> {
  const directory = await opendir(root);
  const candidates: RecoveryCandidate[] = [];
  let hasRecoveryArtifacts = false;
  let hasInvalidArtifact = false;
  let visitedEntries = 0;
  try {
    for await (const entry of directory) {
      visitedEntries += 1;
      if (visitedEntries > RECOVERY_SCAN_BUDGET) {
        throw new Error("PERSISTENT_PROFILE_RECOVERY_BUDGET_EXCEEDED");
      }
      if (!RECOVERY_ARTIFACT.test(entry.name)) continue;
      hasRecoveryArtifacts = true;
      if (!REGISTRY_ARTIFACT.test(entry.name)) {
        hasInvalidArtifact = true;
        continue;
      }
      const path = join(root, entry.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) {
        hasInvalidArtifact = true;
        continue;
      }
      candidates.push({ path, modifiedAt: info.mtimeMs });
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  candidates.sort((left, right) =>
    right.modifiedAt - left.modifiedAt || right.path.localeCompare(left.path));
  return { candidates, hasRecoveryArtifacts, hasInvalidArtifact };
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
