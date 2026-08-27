import { lstat, mkdir, opendir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { isDirectChild } from "./persistent-profile-filesystem.js";
import {
  REGISTRY_MAX_RECORDS,
  type RegistryData,
} from "./persistent-profile-registry-codec.js";

export interface PhysicalReconciliation {
  readonly slots: Set<string>;
  readonly changed: boolean;
}

export async function reconcilePhysicalSlots(
  profilesRoot: string,
  registry: RegistryData,
  configuredMax: number,
  assertSafeForMutation: () => Promise<void>,
): Promise<PhysicalReconciliation> {
  const physicalSlots = await scanPhysicalSlots(profilesRoot);
  const registrySlots = new Set(registry.profiles.map((record) => record.slotId));
  for (const slotId of physicalSlots) {
    if (!registrySlots.has(slotId)) throw new Error("PERSISTENT_PROFILE_ORPHAN_SLOT");
  }
  let changed = false;
  for (let index = 0; index < registry.profiles.length;) {
    const record = registry.profiles[index]!;
    const directory = profileDirectory(profilesRoot, record.slotId);
    if (record.state === "creating") {
      if (!physicalSlots.has(record.slotId)) {
        if (physicalSlots.size >= configuredMax) {
          registry.profiles.splice(index, 1);
          changed = true;
          continue;
        }
        await assertSafeForMutation();
        await mkdir(directory, { recursive: false, mode: 0o700 });
        physicalSlots.add(record.slotId);
      } else {
        await requireSafeExistingProfileDirectory(profilesRoot, directory);
      }
      record.state = "resetting";
      changed = true;
    } else if (!physicalSlots.has(record.slotId)) {
      if (record.state !== "resetting") {
        throw new Error("PERSISTENT_PROFILE_DIRECTORY_MISSING");
      }
      await assertSafeForMutation();
      await mkdir(directory, { recursive: false, mode: 0o700 });
      physicalSlots.add(record.slotId);
    } else {
      await requireSafeExistingProfileDirectory(profilesRoot, directory);
    }
    index += 1;
  }
  if (physicalSlots.size !== registry.profiles.length) {
    throw new Error("PERSISTENT_PROFILE_PHYSICAL_LAYOUT_INVALID");
  }
  return { slots: physicalSlots, changed };
}

export function profileDirectory(profilesRoot: string, slotId: string): string {
  if (!/^slot-[a-f\d]{64}$/.test(slotId)) {
    throw new Error("PERSISTENT_PROFILE_REGISTRY_INVALID");
  }
  const directory = resolve(profilesRoot, slotId);
  if (!isDirectChild(profilesRoot, directory)) throw new Error("UNSAFE_PROFILE_PATH");
  return directory;
}

export async function requireSafeExistingProfileDirectory(
  root: string,
  directory: string,
): Promise<void> {
  if (!isDirectChild(root, directory)) throw new Error("UNSAFE_PROFILE_PATH");
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("UNSAFE_PROFILE_PATH");
  const [realRoot, realDirectory] = await Promise.all([realpath(root), realpath(directory)]);
  if (!isDirectChild(realRoot, realDirectory) || resolve(directory) !== resolve(realDirectory)) {
    throw new Error("UNSAFE_PROFILE_PATH");
  }
}

async function scanPhysicalSlots(profilesRoot: string): Promise<Set<string>> {
  const directory = await opendir(profilesRoot);
  const slots = new Set<string>();
  let visited = 0;
  try {
    for await (const entry of directory) {
      visited += 1;
      if (visited > REGISTRY_MAX_RECORDS) {
        throw new Error("PERSISTENT_PROFILE_PHYSICAL_SCAN_BUDGET_EXCEEDED");
      }
      if (!/^slot-[a-f\d]{64}$/.test(entry.name)) {
        throw new Error("PERSISTENT_PROFILE_PHYSICAL_LAYOUT_INVALID");
      }
      const path = join(profilesRoot, entry.name);
      await requireSafeExistingProfileDirectory(profilesRoot, path);
      slots.add(entry.name);
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  return slots;
}
