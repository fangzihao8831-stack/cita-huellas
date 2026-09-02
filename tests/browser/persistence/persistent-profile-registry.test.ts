import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AdsPowerProfileCapacityError,
  AdsPowerProfileInUseError,
  acquirePersistentProfile,
  createPersistentProfileKey,
  type AdsPowerProfileClient,
  type PersistentProfileLease,
} from "../../../src/browser/persistence/index.js";
import type {
  AdsPowerCreatedProfile,
  AdsPowerProfile,
  AdsPowerProfileStatus,
  AdsPowerProxyInput,
  AdsPowerStartResult,
  AdsPowerStartOptions,
} from "../../../src/browser/adspower/index.js";

const SECRET = Buffer.alloc(32, 0x33);
const roots: string[] = [];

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
  readonly createCalls: Array<{ marker: string; proxy: AdsPowerProxyInput }> = [];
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

  async createProfile(input: { readonly proxy?: AdsPowerProxyInput; readonly marker?: string }): Promise<AdsPowerCreatedProfile> {
    this.calls.push("create");
    const marker = input.marker ?? "marker-missing";
    this.createCalls.push({ marker, proxy: input.proxy });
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
  lastOpenTime = 1,
): AdsPowerProfile {
  const url = typeof proxy === "string" ? new URL(proxy) : undefined;
  return {
    profileId,
    profileNo: profileId,
    name: profileId,
    remark,
    groupId: "0",
    createdTime,
    lastOpenTime,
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

  it("does not let two workers lease one remote profile", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client);

    await expect(acquire(profileRoot, client)).rejects.toBeInstanceOf(AdsPowerProfileInUseError);
    await first.release();
  });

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

  it("never evicts protected, active, leased, or unknown profiles and reports fatal capacity", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.profiles.set("k1578wth", makeProfile("k1578wth", "protected", undefined, 1, 1));
    client.profiles.set("active", makeProfile("active", "manual", undefined, 1, 2));
    client.active.add("active");
    client.profiles.set("leased", makeProfile("leased", "manual", undefined, 1, 3));
    const occupied = await acquire(profileRoot, client, {
      exitAddress: "8.8.4.4",
      maxProfiles: 4,
    });
    await expect(acquire(profileRoot, client, {
      exitAddress: "1.1.1.1",
      maxProfiles: 3,
    })).rejects.toBeInstanceOf(AdsPowerProfileCapacityError);
    await occupied.release();
  });

  it("persists an ambiguous eviction as unknown and never retries that remote ID", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    client.profiles.set("uncertain", makeProfile("uncertain", "manual", undefined, 1, 1));
    client.deleteError = new Error("ADSPOWER_API_TIMEOUT");

    await expect(acquire(profileRoot, client, { maxProfiles: 1 })).rejects.toBeInstanceOf(
      AdsPowerProfileCapacityError,
    );
    const deleteCount = client.deleteCalls.length;
    await expect(acquire(profileRoot, client, { maxProfiles: 1 })).rejects.toBeInstanceOf(
      AdsPowerProfileCapacityError,
    );
    expect(client.deleteCalls).toHaveLength(deleteCount);
  });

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

  it("updates a reused profile with the raw proxy and never writes credentials", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, {
      proxy: "socks5://user:secret@example.test:1080",
    });
    await first.release();

    const second = await acquire(profileRoot, client, {
      proxy: "socks5://user:new-secret@example.test:1081",
    });
    expect(client.updateCalls.at(-1)).toMatchObject({ id: first.adsPowerProfileId });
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
    client.startError = new Error("ADSPOWER_API_TIMEOUT");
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
        throw new Error("ADSPOWER_API_TIMEOUT");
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
    client.createError = new Error("ADSPOWER_API_TIMEOUT");

    await expect(acquire(profileRoot, client)).rejects.toThrow("ADSPOWER_API_TIMEOUT");
    await expect(acquire(profileRoot, client)).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");
    expect(client.createCalls).toHaveLength(1);
  });

  it("adopts an ambiguous update only after the catalog has the requested proxy", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, {
      proxy: "socks5://user:old@example.test:1080",
    });
    await first.release();
    client.updateProfile = async (profileId: string, proxy?: AdsPowerProxyInput) => {
      client.updateCalls.push({ id: profileId, proxy });
      const old = client.profiles.get(profileId);
      if (old) client.profiles.set(profileId, makeProfile(
        profileId,
        old.remark,
        proxy,
        old.createdTime,
        old.lastOpenTime,
      ));
      throw new Error("ADSPOWER_API_TIMEOUT");
    };
    const second = await acquire(profileRoot, client, {
      proxy: "socks5://user:new@example.test:1081",
    });
    expect(second.profileAction).toBe("REUSED");
    expect(second.adsPowerProfileId).toBe(first.adsPowerProfileId);
    await second.release();
  });

  it("retains ownership after an ambiguous update that does not match the catalog", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const first = await acquire(profileRoot, client, {
      proxy: "socks5://user:old@example.test:1080",
    });
    await first.release();
    client.updateError = new Error("ADSPOWER_API_TIMEOUT");
    await expect(acquire(profileRoot, client, {
      proxy: "socks5://user:new@example.test:1081",
    })).rejects.toThrow("ADSPOWER_API_TIMEOUT");
    await expect(acquire(profileRoot, client, {
      proxy: "socks5://user:new@example.test:1081",
    })).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");
    expect(client.createCalls).toHaveLength(1);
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
        throw new Error("ADSPOWER_API_TIMEOUT");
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
      throw new Error("ADSPOWER_API_TIMEOUT");
    };
    await expect(lease.stop()).resolves.toBeUndefined();
    await expect(lease.release()).resolves.toBeUndefined();
  });

  it("requires an inactive proof after an ambiguous stop", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    client.stopError = new Error("ADSPOWER_API_TIMEOUT");
    await expect(lease.stop()).rejects.toThrow("PERSISTENT_PROFILE");
    await expect(lease.release()).rejects.toThrow("PERSISTENT_PROFILE_RELEASE_UNPROVEN");
  });

  it("can release an unknown local state once AdsPower proves it inactive", async () => {
    const profileRoot = await root();
    const client = new FakeAdsPower();
    const lease = await acquire(profileRoot, client);
    await lease.start();
    client.stopError = new Error("ADSPOWER_API_TIMEOUT");
    await expect(lease.stop()).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");

    client.active.clear();
    await expect(lease.release()).resolves.toBeUndefined();
  });
});
