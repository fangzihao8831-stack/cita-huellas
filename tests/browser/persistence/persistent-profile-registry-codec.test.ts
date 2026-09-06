import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSignedRegistry, sanitizeRegistry } from "../../../src/browser/persistence/persistent-profile-registry-codec.js";

const secret = Buffer.alloc(32, 3);
const legacyRecord = {
  logicalProfileId: `profile-${"a".repeat(64)}`,
  exitIpHash: `sha256:${"b".repeat(64)}`,
  adsPowerProfileId: "remote-1",
  createdAt: 1,
  lastUsedAt: 2,
  accessSequence: Number.MAX_SAFE_INTEGER,
  profileAction: "REUSED" as const,
  state: "ready" as const,
};

function legacyRegistry() {
  const payload = {
    version: 2,
    generation: 1,
    transactionId: `tx-${"c".repeat(64)}`,
    profiles: [legacyRecord],
    unknownRemoteProfileIds: [],
  };
  return {
    ...payload,
    mac: `hmac-sha256:${createHmac("sha256", secret)
      .update("cita-huellas-remote-registry-v1\0", "utf8")
      .update(JSON.stringify(payload), "utf8").digest("hex")}`,
  };
}

describe("AdsPower-owned profile recency", () => {
  it("reads signed legacy mappings and drops local recency when writing", () => {
    const loaded = sanitizeRegistry(legacyRegistry(), secret);
    expect(loaded.profiles[0]?.adsPowerProfileId).toBe("remote-1");
    const saved = createSignedRegistry(2, loaded.transactionId, loaded.profiles, secret);
    expect(saved.profiles[0]).not.toHaveProperty("createdAt");
    expect(saved.profiles[0]).not.toHaveProperty("lastUsedAt");
    expect(saved.profiles[0]).not.toHaveProperty("accessSequence");
    expect(sanitizeRegistry(saved, secret)).toEqual(saved);
  });

  it("still rejects tampered legacy recency before migration", () => {
    const registry = legacyRegistry();
    registry.profiles = [{ ...legacyRecord, lastUsedAt: 99 }];
    expect(() => sanitizeRegistry(registry, secret)).toThrow("PERSISTENT_PROFILE_REGISTRY_INVALID");
  });
});
