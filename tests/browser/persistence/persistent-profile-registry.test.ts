import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  AdsPowerProfileCapacityError,
  AdsPowerProfileInUseError,
  acquireFileLease,
  acquirePersistentProfile,
  createPersistentProfileKey,
  type AdsPowerProfileClient,
  type PersistentProfileLease,
} from "../../../src/browser/persistence/index.js";
import type {
  AdsPowerCreatedProfile,
  AdsPowerCreateProfileInput,
  AdsPowerProfile,
  AdsPowerProfileStatus,
  AdsPowerProxyInput,
  AdsPowerStartResult,
  AdsPowerStartOptions,
} from "../../../src/browser/adspower/index.js";
import { AdsPowerApiError } from "../../../src/browser/adspower/index.js";
import {
  createSignedRegistry,
  sanitizeRegistry,
  type ProfileRegistryRecord,
} from "../../../src/browser/persistence/persistent-profile-registry-codec.js";

const SECRET = Buffer.alloc(32, 0x33);
const roots: string[] = [];

function retryableError(operation: "create" | "update" | "start" | "stop" | "delete"): AdsPowerApiError {
  return new AdsPowerApiError(operation, "TIMEOUT", {
    retryable: true,
    ambiguous: true,
  });
}

function definitiveError(operation: "create" | "update" | "start" | "stop" | "delete"): AdsPowerApiError {
  return new AdsPowerApiError(operation, "REMOTE_ERROR");
}

function retryableStatusError(): AdsPowerApiError {
  return new AdsPowerApiError("active", "TIMEOUT", { retryable: true });
}

afterEach(async () => {
  await Promise.allSettled(roots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
  })));
});

class FakeAdsPower implements AdsPowerProfileClient {
  readonly profiles = new Map<string, AdsPowerProfile>();
  readonly active = new Set<string>();
  readonly calls: string[] = [];
  readonly deleteCalls: string[] = [];
  readonly updateCalls: Array<{ id: string; proxy: AdsPowerProxyInput }> = [];
  readonly createCalls: Array<{
    marker: string;
    proxy: AdsPowerProxyInput;
    browserSystems?: readonly string[];
  }> = [];
  createError: unknown;
  updateError: unknown;
  startError: unknown;
  stopError: unknown;
  deleteError: unknown;
  private nextId = 1;

  async listAllProfiles(): Promise<readonly AdsPowerProfile[]> {
    this.calls.push("list");
    return [...this.profiles.values()];
  }

  async createProfile(input: AdsPowerCreateProfileInput): Promise<AdsPowerCreatedProfile> {
    this.calls.push("create");
    const marker = input.marker ?? "marker-missing";
    const browserSystems = input.browserSystems;
    this.createCalls.push({
      marker,
      proxy: input.proxy,
      ...(browserSystems === undefined ? {} : { browserSystems }),
    });
    if (this.createError !== undefined) throw this.createError;
    const profileId = `remote-${this.nextId++}`;
    this.profiles.set(profileId, makeProfile(profileId, marker, input.proxy));
    return { profileId, profileNo: String(this.nextId) };
  }

  async updateProfile(profileId: string, proxy?: AdsPowerProxyInput): Promise<void> {
    this.calls.push("update");
    this.updateCalls.push({ id: profileId, proxy });
    if (this.updateError !== undefined) throw this.updateError;
    const existing = this.profiles.get(profileId);
    if (!existing) throw new Error("missing profile");
    this.profiles.set(profileId, makeProfile(
      profileId,
      existing.remark,
      proxy,
      existing.createdTime,
      existing.lastOpenTime,
    ));
  }

  async startProfile(profileId: string, _options?: AdsPowerStartOptions): Promise<AdsPowerStartResult> {
    this.calls.push("start");
    if (this.startError !== undefined) throw this.startError;
    this.active.add(profileId);
    return { profileId, cdpUrl: `http://127.0.0.1/devtools/${profileId}` };
  }

  async getProfileStatus(profileId: string): Promise<AdsPowerProfileStatus> {
    this.calls.push("active");
    if (this.active.has(profileId)) {
      return {
        profileId,
        status: "ACTIVE",
        cdpUrl: `http://127.0.0.1/devtools/${profileId}`,
      };
    }
    return { profileId, status: "INACTIVE" };
  }

  async stopProfile(profileId: string): Promise<void> {
    this.calls.push("stop");
    if (this.stopError !== undefined) throw this.stopError;
    this.active.delete(profileId);
  }

  async deleteProfile(profileId: string): Promise<void> {
    this.calls.push("delete");
    this.deleteCalls.push(profileId);
    if (this.deleteError !== undefined) throw this.deleteError;
    this.profiles.delete(profileId);
    this.active.delete(profileId);
  }
}

function makeProfile(
  profileId: string,
  remark = "external",
  proxy: AdsPowerProxyInput = undefined,
  createdTime = 1,
  lastOpenTime: number | undefined = 1,
): AdsPowerProfile {
  const url = typeof proxy === "string" ? new URL(proxy) : undefined;
  return {
    profileId,
    profileNo: profileId,
    name: profileId,
    remark,
    groupId: "0",
    createdTime,
    ...(lastOpenTime === undefined ? {} : { lastOpenTime }),
    userProxyConfig: url === undefined
      ? { proxy_soft: "no_proxy" }
      : {
        proxy_soft: "other",
        proxy_type: url.protocol.slice(0, -1) as "http" | "https" | "socks5",
        proxy_host: url.hostname,
        proxy_port: url.port || "1080",
        proxy_user: decodeURIComponent(url.username),
        proxy_password: decodeURIComponent(url.password),
      },
  };
}

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "cita-remote-profile-test-"));
  roots.push(value);
  return value;
}

function acquire(
  profileRoot: string,
  client: FakeAdsPower,
  overrides: Partial<Parameters<typeof acquirePersistentProfile>[0]> = {},
): Promise<PersistentProfileLease> {
  return acquirePersistentProfile({
    exitAddress: "8.8.8.8",
    maxProfiles: 15,
    protectedIds: ["k1578wth"],
    client,
    testProfileRoot: profileRoot,
    ...overrides,
  });
}

async function replaceWithRecoveryCandidate(
  profileRoot: string,
  profiles: readonly ProfileRegistryRecord[],
): Promise<void> {
  const secret = await readFile(join(profileRoot, "installation.secret"));
  await unlink(join(profileRoot, "registry.v2.json"));
  const candidate = createSignedRegistry(
    99,
    `tx-${"9".repeat(64)}`,
    profiles,
    secret,
  );
  await writeFile(
    join(profileRoot, "registry.v2.00000000-0000-4000-8000-000000000001.backup"),
    `${JSON.stringify(candidate, null, 2)}\n`,
  );
}

class RecyclableAdsPower extends FakeAdsPower {
  readonly trash = new Map<string, AdsPowerProfile>();
  lookupError: unknown;
  restoreError: unknown;
  restoreAfterError = false;
  override async deleteProfile(id: string): Promise<void> {
    const profile = this.profiles.get(id);
    await super.deleteProfile(id);
    if (profile) this.trash.set(id, profile);
  }
  async findTrashedProfile(id: string): Promise<{ profileId: string; groupId: string } | null> {
    if (this.lookupError) throw this.lookupError;
    const profile = this.trash.get(id);
    return profile ? { profileId: id, groupId: profile.groupId } : null;
  }
  async restoreProfile(id: string, _groupId: string): Promise<void> {
    const profile = this.trash.get(id);
    if (!profile) throw new Error("MISSING_TRASH_PROFILE");
    if (!this.restoreError || this.restoreAfterError) {
      this.profiles.set(id, profile);
      this.trash.delete(id);
    }
    if (this.restoreError) throw this.restoreError;
  }
}

describe("recyclable proxy profiles", () => {
  it("restores a persisted proxy binding from a separate process", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const first = await acquire(dir, client);
    await first.discardForRejection!();
    const profile = client.trash.get(first.adsPowerProfileId)!;
    const module = pathToFileURL(join(process.cwd(), "src/browser/persistence/persistent-profile-registry.ts")).href;
    const script = `
      import { acquirePersistentProfile } from ${JSON.stringify(module)};
      const profile = JSON.parse(process.argv[2]);
      const normal = [];
      let restores = 0;
      const deny = async () => { throw new Error("UNEXPECTED_NEW_PROFILE_OR_MUTATION"); };
      const client = {
        listAllProfiles: async () => normal,
        findTrashedProfile: async id => id === profile.profileId ? {profileId:id,groupId:"0"} : null,
        restoreProfile: async id => { if(id !== profile.profileId) throw new Error("WRONG_ID"); normal.push(profile); restores++; },
        getProfileStatus: async id => ({profileId:id,status:"INACTIVE"}),
        createProfile: deny, updateProfile: deny, startProfile: deny, stopProfile: deny, deleteProfile: deny,
      };
      const lease = await acquirePersistentProfile({exitAddress:"1.1.1.1",client,testProfileRoot:process.argv[1]});
      try { console.log(JSON.stringify({id:lease.adsPowerProfileId,action:lease.profileAction,restores})); }
      finally { await lease.release(); }
    `;
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script,
        dir, JSON.stringify(profile)], { env: { ...process.env, NODE_ENV: "test" }, windowsHide: true });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve(stdout) : reject(new Error(`CHILD_EXIT_${code}`)));
    });
    expect(JSON.parse(output)).toEqual({ id: first.adsPowerProfileId, action: "REUSED", restores: 1 });
  }, 15_000);

  it("reports mapping capacity before evicting a profile for a new proxy", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const first = await acquire(dir, client, { proxy: "socks5://old.example:1080" });
    await first.release();
    const secret = await readFile(join(dir, "installation.secret"));
    const registry = sanitizeRegistry(JSON.parse(await readFile(join(dir, "registry.v2.json"), "utf8")), secret);
    const template = registry.profiles[0]!;
    const records = Array.from({ length: 1000 }, (_, index): ProfileRegistryRecord => ({
      ...template,
      logicalProfileId: `profile-${index.toString(16).padStart(64, "0")}`,
      adsPowerProfileId: index === 0 ? first.adsPowerProfileId : `old-${index}`,
      state: index === 0 ? "ready" : "trashed",
    }));
    await replaceWithRecoveryCandidate(dir, records);
    await expect(acquire(dir, client, {
      proxy: "socks5://new.example:1080", maxProfiles: 1,
    })).rejects.toThrow("PERSISTENT_PROFILE_MAPPING_CAPACITY_EXCEEDED");
    expect(client.profiles.has(first.adsPowerProfileId)).toBe(true);
    expect(client.createCalls).toHaveLength(1);
  });

  it("does not evict another profile when the requested trash profile is leased", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const a = await acquire(dir, client, { proxy: "socks5://a.example:1080" });
    await client.deleteProfile(a.adsPowerProfileId);
    const b = await acquire(dir, client, { proxy: "socks5://b.example:1080" });
    await b.release();
    try {
      await expect(acquire(dir, client, {
        proxy: "socks5://a.example:1080", maxProfiles: 1,
      })).rejects.toThrow("PERSISTENT_PROFILE_IN_USE");
      expect(client.profiles.has(b.adsPowerProfileId)).toBe(true);
    } finally { await a.release(); }
  });

  it("rechecks the normal catalog when a manual restore races the trash lookup", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const first = await acquire(dir, client);
    await first.discardForRejection!();
    client.findTrashedProfile = async (id) => {
      await client.restoreProfile(id, "0");
      return null;
    };
    const next = await acquire(dir, client);
    try {
      expect(next.adsPowerProfileId).toBe(first.adsPowerProfileId);
      expect(client.createCalls).toHaveLength(1);
    } finally { await next.release(); }
  });

  it("keeps an uncertain restore journal and reuses its late result", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const first = await acquire(dir, client);
    await first.discardForRejection!();
    client.restoreError = new Error("RESTORE_TIMEOUT");
    await expect(acquire(dir, client)).rejects.toThrow("RESTORE_TIMEOUT");
    await expect(acquire(dir, client)).rejects.toThrow("PERSISTENT_PROFILE");
    expect(client.createCalls).toHaveLength(1);
    client.restoreError = undefined;
    await client.restoreProfile(first.adsPowerProfileId, "0");
    const next = await acquire(dir, client);
    try {
      expect(next.adsPowerProfileId).toBe(first.adsPowerProfileId);
      expect(next.profileAction).toBe("REUSED");
    } finally { await next.release(); }
  });

  it("restores the same ID after rejection, including after exit IP rotation", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const proxy = "socks5://one.example:1080";
    const first = await acquire(dir, client, { proxy });
    await first.discardForRejection!();
    const next = await acquire(dir, client, { proxy, exitAddress: "1.1.1.1" });
    try {
      expect(next.adsPowerProfileId).toBe(first.adsPowerProfileId);
      expect(next.profileAction).toBe("REUSED");
      expect(client.createCalls).toHaveLength(1);
    } finally { await next.release(); }
  });

  it("preserves evicted mappings and swaps profiles with one normal slot", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const a = await acquire(dir, client, { proxy: "socks5://a.example:1080", maxProfiles: 1 });
    await a.release();
    const b = await acquire(dir, client, { proxy: "socks5://b.example:1080", maxProfiles: 1 });
    await b.release();
    const again = await acquire(dir, client, { proxy: "socks5://a.example:1080", maxProfiles: 1 });
    try {
      expect(again.adsPowerProfileId).toBe(a.adsPowerProfileId);
      expect(client.profiles.size).toBe(1);
      expect(client.trash.has(b.adsPowerProfileId)).toBe(true);
    } finally { await again.release(); }
  });

  it("does not create replacements when the trash query fails", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const first = await acquire(dir, client);
    await first.discardForRejection!();
    client.lookupError = new Error("TRASH_AUTH_FAILED");
    await expect(acquire(dir, client)).rejects.toThrow("TRASH_AUTH_FAILED");
    expect(client.createCalls).toHaveLength(1);
    client.lookupError = undefined;
    const next = await acquire(dir, client);
    try { expect(next.adsPowerProfileId).toBe(first.adsPowerProfileId); }
    finally { await next.release(); }
  });

  it("creates a replacement only after both catalogs prove the old ID absent", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const first = await acquire(dir, client);
    await first.discardForRejection!();
    client.trash.clear(); // Expired or permanently removed by the user.
    const next = await acquire(dir, client);
    try {
      expect(next.adsPowerProfileId).not.toBe(first.adsPowerProfileId);
      expect(client.createCalls).toHaveLength(2);
    } finally { await next.release(); }
  });

  it("adopts a restore that succeeded remotely despite a timeout", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const first = await acquire(dir, client);
    await first.discardForRejection!();
    client.restoreError = new Error("RESTORE_TIMEOUT");
    client.restoreAfterError = true;
    const next = await acquire(dir, client);
    try { expect(next.adsPowerProfileId).toBe(first.adsPowerProfileId); }
    finally { await next.release(); }
  });

  it("recovers an externally trashed profile without losing its proxy binding", async () => {
    const dir = await root();
    const client = new RecyclableAdsPower();
    const first = await acquire(dir, client);
    await first.release();
    await client.deleteProfile(first.adsPowerProfileId);
    const next = await acquire(dir, client);
    try { expect(next.adsPowerProfileId).toBe(first.adsPowerProfileId); }
    finally { await next.release(); }
  });
});

describe("remote AdsPower profile registry", () => {
  it("normalizes IPv4 and IPv6 into stable logical identities", () => {
    const v4 = createPersistentProfileKey({ exitAddress: "008.008.008.008" }, SECRET);
    const v4Canonical = createPersistentProfileKey({ exitAddress: "8.8.8.8" }, SECRET);
    const compressed = createPersistentProfileKey({ exitAddress: "2001:4860:4860::8888" }, SECRET);
    const expanded = createPersistentProfileKey({
      exitAddress: "2001:4860:4860:0:0:0:0:8888",
    }, SECRET);

    expect(v4.logicalProfileId).toBe(v4Canonical.logicalProfileId);
    expect(v4.exitIpHash).toBe(v4Canonical.exitIpHash);
    expect(compressed.logicalProfileId).toBe(expanded.logicalProfileId);
    expect(compressed.exitIpHash).toBe(expanded.exitIpHash);
  });

  it("creates once, then reuses the same remote profile for the same exit IP", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client);

    expect(first).toMatchObject({
      phase: "ready",
      profileAction: "CREATED",
      logicalProfileId: expect.stringMatching(/^profile-[a-f\d]{64}$/),
      adsPowerProfileId: "remote-1",
      exitIpHash: expect.stringMatching(/^sha256:[a-f\d]{64}$/),
    });
    await first.release();

    const second = await acquire(profileRoot, client);
    expect(second.adsPowerProfileId).toBe(first.adsPowerProfileId);
    expect(second.profileAction).toBe("REUSED");
    expect(client.createCalls).toHaveLength(1);
    await second.release();
  });

  it("reuses one profile for the same proxy even when its observed exit IP changes", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const proxy = "socks5://proxy-user:proxy-pass@proxy.example:1080";
    const first = await acquire(profileRoot, client, {
      proxy,
      exitAddress: "8.8.8.8",
    });
    await first.release();

    const second = await acquire(profileRoot, client, {
      proxy,
      exitAddress: "1.1.1.1",
    });

    expect(second.profileAction).toBe("REUSED");
    expect(second.adsPowerProfileId).toBe(first.adsPowerProfileId);
    expect(client.createCalls).toHaveLength(1);
    await second.release();
  });

  it("keeps different proxy identities on different profiles even with the same exit IP", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, {
      proxy: "socks5://proxy-a:pass-a@proxy.example:1080",
      exitAddress: "8.8.8.8",
    });
    await first.release();

    const second = await acquire(profileRoot, client, {
      proxy: "socks5://proxy-b:pass-b@proxy.example:1080",
      exitAddress: "8.8.8.8",
    });

    expect(second.profileAction).toBe("CREATED");
    expect(second.adsPowerProfileId).not.toBe(first.adsPowerProfileId);
    expect(client.createCalls).toHaveLength(2);
    await second.release();
  });

  it("keeps direct routes on one profile when their observed exit IP changes", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    await first.release();

    const second = await acquire(profileRoot, client, { exitAddress: "1.1.1.1" });

    expect(second.profileAction).toBe("REUSED");
    expect(second.adsPowerProfileId).toBe(first.adsPowerProfileId);
    expect(client.createCalls).toHaveLength(1);
    await second.release();
  });

  it("forwards selected desktop systems only when creating a new remote profile", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();

    const lease = await acquire(profileRoot, client, {
      browserSystems: ["macos", "linux"],
    });

    expect(client.createCalls).toHaveLength(1);
    expect(client.createCalls[0]?.browserSystems).toEqual(["macos", "linux"]);
    await lease.release();
  });

  it("does not change the fingerprint systems when reusing an existing profile", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();

    const first = await acquire(profileRoot, client, {
      browserSystems: ["windows"],
    });
    await first.release();

    const second = await acquire(profileRoot, client, {
      browserSystems: ["linux"],
    });

    expect(second.profileAction).toBe("REUSED");
    expect(client.createCalls).toHaveLength(1);
    expect(client.createCalls[0]?.browserSystems).toEqual(["windows"]);
    await second.release();
  });

  it("does not let two workers lease one remote profile", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client);

    await expect(acquire(profileRoot, client)).rejects.toBeInstanceOf(AdsPowerProfileInUseError);
    await first.release();
  });

  it("keeps a remote profile lease exclusive across processes", async () => {
    const profileRoot = await root();
    const resourceKey = join(profileRoot, ".ipc-profile", "remote-1");
    const first = await acquireFileLease(resourceKey, {
      busyError: "PERSISTENT_PROFILE_IN_USE",
      endpointSecret: SECRET,
      waitMilliseconds: 0,
    });
    const leaseModule = pathToFileURL(
      join(process.cwd(), "src", "browser", "persistence", "persistent-profile-lease.ts"),
    ).href;
    const script = `
      import { acquireFileLease } from ${JSON.stringify(leaseModule)};
      const resourceKey = process.argv[1];
      const secret = Buffer.from(process.argv[2], "hex");
      try {
        const lease = await acquireFileLease(resourceKey, {
          busyError: "PERSISTENT_PROFILE_IN_USE",
          endpointSecret: secret,
          waitMilliseconds: 0,
        });
        await lease.release();
        process.exit(0);
      } catch (error) {
        process.exit(error instanceof Error && error.message === "PERSISTENT_PROFILE_IN_USE" ? 42 : 1);
      }
    `;
    const status = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        script,
        resourceKey,
        SECRET.toString("hex"),
      ], { cwd: process.cwd(), stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? -1));
    });
    expect(status).toBe(42);
    await first.release();
  }, 15_000);

  it("counts externally-created profiles and evicts the deterministic inactive LRU", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.profiles.set("k1578wth", makeProfile("k1578wth", "protected", undefined, 1, 1));
    client.profiles.set("old-b", makeProfile("old-b", "manual", undefined, 1, 2));
    client.profiles.set("old-a", makeProfile("old-a", "manual", undefined, 1, 2));

    const lease = await acquire(profileRoot, client, { maxProfiles: 3 });
    expect(client.deleteCalls).toEqual(["old-a"]);
    expect(client.profiles.has("k1578wth")).toBe(true);
    expect(lease.adsPowerProfileId).toBe("remote-1");
    await lease.release();
  });

  it("sorts eviction by last-open time, then created time, then ID", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.profiles.set("missing-open", makeProfile("missing-open", "manual", undefined, 99, undefined));
    client.profiles.set("opened", makeProfile("opened", "manual", undefined, 1, 2));

    const lease = await acquire(profileRoot, client, { maxProfiles: 2 });
    expect(client.deleteCalls).toEqual(["missing-open"]);
    await lease.release();
  });

  it("never evicts protected, active, leased, or unknown profiles and reports fatal capacity", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.profiles.set("k1578wth", makeProfile("k1578wth", "protected", undefined, 1, 1));
    client.profiles.set("active", makeProfile("active", "manual", undefined, 1, 2));
    client.active.add("active");
    client.profiles.set("leased", makeProfile("leased", "manual", undefined, 1, 3));
    const occupied = await acquire(profileRoot, client, {
      proxy: "socks5://occupied:secret@occupied.example:1080",
      exitAddress: "8.8.4.4",
      maxProfiles: 4,
    });
    await expect(acquire(profileRoot, client, {
      proxy: "socks5://requested:secret@requested.example:1080",
      exitAddress: "1.1.1.1",
      maxProfiles: 3,
    })).rejects.toBeInstanceOf(AdsPowerProfileCapacityError);
    await occupied.release();
  });

  it("persists an ambiguous eviction as unknown and never retries that remote ID", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.profiles.set("uncertain", makeProfile("uncertain", "manual", undefined, 1, 1));
    client.deleteError = retryableError("delete");

    await expect(acquire(profileRoot, client, { maxProfiles: 1 })).rejects.toBeInstanceOf(
      AdsPowerProfileCapacityError,
    );
    const deleteCount = client.deleteCalls.length;
    await expect(acquire(profileRoot, client, { maxProfiles: 1 })).rejects.toBeInstanceOf(
      AdsPowerProfileCapacityError,
    );
    expect(client.deleteCalls).toHaveLength(deleteCount);
  });

  it("persists an ambiguous mapped eviction without violating registry invariants", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const old = await acquire(profileRoot, client, { maxProfiles: 1 });
    await old.release();
    client.deleteError = retryableError("delete");

    await expect(acquire(profileRoot, client, {
      proxy: "socks5://replacement:secret@replacement.example:1080",
      exitAddress: "1.1.1.1",
      maxProfiles: 1,
    })).rejects.toBeInstanceOf(AdsPowerProfileCapacityError);
    const secret = await readFile(join(profileRoot, "installation.secret"));
    const persisted = sanitizeRegistry(
      JSON.parse(await readFile(join(profileRoot, "registry.v2.json"), "utf8")) as unknown,
      secret,
    );
    const mapped = persisted.profiles.find((record) =>
      record.adsPowerProfileId === old.adsPowerProfileId);
    expect(mapped?.state).toBe("unknown");
    expect(persisted.unknownRemoteProfileIds).not.toContain(old.adsPowerProfileId);
  });

  it("rechecks a mapped unknown record on the next acquire and reuses it after inactive proof", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const originalStatus = client.getProfileStatus.bind(client);
    let failSecondStatus = false;
    let statusesAfterFailureArmed = 0;
    client.getProfileStatus = async (profileId: string) => {
      if (failSecondStatus) {
        statusesAfterFailureArmed += 1;
        if (statusesAfterFailureArmed === 2) throw retryableStatusError();
      }
      return originalStatus(profileId);
    };

    const first = await acquire(profileRoot, client);
    await first.release();
    failSecondStatus = true;
    await expect(acquire(profileRoot, client)).rejects.toThrow(
      "PERSISTENT_PROFILE_STATE_UNKNOWN",
    );
    failSecondStatus = false;

    const recovered = await acquire(profileRoot, client);
    expect(recovered.profileAction).toBe("REUSED");
    expect(recovered.adsPowerProfileId).toBe(first.adsPowerProfileId);
    await recovered.release();
  });

  it("rechecks an unknown record left by create status failure", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const originalStatus = client.getProfileStatus.bind(client);
    let failNextStatus = true;
    client.getProfileStatus = async (profileId: string) => {
      if (failNextStatus) {
        failNextStatus = false;
        throw retryableStatusError();
      }
      return originalStatus(profileId);
    };

    await expect(acquire(profileRoot, client)).rejects.toThrow(
      "PERSISTENT_PROFILE_STATE_UNKNOWN",
    );
    const recovered = await acquire(profileRoot, client);
    expect(recovered.profileAction).toBe("REUSED");
    await recovered.release();
  });

  it("rechecks a mapped unknown record left by capacity status failure", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const old = await acquire(profileRoot, client, { maxProfiles: 1 });
    await old.release();
    const originalStatus = client.getProfileStatus.bind(client);
    let failNextStatus = true;
    client.getProfileStatus = async (profileId: string) => {
      if (failNextStatus) {
        failNextStatus = false;
        throw retryableStatusError();
      }
      return originalStatus(profileId);
    };

    await expect(acquire(profileRoot, client, {
      proxy: "socks5://replacement:secret@replacement.example:1080",
      exitAddress: "1.1.1.1",
      maxProfiles: 1,
    })).rejects.toBeInstanceOf(AdsPowerProfileCapacityError);
    const replacement = await acquire(profileRoot, client, {
      proxy: "socks5://replacement:secret@replacement.example:1080",
      exitAddress: "1.1.1.1",
      maxProfiles: 1,
    });
    expect(replacement.profileAction).toBe("CREATED");
    await replacement.release();
  });

  it("rechecks an unknown record left by a release status failure", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    const originalStatus = client.getProfileStatus.bind(client);
    let failNextStatus = true;
    client.getProfileStatus = async (profileId: string) => {
      if (failNextStatus) {
        failNextStatus = false;
        throw retryableStatusError();
      }
      return originalStatus(profileId);
    };

    await expect(lease.release()).rejects.toThrow("PERSISTENT_PROFILE_RELEASE_UNPROVEN");
    await expect(acquire(profileRoot, client)).rejects.toBeInstanceOf(
      AdsPowerProfileInUseError,
    );
    client.active.clear();
    await lease.release();
  });

  it("serializes slow allocations long enough for distinct workers to succeed", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const originalCreate = client.createProfile.bind(client);
    let slow = true;
    client.createProfile = async (input: { readonly proxy?: AdsPowerProxyInput; readonly marker?: string }) => {
      if (slow) {
        slow = false;
        await new Promise((resolve) => setTimeout(resolve, 5_500));
      }
      return originalCreate(input);
    };

    const [first, second, third] = await Promise.all([
      acquire(profileRoot, client, {
        proxy: "socks5://worker-a:secret@worker-a.example:1080",
        exitAddress: "8.8.8.8",
      }),
      acquire(profileRoot, client, {
        proxy: "socks5://worker-b:secret@worker-b.example:1080",
        exitAddress: "1.1.1.1",
      }),
      acquire(profileRoot, client, {
        proxy: "socks5://worker-c:secret@worker-c.example:1080",
        exitAddress: "9.9.9.9",
      }),
    ]);
    expect(first.adsPowerProfileId).not.toBe(second.adsPowerProfileId);
    expect(first.adsPowerProfileId).not.toBe(third.adsPowerProfileId);
    expect(second.adsPowerProfileId).not.toBe(third.adsPowerProfileId);
    await Promise.all([first.release(), second.release(), third.release()]);
  }, 15_000);

  it("removes a mapping when its remote profile disappears", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client);
    const remoteId = first.adsPowerProfileId;
    await first.release();
    client.profiles.delete(remoteId);

    const second = await acquire(profileRoot, client);
    expect(second.profileAction).toBe("CREATED");
    expect(second.adsPowerProfileId).not.toBe(remoteId);
    await second.release();
  });

  it("runs every pending recovery even when a newer registry candidate is loaded", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const initial = await acquire(profileRoot, client);
    await initial.release();
    const secret = await readFile(join(profileRoot, "installation.secret"));
    const key = createPersistentProfileKey({ exitAddress: "8.8.8.8" }, secret);
    const otherKey = createPersistentProfileKey({ exitAddress: "1.1.1.1" }, secret);
    const marker = "recover-me";
    const otherMarker = "recover-too";
    const remoteId = "recovered-1";
    const otherRemoteId = "recovered-2";
    client.profiles.set(remoteId, makeProfile(remoteId, marker));
    client.profiles.set(otherRemoteId, makeProfile(otherRemoteId, otherMarker));
    await replaceWithRecoveryCandidate(profileRoot, [{
      logicalProfileId: key.logicalProfileId,
      exitIpHash: key.exitIpHash,
      adsPowerProfileId: null,
      createdAt: 1,
      lastUsedAt: 1,
      accessSequence: 1,
      profileAction: "CREATED",
      state: "creating",
      marker,
      pendingOperation: {
        kind: "create",
        startedAt: 1,
        attemptId: "attempt/recover",
        marker,
      },
    }, {
      logicalProfileId: otherKey.logicalProfileId,
      exitIpHash: otherKey.exitIpHash,
      adsPowerProfileId: null,
      createdAt: 2,
      lastUsedAt: 2,
      accessSequence: 2,
      profileAction: "CREATED",
      state: "creating",
      marker: otherMarker,
      pendingOperation: {
        kind: "create",
        startedAt: 2,
        attemptId: "attempt/recover-too",
        marker: otherMarker,
      },
    }]);

    const recovered = await acquire(profileRoot, client);
    expect(recovered.adsPowerProfileId).toBe(remoteId);
    await recovered.release();
    const persisted = sanitizeRegistry(
      JSON.parse(await readFile(join(profileRoot, "registry.v2.json"), "utf8")) as unknown,
      secret,
    );
    expect(persisted.profiles.find((record) =>
      record.logicalProfileId === otherKey.logicalProfileId)?.adsPowerProfileId).toBe(otherRemoteId);
  });

  it("enforces the remote maximum even when reusing an existing mapping", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, { maxProfiles: 2 });
    await first.release();
    client.profiles.set("external-a", makeProfile("external-a", "manual", undefined, 1, 2));
    client.profiles.set("external-b", makeProfile("external-b", "manual", undefined, 1, 3));

    const reused = await acquire(profileRoot, client, { maxProfiles: 2 });
    expect(client.profiles.size).toBeLessThanOrEqual(2);
    expect(client.deleteCalls).toEqual(["external-a"]);
    await reused.release();
  });

  it.each([30, 50])("uses the configured catalog limit instead of a fixed 15-profile ceiling (%s)", async (maxProfiles) => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    for (let index = 0; index < maxProfiles; index += 1) {
      const profileId = `external-${index}`;
      client.profiles.set(profileId, makeProfile(profileId, "manual", undefined, 1, index + 1));
    }

    const lease = await acquire(profileRoot, client, {
      proxy: "socks5://requested:secret@requested.example:1080",
      exitAddress: `1.1.1.${maxProfiles}`,
      maxProfiles,
    });

    expect(client.profiles.size).toBe(maxProfiles);
    expect(client.deleteCalls).toHaveLength(1);
    expect(client.createCalls).toHaveLength(1);
    await lease.release();
  });

  it("creates a distinct profile when proxy identity changes and never writes credentials", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, {
      proxy: "socks5://user:secret@example.test:1080",
    });
    await first.release();

    const second = await acquire(profileRoot, client, {
      proxy: "socks5://user:new-secret@example.test:1081",
    });
    expect(second.profileAction).toBe("CREATED");
    expect(second.adsPowerProfileId).not.toBe(first.adsPowerProfileId);
    expect(client.updateCalls).toHaveLength(0);
    const persisted = await readFile(join(profileRoot, "registry.v2.json"), "utf8");
    expect(persisted).not.toContain("secret");
    expect(persisted).not.toContain("new-secret");
    await second.release();
  });

  it("starts and stops through the lease and refuses release while active", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    await expect(lease.release()).rejects.toThrow("PERSISTENT_PROFILE_RELEASE_UNPROVEN");
    await lease.stop();
    await expect(lease.release()).resolves.toBeUndefined();
  });

  it("does not adopt an active start without a CDP endpoint", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    client.startError = retryableError("start");
    const originalStatus = client.getProfileStatus.bind(client);
    client.getProfileStatus = async (profileId: string) => {
      if (client.startError !== undefined) {
        client.calls.push("active");
        return { profileId, status: "ACTIVE" };
      }
      return originalStatus(profileId);
    };

    await expect(lease.start()).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");
    expect(lease.lifecycle).toBe("unknown");
    await expect(lease.release()).rejects.toThrow("PERSISTENT_PROFILE_RELEASE_UNPROVEN");
  });

  it("can start again after a successful stop instead of reusing a stale CDP result", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);

    const first = await lease.start();
    await lease.stop();
    const second = await lease.start();

    expect(second).not.toBe(first);
    expect(client.calls.filter((call) => call === "start")).toHaveLength(2);
    await lease.stop();
    await lease.release();
  });

  it("adopts a timed-out create by its unique marker and never duplicates an unknown create", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    let first = true;
    client.createProfile = async (input: { readonly proxy?: AdsPowerProxyInput; readonly marker?: string }) => {
      client.calls.push("create");
      const marker = input.marker ?? "missing";
      client.createCalls.push({ marker, proxy: input.proxy });
      if (first) {
        first = false;
        const profileId = `adopted-${marker}`;
        client.profiles.set(profileId, makeProfile(profileId, marker, input.proxy));
        throw retryableError("create");
      }
      throw new Error("unexpected duplicate create");
    };

    const adopted = await acquire(profileRoot, client);
    expect(adopted.profileAction).toBe("CREATED");
    expect(adopted.adsPowerProfileId).toMatch(/^adopted-cita-huellas\//);
    await adopted.release();
  });

  it("keeps a timed-out create unknown when no marker can be found", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.createError = retryableError("create");

    await expect(acquire(profileRoot, client)).rejects.toThrow("ADSPOWER_API_TIMEOUT");
    await expect(acquire(profileRoot, client)).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");
    expect(client.createCalls).toHaveLength(1);
  });

  it("removes a rejected create placeholder so a later acquire can create", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.createError = definitiveError("create");

    await expect(acquire(profileRoot, client)).rejects.toThrow("ADSPOWER_API_REMOTE_ERROR");
    client.createError = undefined;
    const lease = await acquire(profileRoot, client);
    expect(lease.profileAction).toBe("CREATED");
    expect(client.createCalls).toHaveLength(2);
    await lease.release();
  });

  it("requires a fresh catalog proof of the created ID and marker before ready", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.createProfile = async (input: { readonly proxy?: AdsPowerProxyInput; readonly marker?: string }) => {
      client.calls.push("create");
      const marker = input.marker ?? "missing";
      client.createCalls.push({ marker, proxy: input.proxy });
      return { profileId: "not-in-catalog", profileNo: "not-in-catalog" };
    };

    await expect(acquire(profileRoot, client)).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");
    expect(client.createCalls).toHaveLength(1);
    const persisted = await readFile(join(profileRoot, "registry.v2.json"), "utf8");
    expect(persisted).toContain("not-in-catalog");
  });

  it("restores ready state after a definitive start rejection", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    client.startError = definitiveError("start");

    await expect(lease.start()).rejects.toThrow("ADSPOWER_API_REMOTE_ERROR");
    expect(lease.lifecycle).toBe("ready");
    client.startError = undefined;
    await expect(lease.start()).resolves.toMatchObject({ profileId: lease.adsPowerProfileId });
    await lease.stop();
    await lease.release();
  });

  it.each(["stop", "discard"] as const)("finishes %s when AdsPower rejects stopping an already inactive profile", async (operation) => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    client.active.delete(lease.adsPowerProfileId);
    client.stopError = definitiveError("stop");

    if (operation === "discard") {
      await expect(lease.discardForRejection!()).resolves.toBeUndefined();
      expect(client.deleteCalls).toEqual([lease.adsPowerProfileId]);
      expect(client.profiles.has(lease.adsPowerProfileId)).toBe(false);
    } else {
      await expect(lease.stop()).resolves.toBeUndefined();
      expect(lease.lifecycle).toBe("ready");
      await lease.release();
    }
  });

  it("recovers an absent timed-out create after five minutes and reuses its replacement", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    let time = 1_000;
    const options = { now: () => time };
    client.createError = retryableError("create");
    await expect(acquire(profileRoot, client, options)).rejects.toThrow("ADSPOWER_API_TIMEOUT");
    client.createError = undefined;
    time += 299_999;
    await expect(acquire(profileRoot, client, options)).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");
    expect(client.createCalls).toHaveLength(1);
    time += 1;
    const replacement = await acquire(profileRoot, client, options);
    expect(client.createCalls).toHaveLength(2);
    expect(client.deleteCalls).toHaveLength(0);
    await replacement.release();
    const reused = await acquire(profileRoot, client, options);
    expect(reused.adsPowerProfileId).toBe(replacement.adsPowerProfileId);
    expect(client.createCalls).toHaveLength(2);
    await reused.release();
  });

  it("adopts a late successful create after five minutes instead of replacing it", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.createError = retryableError("create");
    await expect(acquire(profileRoot, client, { now: () => 1_000 })).rejects.toThrow("ADSPOWER_API_TIMEOUT");
    const marker = client.createCalls[0]!.marker;
    client.profiles.set("late-success", makeProfile("late-success", marker));
    const recovered = await acquire(profileRoot, client, { now: () => 301_000 });
    expect(recovered.adsPowerProfileId).toBe("late-success");
    expect(client.createCalls).toHaveLength(1);
    await recovered.release();
  });

  it("preserves an old ambiguous create when the catalog is unavailable or has duplicate markers", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.createError = retryableError("create");
    await expect(acquire(profileRoot, client, { now: () => 1_000 })).rejects.toThrow("ADSPOWER_API_TIMEOUT");
    const before = await readFile(join(profileRoot, "registry.v2.json"), "utf8");
    const list = client.listAllProfiles.bind(client);
    client.listAllProfiles = async () => { throw new Error("CATALOG_UNAVAILABLE"); };
    await expect(acquire(profileRoot, client, { now: () => 301_000 })).rejects.toThrow("CATALOG_UNAVAILABLE");
    expect(await readFile(join(profileRoot, "registry.v2.json"), "utf8")).toBe(before);
    client.listAllProfiles = list;
    const marker = client.createCalls[0]!.marker;
    client.profiles.set("duplicate-1", makeProfile("duplicate-1", marker));
    client.profiles.set("duplicate-2", makeProfile("duplicate-2", marker));
    await expect(acquire(profileRoot, client, { now: () => 301_000 })).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");
    expect(client.createCalls).toHaveLength(1);
    expect(client.deleteCalls).toHaveLength(0);
  });

  it("restores active state after a definitive stop rejection and allows retry", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    client.stopError = definitiveError("stop");

    await expect(lease.stop()).rejects.toThrow("ADSPOWER_API_REMOTE_ERROR");
    expect(lease.lifecycle).toBe("active");
    client.stopError = undefined;
    await lease.stop();
    await lease.release();
  });

  it.each(["ACTIVE", "UNKNOWN"] as const)("does not delete after a rejected stop with %s status", async (status) => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    client.stopError = definitiveError("stop");
    const getProfileStatus = client.getProfileStatus.bind(client);
    if (status === "UNKNOWN") {
      client.getProfileStatus = async () => { throw retryableStatusError(); };
    }

    await expect(lease.discardForRejection!()).rejects.toThrow("ADSPOWER_API_REMOTE_ERROR");
    expect(client.deleteCalls).toEqual([]);
    expect(lease.lifecycle).toBe(status === "ACTIVE" ? "active" : "unknown");

    client.getProfileStatus = getProfileStatus;
    client.stopError = undefined;
    // Prove an inactive retry can complete without abandoning the owner.
    client.active.delete(lease.adsPowerProfileId);
    await lease.discardForRejection!();
  });

  it("does not retain an unknown marker after a definitive eviction rejection", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const old = await acquire(profileRoot, client, { maxProfiles: 1 });
    await old.release();
    client.deleteError = definitiveError("delete");

    await expect(acquire(profileRoot, client, {
      proxy: "socks5://replacement:secret@replacement.example:1080",
      exitAddress: "1.1.1.1",
      maxProfiles: 1,
    })).rejects.toBeInstanceOf(AdsPowerProfileCapacityError);
    client.deleteError = undefined;
    const replacement = await acquire(profileRoot, client, {
      proxy: "socks5://replacement:secret@replacement.example:1080",
      exitAddress: "1.1.1.1",
      maxProfiles: 1,
    });
    expect(replacement.profileAction).toBe("CREATED");
    await replacement.release();
  });

  it("adopts an ambiguous start from an active CDP status and retries only after inactive", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    let first = true;
    client.startProfile = async (profileId: string) => {
      if (first) {
        first = false;
        client.active.add(profileId);
        throw retryableError("start");
      }
      return { profileId, cdpUrl: "http://127.0.0.1/devtools/retry" };
    };
    const started = await lease.start();
    expect(started.cdpUrl).toContain("devtools/");
    expect(lease.lifecycle).toBe("active");
    await lease.stop();
    await lease.release();
  });

  it("proves a timeout stop inactive before allowing release", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    client.stopProfile = async (profileId: string) => {
      client.active.delete(profileId);
      throw retryableError("stop");
    };
    await expect(lease.stop()).resolves.toBeUndefined();
    await expect(lease.release()).resolves.toBeUndefined();
  });

  it("requires an inactive proof after an ambiguous stop", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    client.stopError = retryableError("stop");
    await expect(lease.stop()).rejects.toThrow("PERSISTENT_PROFILE");
    await expect(lease.release()).rejects.toThrow("PERSISTENT_PROFILE_RELEASE_UNPROVEN");
  });

  it("can release an unknown local state once AdsPower proves it inactive", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    client.stopError = retryableError("stop");
    await expect(lease.stop()).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");

    client.active.clear();
    await expect(lease.release()).resolves.toBeUndefined();
  });

  it("fails closed when a damaged v2 recovery artifact exists on first startup", async () => {
    const profileRoot = await root();
    await writeFile(join(profileRoot, "installation.secret"), SECRET);
    await writeFile(
      join(profileRoot, "registry.v2.00000000-0000-4000-8000-000000000001.tmp"),
      "not-json",
    );
    const client = new FakeAdsPower();

    await expect(acquire(profileRoot, client)).rejects.toThrow(
      "PERSISTENT_PROFILE_REGISTRY_INVALID",
    );
    expect(client.createCalls).toHaveLength(0);
  });

  it("atomically rekeys a created active profile to the browser's verified exit", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    await first.start();
    const originalLogicalProfileId = first.logicalProfileId;

    const result = await first.rekeyToExitAddress?.("1.1.1.1");

    expect(result).toMatchObject({
      kind: "REKEYED",
      logicalProfileId: expect.stringMatching(/^profile-/),
      exitIpHash: expect.stringMatching(/^sha256:/),
    });
    expect(first.logicalProfileId).toBe(originalLogicalProfileId);
    await first.stop();
    await first.release();

    const reused = await acquire(profileRoot, client, { exitAddress: "1.1.1.1" });
    expect(reused.profileAction).toBe("REUSED");
    expect(reused.adsPowerProfileId).toBe(first.adsPowerProfileId);
    await reused.release();
  });

  it("does not create an exit-based mapping when a direct route changes exit", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    await first.release();
    const second = await acquire(profileRoot, client, { exitAddress: "1.1.1.1" });
    expect(second.profileAction).toBe("REUSED");
    expect(second.logicalProfileId).toBe(first.logicalProfileId);
    expect(second.adsPowerProfileId).toBe(first.adsPowerProfileId);
    expect(client.createCalls).toHaveLength(1);
    await second.release();
  });

  it("keeps different proxy profiles separate even when they share an exit", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, {
      proxy: "socks5://worker-a:secret@worker-a.example:1080",
      exitAddress: "8.8.8.8",
    });
    const second = await acquire(profileRoot, client, {
      proxy: "socks5://worker-b:secret@worker-b.example:1080",
      exitAddress: "8.8.8.8",
    });

    expect(second.profileAction).toBe("CREATED");
    expect(second.logicalProfileId).not.toBe(first.logicalProfileId);
    expect(second.adsPowerProfileId).not.toBe(first.adsPowerProfileId);

    const secret = await readFile(join(profileRoot, "installation.secret"));
    const registry = sanitizeRegistry(
      JSON.parse(await readFile(join(profileRoot, "registry.v2.json"), "utf8")) as unknown,
      secret,
    );
    const browserKey = createPersistentProfileKey({ exitAddress: "8.8.8.8" }, secret);
    expect(registry.profiles.filter((record) => record.exitIpHash === browserKey.exitIpHash))
      .toHaveLength(2);

    await Promise.all([
      first.release(),
      second.release(),
    ]);
  });

  it("deletes an unused created profile only through its exclusive lease", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const created = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    const remoteId = created.adsPowerProfileId;

    await created.discardIfUnused?.();

    expect(client.profiles.has(remoteId)).toBe(false);
    const replacement = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    expect(replacement.adsPowerProfileId).not.toBe(remoteId);
    await replacement.release();
  });

  it("deletes a reused route profile after a definitive proxy rejection", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const proxy = "socks5://reject-user:reject-pass@reject.example:1080";
    const first = await acquire(profileRoot, client, { proxy });
    const remoteId = first.adsPowerProfileId;
    await first.release();

    const reused = await acquire(profileRoot, client, { proxy });
    expect(reused.profileAction).toBe("REUSED");
    await reused.discardForRejection?.();

    expect(client.deleteCalls).toContain(remoteId);
    expect(client.profiles.has(remoteId)).toBe(false);
    const replacement = await acquire(profileRoot, client, { proxy });
    expect(replacement.profileAction).toBe("CREATED");
    expect(replacement.adsPowerProfileId).not.toBe(remoteId);
    await replacement.release();
  });

  it("retries a rejected-profile delete through the destructive lease path", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const proxy = "socks5://retry-user:retry-pass@retry.example:1080";
    const first = await acquire(profileRoot, client, { proxy });
    await first.release();

    const reused = await acquire(profileRoot, client, { proxy });
    const remoteId = reused.adsPowerProfileId;
    client.deleteError = retryableError("delete");
    await expect(reused.discardForRejection?.()).rejects.toThrow("ADSPOWER_API_TIMEOUT");

    client.deleteError = undefined;
    await expect(reused.discardForRejection?.()).resolves.toBeUndefined();
    expect(client.deleteCalls).toEqual([remoteId, remoteId]);
    expect(client.profiles.has(remoteId)).toBe(false);
  });

  it("retains an uncertain created deletion for reconciliation and retry", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const created = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    const remoteId = created.adsPowerProfileId;
    client.deleteError = retryableError("delete");

    await expect(created.discardIfUnused?.()).rejects.toThrow("ADSPOWER_API_TIMEOUT");
    expect(created.lifecycle).toBe("unknown");
    expect(client.profiles.has(remoteId)).toBe(true);
    expect(client.deleteCalls).toEqual([remoteId]);

    client.deleteError = undefined;
    await expect(created.discardIfUnused?.()).resolves.toBeUndefined();
    expect(client.profiles.has(remoteId)).toBe(false);
  });

  it("keeps a protected created candidate when discard is requested", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const originalCreate = client.createProfile.bind(client);
    client.createProfile = async (input) => {
      const created = await originalCreate(input);
      const generated = client.profiles.get(created.profileId)!;
      client.profiles.delete(created.profileId);
      client.profiles.set("k1578wth", {
        ...generated,
        profileId: "k1578wth",
        profileNo: "k1578wth",
      });
      return { profileId: "k1578wth", profileNo: "k1578wth" };
    };
    const created = await acquire(profileRoot, client);

    await expect(created.discardIfUnused?.()).rejects.toThrow(
      "ADSPOWER_PROFILE_DISCARD_PROTECTED",
    );
    expect(client.calls).not.toContain("stop");
    expect(client.deleteCalls).toHaveLength(0);
    expect(client.profiles.has("k1578wth")).toBe(true);

    const secret = await readFile(join(profileRoot, "installation.secret"));
    const registry = sanitizeRegistry(
      JSON.parse(await readFile(join(profileRoot, "registry.v2.json"), "utf8")) as unknown,
      secret,
    );
    expect(registry.profiles.some((record) =>
      record.adsPowerProfileId === "k1578wth")).toBe(true);
    await created.release();
  });

  it("never deletes a created candidate when stopping it remains ambiguous", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const created = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    const remoteId = created.adsPowerProfileId;
    await created.start();
    client.stopError = retryableError("stop");

    await expect(created.discardIfUnused?.()).rejects.toThrow("PERSISTENT_PROFILE");
    expect(client.profiles.has(remoteId)).toBe(true);
    expect(client.deleteCalls).toHaveLength(0);
    client.stopError = undefined;
    await created.stop();
    await created.release();
  });

  it("reconciles a stale active registry state from an inactive AdsPower profile", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const created = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    await created.release();
    const secret = await readFile(join(profileRoot, "installation.secret"));
    const current = sanitizeRegistry(
      JSON.parse(await readFile(join(profileRoot, "registry.v2.json"), "utf8")) as unknown,
      secret,
    );
    const record = current.profiles.find((item) =>
      item.adsPowerProfileId === created.adsPowerProfileId)!;
    const logicalProfileId = record.logicalProfileId;
    record.state = "active";
    await unlink(join(profileRoot, "registry.v2.json"));
    await writeFile(
      join(profileRoot, "registry.v2.json"),
      `${JSON.stringify(createSignedRegistry(
        current.generation + 1,
        `tx-${"8".repeat(64)}`,
        current.profiles,
        secret,
        current.unknownRemoteProfileIds,
      ), null, 2)}\n`,
    );

    const probe = await acquire(profileRoot, client, { exitAddress: "1.1.1.1" });
    await probe.release();
    const repaired = sanitizeRegistry(
      JSON.parse(await readFile(join(profileRoot, "registry.v2.json"), "utf8")) as unknown,
      secret,
    );
    expect(repaired.profiles.find((item) => item.logicalProfileId === logicalProfileId)?.state)
      .toBe("ready");

    const reused = await acquire(profileRoot, client, { exitAddress: "8.8.8.8" });
    expect(reused.profileAction).toBe("REUSED");
    expect(reused.adsPowerProfileId).toBe(created.adsPowerProfileId);
    await reused.release();
  });
});
