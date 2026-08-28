import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, expectTypeOf, it } from "vitest";

import {
  acquireFileLease,
  acquirePersistentProfile,
  createPersistentProfileKey,
  deriveIpcLeaseEndpoint,
  type CapacityReductionMaintenanceLease,
  type PersistentProfileLease,
  type ReadyPersistentProfileLease,
  type ResettingPersistentProfileLease,
} from "../../../src/browser/persistence/index.js";
import {
  createSignedRegistry,
  type RegistryRecord,
} from "../../../src/browser/persistence/persistent-profile-registry-codec.js";

const IPC_SECRET = Buffer.alloc(32, 0x5a);
const IPC_SECRET_BASE64 = IPC_SECRET.toString("base64");

const roots: string[] = [];
const leases: PersistentProfileLease[] = [];
const children: ChildProcess[] = [];
const persistenceModuleUrl = pathToFileURL(resolve(
  "src/browser/persistence/index.ts",
)).href;

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  await Promise.allSettled(leases.splice(0).map((lease) => lease.release()));
  await Promise.allSettled(roots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
  })));
});

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "cita-profile-test-"));
  roots.push(value);
  return value;
}

function options(
  profileRoot: string,
  overrides: Partial<Parameters<typeof acquirePersistentProfile>[0]> = {},
): Parameters<typeof acquirePersistentProfile>[0] {
  return {
    exitAddress: "8.8.8.8",
    maxPersistentProfiles: 25,
    onExitIpChange: "switch-profile",
    testProfileRoot: profileRoot,
    ...overrides,
  };
}

async function acquire(
  profileRoot: string,
  overrides: Partial<Parameters<typeof acquirePersistentProfile>[0]> = {},
): Promise<PersistentProfileLease> {
  const lease = await acquirePersistentProfile(options(profileRoot, overrides));
  leases.push(lease);
  return lease;
}

function leaseDirectory(lease: PersistentProfileLease): string {
  if (lease.phase === "ready") return lease.userDataDir;
  return lease.resetUserDataDir;
}

type RegistryFaultPoint =
  | "recovery-candidate-loaded"
  | "recovery-witnesses-downgraded"
  | "recovery-registry-committed"
  | "reassignment-witness-persisted"
  | "reset-witness-ready";

function optionsWithInjectedFailure(
  profileRoot: string,
  point: RegistryFaultPoint,
): Parameters<typeof acquirePersistentProfile>[0] {
  return {
    ...options(profileRoot, { maxPersistentProfiles: 1 }),
    testFaultInjection: async (actualPoint: string) => {
      if (actualPoint === point) throw new Error(`INJECTED_${point}`);
    },
  } as Parameters<typeof acquirePersistentProfile>[0];
}

async function prepareStaleARecoveryOverReadyB(profileRoot: string): Promise<Buffer> {
  const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
  await first.release();
  const staleRegistry = await readFile(join(profileRoot, "registry.v1.json"));

  const reassigned = await acquire(profileRoot, {
    exitAddress: "8.8.4.4",
    maxPersistentProfiles: 1,
  });
  if (reassigned.phase !== "resetting") throw new Error("expected reset lease");
  const readyForB = await reassigned.completeReset();
  await writeFile(join(readyForB.userDataDir, "owner-marker"), "exit-b", "utf8");
  await readyForB.release();
  return staleRegistry;
}

async function writeAuthenticatedRegistryFixture(
  profileRoot: string,
  mutate: (registry: { profiles: Array<{ state: string }> }) => void,
): Promise<void> {
  const registryPath = join(profileRoot, "registry.v1.json");
  const registry = JSON.parse(await readFile(registryPath, "utf8")) as {
    version: 1;
    generation: number;
    transactionId: string;
    profiles: Array<Record<string, unknown> & { state: string }>;
    mac: string;
  };
  mutate(registry);
  registry.generation += 1;
  registry.transactionId = `tx-${randomBytes(32).toString("hex")}`;
  const payload = JSON.stringify({
    version: registry.version,
    generation: registry.generation,
    transactionId: registry.transactionId,
    profiles: registry.profiles,
  });
  const secret = await readFile(join(profileRoot, "installation.secret"));
  registry.mac = `hmac-sha256:${createHmac("sha256", secret)
    .update("cita-huellas-registry-v2\0", "utf8")
    .update(payload, "utf8")
    .digest("hex")}`;
  await writeFile(registryPath, `${JSON.stringify(registry)}\n`, "utf8");
}

function spawnModule(script: string, environment: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, [
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    script,
  ], {
    env: { ...process.env, NODE_ENV: "test", ...environment },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  return child;
}

function nextLine(child: ChildProcess): Promise<string> {
  return new Promise((resolveLine, reject) => {
    let stdout = "";
    let stderr = "";
    const onStdout = (chunk: Buffer): void => {
      stdout += chunk.toString("utf8");
      const newline = stdout.indexOf("\n");
      if (newline >= 0) {
        cleanup();
        resolveLine(stdout.slice(0, newline));
      }
    };
    const onStderr = (chunk: Buffer): void => {
      stderr += chunk.toString("utf8");
    };
    const onExit = (code: number | null): void => {
      cleanup();
      reject(new Error(`child exited ${String(code)} before output: ${stderr}`));
    };
    const cleanup = (): void => {
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.on("exit", onExit);
  });
}

function waitForExit(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolveExit) => child.once("exit", resolveExit));
}

describe("acquirePersistentProfile", () => {
  it("recreates a missing resetting slot after a crash between quarantine rename and mkdir", async () => {
    const profileRoot = await root();
    const initial = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    if (initial.phase === "resetting") {
      const ready = await initial.completeReset();
      await ready.release();
    } else {
      await initial.release();
    }

    const reassigned = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    if (reassigned.phase !== "resetting") throw new Error("expected reassignment reset");
    const missingSlot = reassigned.resetUserDataDir;
    await rm(missingSlot, { recursive: true, force: true });
    await reassigned.release();

    const recovered = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(recovered.phase).toBe("resetting");
    await expect(stat(missingSlot)).resolves.toMatchObject({});
  });
  it("derives one profile identity from equivalent canonical exit IPs alone", () => {
    const secret = Buffer.alloc(32, 0x33);
    const compressed = createPersistentProfileKey({
      exitAddress: "2001:4860:4860::8888",
    }, secret);
    const expanded = createPersistentProfileKey({
      exitAddress: "2001:4860:4860:0:0:0:0:8888",
    }, secret);

    expect(compressed.profileId).toBe(expanded.profileId);
    expect(compressed.exitIpHash).toBe(expanded.exitIpHash);
    expect(compressed).not.toHaveProperty("registryApplicantIdentity");
    expect(compressed).not.toHaveProperty("registryRouteFingerprint");
  });

  it("does not expose applicant or route identity in the public options", async () => {
    const profileRoot = await root();
    type PublicOptions = Parameters<typeof acquirePersistentProfile>[0];
    type HasApplicantIdentity = "applicantIdentityHash" extends keyof PublicOptions
      ? true
      : false;
    type HasRouteFingerprint = "routeFingerprint" extends keyof PublicOptions
      ? true
      : false;
    const publicOptions = options(profileRoot);

    expectTypeOf<HasApplicantIdentity>().toEqualTypeOf<false>();
    expectTypeOf<HasRouteFingerprint>().toEqualTypeOf<false>();
    expect(publicOptions).not.toHaveProperty("applicantIdentityHash");
    expect(publicOptions).not.toHaveProperty("routeFingerprint");
  });

  it("reuses the same opaque profile for the same exit address", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    await writeFile(join(leaseDirectory(first), "cache-marker"), "retained", "utf8");

    const second = await acquire(profileRoot);

    expect(second.profileId).toBe(first.profileId);
    await expect(readFile(join(leaseDirectory(second), "cache-marker"), "utf8"))
      .resolves.toBe("retained");
  });

  it("selects the matching prior profile when the observed exit address changes and later returns", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { exitAddress: "8.8.8.8" });
    await first.release();
    const changed = await acquire(profileRoot, { exitAddress: "8.8.4.4" });
    await changed.release();
    const returned = await acquire(profileRoot, { exitAddress: "8.8.8.8" });

    expect(changed.profileId).not.toBe(first.profileId);
    expect(returned.profileId).toBe(first.profileId);
  });

  it("stops on an exit-address change when configured to stop", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { exitAddress: "8.8.8.8" });
    await first.release();

    await expect(acquirePersistentProfile(options(profileRoot, {
      exitAddress: "8.8.4.4",
      onExitIpChange: "stop",
    }))).rejects.toThrow("EXIT_IP_CHANGED");
  });

  it("compares stop policy with the most recently used exit even when an older profile matches", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { exitAddress: "8.8.8.8" });
    await first.release();
    const changed = await acquire(profileRoot, { exitAddress: "8.8.4.4" });
    await changed.release();

    await expect(acquirePersistentProfile(options(profileRoot, {
      exitAddress: "8.8.8.8",
      onExitIpChange: "stop",
    }))).rejects.toThrow("EXIT_IP_CHANGED");
  });

  it("stores no applicant or route identity in registry records", async () => {
    const profileRoot = await root();
    const lease = await acquire(profileRoot);
    await lease.release();
    const registry = JSON.parse(await readFile(
      join(profileRoot, "registry.v1.json"),
      "utf8",
    )) as { profiles: Array<Record<string, unknown>> };

    expect(registry.profiles[0]).not.toHaveProperty("applicantIdentityHash");
    expect(registry.profiles[0]).not.toHaveProperty("routeFingerprint");
  });

  it("reassigns exactly the globally least-recently-used unlocked physical slot", async () => {
    const profileRoot = await root();
    let instant = 1_000;
    const now = () => instant++;
    const oldest = await acquire(profileRoot, {
      exitAddress: "8.8.8.8",
      maxPersistentProfiles: 2,
      now,
    });
    await oldest.release();
    const newer = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
      now,
    });
    await newer.release();
    await writeFile(join(leaseDirectory(newer), "cache-marker"), "requires-reset", "utf8");
    const refreshed = await acquire(profileRoot, {
      exitAddress: "8.8.8.8",
      maxPersistentProfiles: 2,
      now,
    });
    await refreshed.release();

    const replacement = await acquire(profileRoot, {
      exitAddress: "1.0.0.1",
      maxPersistentProfiles: 2,
      now,
    });

    expect(replacement.profileId).not.toBe(newer.profileId);
    expect(leaseDirectory(replacement)).toBe(leaseDirectory(newer));
    expect(replacement.requiresReset).toBe(true);
    await expect(readFile(join(leaseDirectory(replacement), "cache-marker"), "utf8"))
      .resolves.toBe("requires-reset");
    expect(await readdir(join(profileRoot, "profiles"))).toHaveLength(2);
    await expect(mkdir(leaseDirectory(refreshed))).rejects.toThrow();
  });

  it("never evicts a locked LRU profile and instead recycles the oldest unlocked slot", async () => {
    const profileRoot = await root();
    let instant = 1_000;
    const now = () => instant++;
    const lockedOldest = await acquire(profileRoot, {
      exitAddress: "8.8.8.8",
      maxPersistentProfiles: 2,
      now,
    });
    const unlockedNewer = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
      now,
    });
    const unlockedDirectory = leaseDirectory(unlockedNewer);
    await unlockedNewer.release();

    const replacement = await acquire(profileRoot, {
      exitAddress: "1.0.0.1",
      maxPersistentProfiles: 2,
      now,
    });

    expect(leaseDirectory(replacement)).toBe(unlockedDirectory);
    expect(leaseDirectory(replacement)).not.toBe(leaseDirectory(lockedOldest));
    await lockedOldest.release();
    await replacement.release();
  });

  it("evicts the true LRU when every wall-clock reading is identical", async () => {
    const profileRoot = await root();
    const constantNow = () => 1_000;
    const first = await acquire(profileRoot, {
      exitAddress: "8.8.8.8",
      maxPersistentProfiles: 2,
      now: constantNow,
    });
    await first.release();
    const second = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
      now: constantNow,
    });
    await second.release();
    const [recentIp, recent, stale] = first.profileId.localeCompare(second.profileId) < 0
      ? ["8.8.8.8", first, second] as const
      : ["8.8.4.4", second, first] as const;
    const refreshed = await acquire(profileRoot, {
      exitAddress: recentIp,
      maxPersistentProfiles: 2,
      now: constantNow,
    });
    await refreshed.release();

    const replacement = await acquire(profileRoot, {
      exitAddress: "1.1.1.1",
      maxPersistentProfiles: 2,
      now: constantNow,
    });

    expect(leaseDirectory(replacement)).toBe(leaseDirectory(stale));
    expect(leaseDirectory(replacement)).not.toBe(leaseDirectory(recent));
  });

  it("evicts the true LRU when the wall clock moves backwards", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, {
      exitAddress: "8.8.8.8",
      maxPersistentProfiles: 2,
      now: () => 100,
    });
    await first.release();
    const stale = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
      now: () => 200,
    });
    await stale.release();
    const refreshed = await acquire(profileRoot, {
      exitAddress: "8.8.8.8",
      maxPersistentProfiles: 2,
      now: () => 50,
    });
    await refreshed.release();

    const replacement = await acquire(profileRoot, {
      exitAddress: "1.1.1.1",
      maxPersistentProfiles: 2,
      now: () => 25,
    });

    expect(leaseDirectory(replacement)).toBe(leaseDirectory(stale));
    expect(leaseDirectory(replacement)).not.toBe(leaseDirectory(refreshed));
  });

  it("returns maintenance instead of deleting a physical slot when the limit is lowered", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 2 });
    await first.release();
    const second = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
    });
    await second.release();

    const maintenance = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });

    expect(maintenance.phase).toBe("maintenance");
    expect(await readdir(join(profileRoot, "profiles"))).toHaveLength(2);
    await expect(access(leaseDirectory(first))).resolves.toBeUndefined();
    await expect(access(leaseDirectory(second))).resolves.toBeUndefined();
  });

  it("reuses one physical slot across repeated rotations with a durable reset handshake", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    expect(first.requiresReset).toBe(false);
    await first.release();
    const second = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(second.requiresReset).toBe(true);
    expect(leaseDirectory(second)).toBe(leaseDirectory(first));
    await second.release();
    let registry = JSON.parse(await readFile(
      join(profileRoot, "registry.v1.json"),
      "utf8",
    )) as { profiles: Array<{ state: string }> };
    expect(registry.profiles[0]!.state).toBe("resetting");

    const afterCrash = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(afterCrash.requiresReset).toBe(true);
    if (afterCrash.phase !== "resetting") throw new Error("expected reset lease");
    await afterCrash.completeReset();
    registry = JSON.parse(await readFile(
      join(profileRoot, "registry.v1.json"),
      "utf8",
    )) as { profiles: Array<{ state: string }> };
    expect(registry.profiles[0]!.state).toBe("ready");
    await afterCrash.release();
    const reused = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(reused.requiresReset).toBe(false);
    await reused.release();

    const third = await acquire(profileRoot, {
      exitAddress: "1.1.1.1",
      maxPersistentProfiles: 1,
    });
    expect(third.requiresReset).toBe(true);
    expect(leaseDirectory(third)).toBe(leaseDirectory(first));
    await third.release();
    const oldKeyAfterReset = await acquire(profileRoot, {
      maxPersistentProfiles: 1,
    });
    expect(oldKeyAfterReset.requiresReset).toBe(true);
    expect(leaseDirectory(oldKeyAfterReset)).toBe(leaseDirectory(first));

    const profileEntries = await readdir(join(profileRoot, "profiles"));
    expect(profileEntries).toHaveLength(1);
    expect(profileEntries[0]).toMatch(/^slot-[a-f\d]{64}$/);
  });

  it("fails closed rather than deleting a running profile when every candidate is leased", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 2 });
    const second = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
    });

    await expect(acquirePersistentProfile(options(profileRoot, {
      exitAddress: "1.0.0.1",
      maxPersistentProfiles: 2,
    }))).rejects.toThrow("PERSISTENT_PROFILE_CAPACITY_LOCKED");
    await expect(mkdir(leaseDirectory(first))).rejects.toThrow();
    await expect(mkdir(leaseDirectory(second))).rejects.toThrow();
  });

  it("recovers a validated random temporary candidate when the final is absent", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    await rename(
      join(profileRoot, "registry.v1.json"),
      join(profileRoot, `registry.v1.${randomUUID()}.tmp`),
    );

    const recovered = await acquire(profileRoot);

    expect(recovered.profileId).toBe(first.profileId);
    await expect(readFile(join(profileRoot, "registry.v1.json"), "utf8"))
      .resolves.not.toContain("8.8.8.8");
  });

  it("recovers a corrupt final registry only from a validated backup", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    await copyFile(
      join(profileRoot, "registry.v1.json"),
      join(profileRoot, `registry.v1.${randomUUID()}.backup`),
    );
    await writeFile(join(profileRoot, "registry.v1.json"), "{broken", "utf8");

    const recovered = await acquire(profileRoot);

    expect(recovered.profileId).toBe(first.profileId);
    expect((await readdir(profileRoot)).filter((name) => name.endsWith(".corrupt")))
      .toHaveLength(0);
  });

  it("recovers an oversized final registry from a validated backup", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    await copyFile(
      join(profileRoot, "registry.v1.json"),
      join(profileRoot, `registry.v1.${randomUUID()}.backup`),
    );
    await writeFile(
      join(profileRoot, "registry.v1.json"),
      " ".repeat(1_048_577),
      "utf8",
    );

    const recovered = await acquire(profileRoot);

    expect(recovered.profileId).toBe(first.profileId);
  });

  it("never exposes bytes after replaying an older authenticated final registry", async () => {
    const profileRoot = await root();
    const staleRegistry = await prepareStaleARecoveryOverReadyB(profileRoot);
    await writeFile(join(profileRoot, "registry.v1.json"), staleRegistry);

    const recovered = await acquire(profileRoot, { maxPersistentProfiles: 1 });

    expect(recovered.phase).toBe("resetting");
    if (recovered.phase !== "resetting") throw new Error("expected reset lease");
    expect("userDataDir" in recovered).toBe(false);
    await expect(readFile(join(recovered.resetUserDataDir, "owner-marker"), "utf8"))
      .resolves.toBe("exit-b");
  });

  it("does not install a ready recovery candidate before orphan reconciliation succeeds", async () => {
    const profileRoot = await root();
    const staleRegistry = await prepareStaleARecoveryOverReadyB(profileRoot);
    await writeFile(
      join(profileRoot, `registry.v1.${randomUUID()}.backup`),
      staleRegistry,
    );
    await writeFile(join(profileRoot, "registry.v1.json"), "{broken", "utf8");
    const orphan = join(profileRoot, "profiles", `slot-${"e".repeat(64)}`);
    await mkdir(orphan);

    await expect(acquirePersistentProfile(options(profileRoot, {
      maxPersistentProfiles: 1,
    }))).rejects.toThrow("PERSISTENT_PROFILE_ORPHAN_SLOT");
    await rm(orphan, { recursive: true });

    const restarted = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    expect(restarted.phase).toBe("resetting");
    if (restarted.phase !== "resetting") throw new Error("expected reset lease");
    expect("userDataDir" in restarted).toBe(false);
  });

  it.each<RegistryFaultPoint>([
    "recovery-candidate-loaded",
    "recovery-witnesses-downgraded",
    "recovery-registry-committed",
  ])("keeps recovery resetting after an injected %s failure", async (point) => {
    const profileRoot = await root();
    const staleRegistry = await prepareStaleARecoveryOverReadyB(profileRoot);
    await writeFile(
      join(profileRoot, `registry.v1.${randomUUID()}.backup`),
      staleRegistry,
    );
    await writeFile(join(profileRoot, "registry.v1.json"), "{broken", "utf8");

    const outcome = await Promise.allSettled([
      acquirePersistentProfile(optionsWithInjectedFailure(profileRoot, point)),
    ]);
    if (outcome[0]?.status === "fulfilled") {
      leases.push(outcome[0].value);
      await outcome[0].value.release();
    }
    expect(outcome[0]).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: `INJECTED_${point}` }),
    });

    const restarted = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    expect(restarted.phase).toBe("resetting");
    expect("userDataDir" in restarted).toBe(false);
  });

  it("recovers the creating transition emitted before profile-directory creation", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const registryPath = join(profileRoot, "registry.v1.json");
    await writeAuthenticatedRegistryFixture(profileRoot, (registry) => {
      registry.profiles[0]!.state = "creating";
    });
    await rm(leaseDirectory(first), { recursive: true });

    const recovered = await acquire(profileRoot);

    expect(recovered.profileId).toBe(first.profileId);
    expect(recovered.phase).toBe("resetting");
    expect("userDataDir" in recovered).toBe(false);
    const persisted = JSON.parse(await readFile(registryPath, "utf8")) as {
      profiles: Array<{ state: string }>;
    };
    expect(persisted.profiles[0]!.state).toBe("resetting");
    await expect(stat(leaseDirectory(recovered))).resolves.toMatchObject({});
  });

  it("removes a directory-less creating phantom after the limit drops", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 2 });
    await first.release();
    const interrupted = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
    });
    await interrupted.release();
    await writeAuthenticatedRegistryFixture(profileRoot, (registry) => {
      registry.profiles[1]!.state = "creating";
    });
    await rm(leaseDirectory(interrupted), { recursive: true });
    await rm(join(
      profileRoot,
      "assignment-witnesses",
      `${basename(leaseDirectory(interrupted))}.json`,
    ));

    const recovered = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });

    expect(recovered.phase).toBe("resetting");
    expect(leaseDirectory(recovered)).toBe(leaseDirectory(first));
    expect(await readdir(join(profileRoot, "profiles"))).toHaveLength(1);
  });

  it("recovers a persisted resetting transition after a caller crash", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const recycling = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(recycling.requiresReset).toBe(true);
    await recycling.release();
    if (recycling.phase !== "resetting") throw new Error("expected reset lease");
    await expect(recycling.completeReset())
      .rejects.toThrow("PERSISTENT_PROFILE_LEASE_RELEASED");

    const recovered = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });

    expect(recovered.profileId).toBe(recycling.profileId);
    expect(leaseDirectory(recovered)).toBe(leaseDirectory(first));
    expect(recovered.requiresReset).toBe(true);
  });

  it("forces a registered physical slot back to resetting when its witness is missing", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const witnessRoot = join(profileRoot, "assignment-witnesses");
    const witnessFiles = await readdir(witnessRoot);
    expect(witnessFiles).toHaveLength(1);
    expect(witnessFiles[0]).toMatch(/^slot-[a-f\d]{64}\.json$/);
    await unlink(join(witnessRoot, witnessFiles[0]!));

    const reacquired = await acquire(profileRoot);

    expect(reacquired.phase).toBe("resetting");
    expect("userDataDir" in reacquired).toBe(false);
  });

  it("forces resetting when a slot witness is malformed or ambiguous", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const witnessRoot = join(profileRoot, "assignment-witnesses");
    const [witnessName] = await readdir(witnessRoot);
    await writeFile(join(witnessRoot, witnessName!), "{}", "utf8");

    const reacquired = await acquire(profileRoot);

    expect(reacquired.phase).toBe("resetting");
    expect("userDataDir" in reacquired).toBe(false);
  });

  it("forces resetting when an older valid assignment witness is replayed", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    const witnessRoot = join(profileRoot, "assignment-witnesses");
    const [witnessName] = await readdir(witnessRoot);
    const staleWitness = await readFile(join(witnessRoot, witnessName!));

    const reassigned = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    if (reassigned.phase !== "resetting") throw new Error("expected reset lease");
    const ready = await reassigned.completeReset();
    await ready.release();
    await writeFile(join(witnessRoot, witnessName!), staleWitness);

    const reopened = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(reopened.phase).toBe("resetting");
    expect("userDataDir" in reopened).toBe(false);
  });

  it("recovers as resetting when reassignment fails after its witness is durable", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    const outcome = await Promise.allSettled([
      acquirePersistentProfile({
        ...optionsWithInjectedFailure(profileRoot, "reassignment-witness-persisted"),
        exitAddress: "8.8.4.4",
      }),
    ]);
    if (outcome[0]?.status === "fulfilled") {
      leases.push(outcome[0].value);
      await outcome[0].value.release();
    }
    expect(outcome[0]).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({
        message: "INJECTED_reassignment-witness-persisted",
      }),
    });

    const restarted = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    expect(restarted.phase).toBe("resetting");
    expect("userDataDir" in restarted).toBe(false);
  });

  it("fails closed when the independent witness set contains an orphan slot", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const witnessRoot = join(profileRoot, "assignment-witnesses");
    const [witnessName] = await readdir(witnessRoot);
    await copyFile(
      join(witnessRoot, witnessName!),
      join(witnessRoot, `slot-${"e".repeat(64)}.json`),
    );

    await expect(acquirePersistentProfile(options(profileRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_ASSIGNMENT_LAYOUT_INVALID");
  });

  it("does not consume the old fixed temporary filename", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    await rename(
      join(profileRoot, "registry.v1.json"),
      join(profileRoot, "registry.v1.json.tmp"),
    );

    await expect(acquirePersistentProfile(options(profileRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_REGISTRY_INVALID");
  });

  it("rejects linked deletion targets and never escapes the profile root", async () => {
    const profileRoot = await root();
    const outside = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    await writeFile(join(outside, "sentinel"), "keep", "utf8");
    await rm(leaseDirectory(first), { recursive: true });
    await symlink(outside, leaseDirectory(first), process.platform === "win32" ? "junction" : "dir");

    await expect(acquirePersistentProfile(options(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    }))).rejects.toThrow("UNSAFE_PROFILE_PATH");
    await expect(readFile(join(outside, "sentinel"), "utf8")).resolves.toBe("keep");
  });

  it("rejects roots under a synchronized OneDrive path before creating the store", async () => {
    const parent = await root();
    const synchronizedRoot = join(parent, "OneDrive", "profiles");

    await expect(acquirePersistentProfile(options(synchronizedRoot)))
      .rejects.toThrow("UNSAFE_PROFILE_ROOT");
    await expect(access(synchronizedRoot)).rejects.toThrow();
  });

  it.each(["registry.v1.json", "installation.secret"])(
    "rejects a reparse-point %s instead of following it",
    async (filename) => {
      const profileRoot = await root();
      const outside = await root();
      const first = await acquire(profileRoot);
      await first.release();
      await rm(join(profileRoot, filename));
      await symlink(
        outside,
        join(profileRoot, filename),
        process.platform === "win32" ? "junction" : "dir",
      );

      await expect(acquirePersistentProfile(options(profileRoot)))
        .rejects.toThrow(filename === "installation.secret"
          ? "PERSISTENT_PROFILE_INSTALLATION_SECRET_INVALID"
          : "PERSISTENT_PROFILE_REGISTRY_INVALID");
    },
  );

  it("reassigns a slot without following a linked descendant", async () => {
    const profileRoot = await root();
    const outside = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    await writeFile(join(outside, "sentinel"), "keep", "utf8");
    await symlink(
      outside,
      join(leaseDirectory(first), "linked-child"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const replacement = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });

    expect(replacement.profileId).not.toBe(first.profileId);
    expect(leaseDirectory(replacement)).toBe(leaseDirectory(first));
    expect(replacement.requiresReset).toBe(true);
    await expect(readFile(join(outside, "sentinel"), "utf8")).resolves.toBe("keep");
    await expect(access(leaseDirectory(first))).resolves.toBeUndefined();
  });

  it("rejects a dangling linked deletion target instead of treating it as absent", async () => {
    const profileRoot = await root();
    const outside = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    await rm(leaseDirectory(first), { recursive: true });
    await symlink(outside, leaseDirectory(first), process.platform === "win32" ? "junction" : "dir");
    await rm(outside, { recursive: true });

    await expect(acquirePersistentProfile(options(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    }))).rejects.toThrow("UNSAFE_PROFILE_PATH");
  });

  it("releases a profile lease idempotently", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);

    await expect(Promise.all([first.release(), first.release(), first.release()]))
      .resolves.toEqual([undefined, undefined, undefined]);
    await first.release();
    const reopened = await acquire(profileRoot);

    expect(reopened.profileId).toBe(first.profileId);
  });

  it("rejects a non-public exit address before creating a profile", async () => {
    const profileRoot = await root();

    await expect(acquirePersistentProfile(options(profileRoot, {
      exitAddress: "127.0.0.1",
    }))).rejects.toThrow("EXIT_IP_NOT_PUBLIC");
  });

  it("uses an installation secret to derive non-enumerable registry identities", async () => {
    const firstRoot = await root();
    const secondRoot = await root();
    const first = await acquire(firstRoot);
    await first.release();
    const second = await acquire(secondRoot);
    await second.release();
    const registry = await readFile(join(firstRoot, "registry.v1.json"), "utf8");
    const plainExitHash = `sha256:${createHash("sha256")
      .update("8.8.8.8")
      .digest("hex")}`;

    expect(first.profileId).not.toBe(second.profileId);
    expect(registry).not.toContain("8.8.8.8");
    expect(registry).not.toContain(plainExitHash);
    expect(await readFile(join(firstRoot, "installation.secret"))).toHaveLength(32);
    if (process.platform !== "win32") {
      expect((await stat(join(firstRoot, "installation.secret"))).mode & 0o077).toBe(0);
    }
  });

  it("atomically bootstraps one installation secret under concurrent acquisition", async () => {
    const profileRoot = await root();
    const outcomes = await Promise.allSettled([
      acquirePersistentProfile(options(profileRoot)),
      acquirePersistentProfile(options(profileRoot)),
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (fulfilled[0]?.status === "fulfilled") leases.push(fulfilled[0].value);
    expect(await readFile(join(profileRoot, "installation.secret"))).toHaveLength(32);
    expect((await readdir(profileRoot)).filter((name) =>
      name.startsWith("installation.secret."))).toHaveLength(0);
  });

  it("rejects registry root and record fields outside the strict schema", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const registryPath = join(profileRoot, "registry.v1.json");
    const registry = JSON.parse(await readFile(registryPath, "utf8")) as {
      profiles: Array<Record<string, unknown>>;
      unexpected?: string;
    };
    registry.unexpected = "must-not-survive";
    registry.profiles[0]!.unexpected = "must-not-survive";
    await writeFile(registryPath, JSON.stringify(registry), "utf8");

    await expect(acquirePersistentProfile(options(profileRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_REGISTRY_INVALID");
  });

  it("rejects an in-schema registry field change without a valid installation HMAC", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const registryPath = join(profileRoot, "registry.v1.json");
    const registry = JSON.parse(await readFile(registryPath, "utf8")) as {
      profiles: Array<{ lastUsedAt: number }>;
    };
    registry.profiles[0]!.lastUsedAt += 1;
    await writeFile(registryPath, JSON.stringify(registry), "utf8");

    await expect(acquirePersistentProfile(options(profileRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_REGISTRY_INVALID");
  });

  it("rejects duplicate profile IDs in the registry", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const registryPath = join(profileRoot, "registry.v1.json");
    const registry = JSON.parse(await readFile(registryPath, "utf8")) as {
      profiles: Array<Record<string, unknown>>;
    };
    registry.profiles.push({ ...registry.profiles[0]! });
    await writeFile(registryPath, JSON.stringify(registry), "utf8");

    await expect(acquirePersistentProfile(options(profileRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_REGISTRY_INVALID");
  });

  it("rejects registries over the byte and record budgets", async () => {
    const oversizedRoot = await root();
    const initialized = await acquire(oversizedRoot);
    await initialized.release();
    await writeFile(
      join(oversizedRoot, "registry.v1.json"),
      " ".repeat(1_048_577),
      "utf8",
    );
    await expect(acquirePersistentProfile(options(oversizedRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_REGISTRY_TOO_LARGE");

    const crowdedRoot = await root();
    const first = await acquire(crowdedRoot);
    await first.release();
    const registryPath = join(crowdedRoot, "registry.v1.json");
    const registry = JSON.parse(await readFile(registryPath, "utf8")) as {
      profiles: Array<Record<string, unknown>>;
    };
    registry.profiles = Array.from({ length: 1_001 }, (_value, index) => ({
      ...registry.profiles[0]!,
      profileId: `profile-${index.toString(16).padStart(64, "0")}`,
    }));
    await writeFile(registryPath, JSON.stringify(registry), "utf8");

    await expect(acquirePersistentProfile(options(crowdedRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_REGISTRY_INVALID");
  });

  it("fails closed when recovery candidate scanning exceeds its directory budget", async () => {
    const profileRoot = await root();
    const initialized = await acquire(profileRoot);
    await initialized.release();
    await rm(join(profileRoot, "registry.v1.json"));
    for (let index = 0; index < 129; index += 1) {
      await writeFile(
        join(profileRoot, `registry.v1.${randomUUID()}.tmp`),
        "{}",
        "utf8",
      );
    }

    await expect(acquirePersistentProfile(options(profileRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_RECOVERY_BUDGET_EXCEEDED");
  });

  it("counts unrelated root entries against the recovery scan budget", async () => {
    const profileRoot = await root();
    const initialized = await acquire(profileRoot);
    await initialized.release();
    await rm(join(profileRoot, "registry.v1.json"));
    for (let index = 0; index < 129; index += 1) {
      await writeFile(join(profileRoot, `noise-${randomUUID()}`), "x", "utf8");
    }

    await expect(acquirePersistentProfile(options(profileRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_RECOVERY_BUDGET_EXCEEDED");
  });

  it("downgrades a stale authenticated backup instead of restoring reassigned bytes as ready", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    await writeFile(join(leaseDirectory(first), "owner-marker"), "applicant-a", "utf8");
    const staleRegistry = await readFile(join(profileRoot, "registry.v1.json"));

    const reassigned = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(reassigned.phase).toBe("resetting");
    if (reassigned.phase !== "resetting") throw new Error("expected reset lease");
    await rm(join(reassigned.resetUserDataDir, "owner-marker"));
    const readyForB = await reassigned.completeReset();
    await writeFile(join(readyForB.userDataDir, "owner-marker"), "applicant-b", "utf8");
    await readyForB.release();
    await writeFile(
      join(profileRoot, `registry.v1.${randomUUID()}.backup`),
      staleRegistry,
    );
    await writeFile(join(profileRoot, "registry.v1.json"), "{broken", "utf8");

    const recovered = await acquire(profileRoot, { maxPersistentProfiles: 1 });

    expect(recovered.phase).toBe("resetting");
    if (recovered.phase !== "resetting") throw new Error("expected reset lease");
    expect("userDataDir" in recovered).toBe(false);
    await expect(readFile(join(recovered.resetUserDataDir, "owner-marker"), "utf8"))
      .resolves.toBe("applicant-b");
  });

  it("fails closed when strict physical slot directories do not match the registry", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 2 });
    await first.release();
    const second = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
    });
    await second.release();
    await mkdir(join(profileRoot, "profiles", `slot-${"e".repeat(64)}`));

    await expect(acquirePersistentProfile(options(profileRoot, {
      maxPersistentProfiles: 2,
    }))).rejects.toThrow("PERSISTENT_PROFILE_ORPHAN_SLOT");
    expect(await readdir(join(profileRoot, "profiles"))).toHaveLength(3);
  });

  it("uses phase-specific leases so reset directories cannot be navigated", async () => {
    const profileRoot = await root();
    const initial = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    expect(initial.phase).toBe("ready");
    if (initial.phase !== "ready") throw new Error("expected ready lease");
    expect("resetUserDataDir" in initial).toBe(false);
    expect("completeReset" in initial).toBe(false);
    await initial.release();

    const resetting = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(resetting.phase).toBe("resetting");
    if (resetting.phase !== "resetting") throw new Error("expected reset lease");
    expect("userDataDir" in resetting).toBe(false);
    expectTypeOf(resetting).toEqualTypeOf<ResettingPersistentProfileLease>();
    expectTypeOf(resetting.completeReset)
      .returns.toEqualTypeOf<Promise<ReadyPersistentProfileLease>>();

    const ready = await resetting.completeReset();

    expect(ready.phase).toBe("ready");
    expect(ready.userDataDir).toBe(resetting.resetUserDataDir);
    expect("completeReset" in ready).toBe(false);
  });

  it("shrinks the usable limit through an explicit reset-then-retire maintenance lease", async () => {
    const profileRoot = await root();
    let instant = 1_000;
    const first = await acquire(profileRoot, {
      maxPersistentProfiles: 3,
      now: () => instant++,
    });
    await first.release();
    const second = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 3,
      now: () => instant++,
    });
    await second.release();
    const third = await acquire(profileRoot, {
      exitAddress: "1.1.1.1",
      maxPersistentProfiles: 3,
      now: () => instant++,
    });
    await third.release();
    await writeFile(join(leaseDirectory(second), "sensitive-marker"), "must-reset", "utf8");

    const maintenance = await acquire(profileRoot, {
      maxPersistentProfiles: 2,
      now: () => instant++,
    });

    expect(maintenance.phase).toBe("maintenance");
    if (maintenance.phase !== "maintenance") throw new Error("expected maintenance lease");
    expectTypeOf(maintenance).toEqualTypeOf<CapacityReductionMaintenanceLease>();
    expect(maintenance.reason).toBe("capacity-reduction");
    expect("userDataDir" in maintenance).toBe(false);
    expect(maintenance.resetUserDataDir).toBe(leaseDirectory(second));
    await rm(join(maintenance.resetUserDataDir, "sensitive-marker"));
    await maintenance.completeRetirement();
    await maintenance.release();

    const reopened = await acquire(profileRoot, { maxPersistentProfiles: 2 });
    expect(reopened.phase).toBe("ready");
    if (reopened.phase !== "ready") throw new Error("expected ready lease");
    expect(reopened.userDataDir).toBe(leaseDirectory(first));
    const registry = JSON.parse(await readFile(
      join(profileRoot, "registry.v1.json"),
      "utf8",
    )) as { profiles: Array<{ state: string }> };
    expect(registry.profiles.filter((record) => record.state === "retired"))
      .toHaveLength(1);
    expect(await readdir(join(profileRoot, "profiles"))).toHaveLength(3);
  });

  it("finishes a pending retirement even when the configured limit is raised again", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 2 });
    await first.release();
    const second = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
    });
    await second.release();
    const started = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    expect(started.phase).toBe("maintenance");
    if (started.phase !== "maintenance") throw new Error("expected maintenance lease");
    const retirementDirectory = started.resetUserDataDir;
    await started.release();

    const resumed = await acquire(profileRoot, { maxPersistentProfiles: 2 });

    expect(resumed.phase).toBe("maintenance");
    if (resumed.phase !== "maintenance") throw new Error("expected maintenance lease");
    expect(resumed.resetUserDataDir).toBe(retirementDirectory);
    await resumed.completeRetirement();
    await resumed.release();
    const reopened = await acquire(profileRoot, { maxPersistentProfiles: 2 });
    expect(reopened.phase).toBe("ready");
  });

  it("stores retired capacity as a non-profile tombstone and can reuse the old key", async () => {
    const profileRoot = await root();
    let instant = 1_000;
    const first = await acquire(profileRoot, {
      maxPersistentProfiles: 2,
      now: () => instant++,
    });
    await first.release();
    const second = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 2,
      now: () => instant++,
    });
    await second.release();

    const maintenance = await acquire(profileRoot, {
      maxPersistentProfiles: 1,
      now: () => instant++,
    });
    if (maintenance.phase !== "maintenance") throw new Error("expected maintenance lease");
    await maintenance.completeRetirement();
    await maintenance.release();
    let registry = JSON.parse(await readFile(
      join(profileRoot, "registry.v1.json"),
      "utf8",
    )) as { profiles: Array<Record<string, unknown> & { state: string }> };
    const tombstone = registry.profiles.find((record) => record.state === "retired");
    expect(tombstone).toBeDefined();
    expect(tombstone).not.toHaveProperty("profileId");
    expect(tombstone).not.toHaveProperty("applicantIdentityHash");
    expect(tombstone).not.toHaveProperty("routeFingerprint");
    expect(tombstone).not.toHaveProperty("exitIpHash");

    const oldKey = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
      now: () => instant++,
    });
    expect(oldKey.phase).toBe("resetting");
    await oldKey.release();

    const nextLoad = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
      now: () => instant++,
    });
    expect(nextLoad.profileId).toBe(second.profileId);
    expect(nextLoad.phase).toBe("resetting");
    registry = JSON.parse(await readFile(
      join(profileRoot, "registry.v1.json"),
      "utf8",
    )) as { profiles: Array<Record<string, unknown> & { state: string }> };
    expect(registry.profiles.filter((record) => record.state !== "retired"))
      .toHaveLength(1);
    expect(await readdir(join(profileRoot, "profiles"))).toHaveLength(2);
    expect(await readdir(join(profileRoot, "assignment-witnesses"))).toHaveLength(2);
  });

  it("applies duplicate invariants when creating a signed registry", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const registry = JSON.parse(await readFile(
      join(profileRoot, "registry.v1.json"),
      "utf8",
    )) as { generation: number; profiles: RegistryRecord[] };
    const secret = await readFile(join(profileRoot, "installation.secret"));
    const duplicate = { ...registry.profiles[0]! } as RegistryRecord;

    expect(() => createSignedRegistry(
      registry.generation + 1,
      `tx-${"e".repeat(64)}`,
      [registry.profiles[0]!, duplicate],
      secret,
    )).toThrow("PERSISTENT_PROFILE_REGISTRY_INVALID");
  });

  it("allows reset completion to transfer ownership before a later release", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    const resetting = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    if (resetting.phase !== "resetting") throw new Error("expected reset lease");

    const ready = await resetting.completeReset();

    await expect(acquirePersistentProfile(options(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    }))).rejects.toThrow("PERSISTENT_PROFILE_IN_USE");
    await ready.release();

    const reopened = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(reopened.phase).toBe("ready");
  });

  it("rejects reset completion after release ownership was requested first", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    const resetting = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    if (resetting.phase !== "resetting") throw new Error("expected reset lease");

    const release = resetting.release();
    await expect(resetting.completeReset())
      .rejects.toThrow("PERSISTENT_PROFILE_LEASE_RELEASED");
    await expect(release).resolves.toBeUndefined();

    const reopened = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(reopened.phase).toBe("resetting");
  });

  it("never returns a ready lease when reset completion and release start simultaneously", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    const resetting = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    if (resetting.phase !== "resetting") throw new Error("expected reset lease");

    const completion = resetting.completeReset();
    const release = resetting.release();
    const completionOutcome = await Promise.allSettled([completion]);

    expect(completionOutcome[0]).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: "PERSISTENT_PROFILE_LEASE_RELEASED" }),
    });
    await expect(release).resolves.toBeUndefined();

    const reopened = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(["ready", "resetting"]).toContain(reopened.phase);
  });

  it("recovers as resetting when reset completion fails after the ready witness", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot, { maxPersistentProfiles: 1 });
    await first.release();
    const resetting = await acquirePersistentProfile({
      ...optionsWithInjectedFailure(profileRoot, "reset-witness-ready"),
      exitAddress: "8.8.4.4",
    });
    leases.push(resetting);
    if (resetting.phase !== "resetting") throw new Error("expected reset lease");

    await expect(resetting.completeReset())
      .rejects.toThrow("INJECTED_reset-witness-ready");
    await Promise.allSettled([resetting.release()]);

    const restarted = await acquire(profileRoot, {
      exitAddress: "8.8.4.4",
      maxPersistentProfiles: 1,
    });
    expect(restarted.phase).toBe("resetting");
    expect("userDataDir" in restarted).toBe(false);
  });

  it("removes superseded authenticated registry metadata after a successful commit", async () => {
    const profileRoot = await root();
    const first = await acquire(profileRoot);
    await first.release();
    const oldCandidate = join(
      profileRoot,
      `registry.v1.${randomUUID()}.backup`,
    );
    await copyFile(join(profileRoot, "registry.v1.json"), oldCandidate);

    const reopened = await acquire(profileRoot);
    await reopened.release();

    await expect(access(oldCandidate)).rejects.toThrow();
  });
});

describe("OS-owned IPC leases", () => {
  it("shares one cached release result across concurrent and later calls", async () => {
    const profileRoot = await root();
    const target = join(profileRoot, "concurrent-release-target");
    const lease = await acquireFileLease(target, {
      busyError: "BUSY",
      endpointSecret: IPC_SECRET,
    });

    await expect(Promise.all([lease.release(), lease.release(), lease.release()]))
      .resolves.toEqual([undefined, undefined, undefined]);
    await expect(lease.release()).resolves.toBeUndefined();
    const reopened = await acquireFileLease(target, {
      busyError: "BUSY",
      endpointSecret: IPC_SECRET,
    });
    await reopened.release();
  });

  it("HMAC-isolates endpoints by installation secret without exposing root or secret", async () => {
    const profileRoot = await root();
    const target = join(profileRoot, "opaque-endpoint-target");
    const otherSecret = Buffer.alloc(32, 0xa5);
    const firstEndpoint = deriveIpcLeaseEndpoint(target, IPC_SECRET);
    const secondEndpoint = deriveIpcLeaseEndpoint(target, otherSecret);

    expect(firstEndpoint).not.toBe(secondEndpoint);
    expect(firstEndpoint.toLowerCase()).not.toContain(profileRoot.toLowerCase());
    expect(firstEndpoint).not.toContain(IPC_SECRET.toString("hex"));
    expect(firstEndpoint).not.toContain(IPC_SECRET.toString("base64"));

    const first = await acquireFileLease(target, {
      busyError: "BUSY",
      endpointSecret: IPC_SECRET,
    });
    const isolated = await acquireFileLease(target, {
      busyError: "BUSY",
      endpointSecret: otherSecret,
    });
    await expect(acquireFileLease(target, {
      busyError: "BUSY",
      endpointSecret: IPC_SECRET,
    })).rejects.toThrow("BUSY");
    await Promise.all([first.release(), isolated.release()]);
  });
});

describe("cross-process persistent profile leases", () => {
  it("allows only one process to hold the same profile lease", async () => {
    const profileRoot = await root();
    const childOptions = Buffer.from(JSON.stringify(options(profileRoot))).toString("base64");
    const child = spawnModule(`
      const { acquirePersistentProfile } = await import(${JSON.stringify(persistenceModuleUrl)});
      const options = JSON.parse(Buffer.from(process.env.CHILD_OPTIONS, "base64").toString("utf8"));
      const lease = await acquirePersistentProfile(options);
      process.stdout.write("LOCKED\\n");
      process.stdin.resume();
      await new Promise((resolve) => process.stdin.once("data", resolve));
      await lease.release();
    `, { CHILD_OPTIONS: childOptions });
    await expect(nextLine(child)).resolves.toBe("LOCKED");

    await expect(acquirePersistentProfile(options(profileRoot)))
      .rejects.toThrow("PERSISTENT_PROFILE_IN_USE");

    child.stdin?.end("release\n");
    await expect(waitForExit(child)).resolves.toBe(0);
    const reopened = await acquire(profileRoot);
    if (reopened.phase !== "ready") throw new Error("expected ready lease");
    expect(reopened.userDataDir).toMatch(/[\\/]slot-[a-f\d]{64}$/);
  }, 15_000);

  it("recovers exactly one winner immediately after a lock-holding process crashes", async () => {
    const profileRoot = await root();
    const target = join(profileRoot, "crash-lock-target");
    const child = spawnModule(`
      const { acquireFileLease } = await import(${JSON.stringify(persistenceModuleUrl)});
      await acquireFileLease(process.env.LOCK_TARGET, {
        busyError: "BUSY",
        endpointSecret: Buffer.from(process.env.LOCK_SECRET, "base64"),
      });
      process.stdout.write("LOCKED\\n");
      process.stdin.resume();
      await new Promise((resolve) => process.stdin.once("data", resolve));
    `, { LOCK_TARGET: target, LOCK_SECRET: IPC_SECRET_BASE64 });
    await expect(nextLine(child)).resolves.toBe("LOCKED");
    child.kill("SIGKILL");
    await waitForExit(child);

    const contenderScript = `
      const { acquireFileLease } = await import(${JSON.stringify(persistenceModuleUrl)});
      try {
        const lease = await acquireFileLease(process.env.LOCK_TARGET, {
          busyError: "BUSY",
          endpointSecret: Buffer.from(process.env.LOCK_SECRET, "base64"),
        });
        process.stdout.write("ACQUIRED\\n");
        process.stdin.resume();
        await new Promise((resolve) => process.stdin.once("data", resolve));
        await lease.release();
      } catch (error) {
        process.stdout.write(error instanceof Error && error.message === "BUSY" ? "BUSY\\n" : "ERROR\\n");
      }
    `;
    const contenders = [
      spawnModule(contenderScript, { LOCK_TARGET: target, LOCK_SECRET: IPC_SECRET_BASE64 }),
      spawnModule(contenderScript, { LOCK_TARGET: target, LOCK_SECRET: IPC_SECRET_BASE64 }),
    ];
    const outcomes = await Promise.all(contenders.map(nextLine));

    expect([...outcomes].sort()).toEqual(["ACQUIRED", "BUSY"]);
    const winner = contenders[outcomes.indexOf("ACQUIRED")]!;
    winner.stdin?.end("release\n");
    await expect(waitForExit(winner)).resolves.toBe(0);
  }, 15_000);

  it("does not let A's late release remove B's live lease from contender C", async () => {
    const profileRoot = await root();
    const target = join(profileRoot, "three-process-lock-target");
    const holderScript = `
      import { createInterface } from "node:readline";
      const { acquireFileLease } = await import(${JSON.stringify(persistenceModuleUrl)});
      const lease = await acquireFileLease(process.env.LOCK_TARGET, {
        busyError: "BUSY",
        endpointSecret: Buffer.from(process.env.LOCK_SECRET, "base64"),
      });
      process.stdout.write("ACQUIRED\\n");
      const lines = createInterface({ input: process.stdin });
      for await (const line of lines) {
        if (line === "RELEASE" || line === "RELEASE_AGAIN") {
          await lease.release();
          process.stdout.write(line === "RELEASE" ? "RELEASED\\n" : "RELEASED_AGAIN\\n");
        } else if (line === "EXIT") {
          break;
        }
      }
    `;
    const contenderScript = `
      import { createInterface } from "node:readline";
      const { acquireFileLease } = await import(${JSON.stringify(persistenceModuleUrl)});
      const lines = createInterface({ input: process.stdin });
      process.stdout.write("READY\\n");
      for await (const line of lines) {
        if (line === "TRY") {
          try {
            const lease = await acquireFileLease(process.env.LOCK_TARGET, {
              busyError: "BUSY",
              endpointSecret: Buffer.from(process.env.LOCK_SECRET, "base64"),
            });
            await lease.release();
            process.stdout.write("ACQUIRED\\n");
          } catch (error) {
            process.stdout.write(error instanceof Error && error.message === "BUSY" ? "BUSY\\n" : "ERROR\\n");
          }
        } else if (line === "EXIT") {
          break;
        }
      }
    `;

    const processA = spawnModule(holderScript, {
      LOCK_TARGET: target,
      LOCK_SECRET: IPC_SECRET_BASE64,
    });
    await expect(nextLine(processA)).resolves.toBe("ACQUIRED");
    const released = nextLine(processA);
    processA.stdin?.write("RELEASE\n");
    await expect(released).resolves.toBe("RELEASED");

    const processB = spawnModule(holderScript, {
      LOCK_TARGET: target,
      LOCK_SECRET: IPC_SECRET_BASE64,
    });
    await expect(nextLine(processB)).resolves.toBe("ACQUIRED");
    const processC = spawnModule(contenderScript, {
      LOCK_TARGET: target,
      LOCK_SECRET: IPC_SECRET_BASE64,
    });
    await expect(nextLine(processC)).resolves.toBe("READY");
    let attempt = nextLine(processC);
    processC.stdin?.write("TRY\n");
    await expect(attempt).resolves.toBe("BUSY");

    const releasedAgain = nextLine(processA);
    processA.stdin?.write("RELEASE_AGAIN\n");
    await expect(releasedAgain).resolves.toBe("RELEASED_AGAIN");
    attempt = nextLine(processC);
    processC.stdin?.write("TRY\n");
    await expect(attempt).resolves.toBe("BUSY");

    processB.stdin?.end("RELEASE\nEXIT\n");
    processA.stdin?.end("EXIT\n");
    processC.stdin?.end("EXIT\n");
    await Promise.all([processA, processB, processC].map(waitForExit));
  }, 15_000);
});
