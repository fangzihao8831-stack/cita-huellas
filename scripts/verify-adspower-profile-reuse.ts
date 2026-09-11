import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdsPowerApiClient, AdsPowerApiError, toAdsPowerUserProxyConfig, type AdsPowerProxyDescriptor } from "../src/browser/adspower/adspower-api.js";
import { acquirePersistentProfile, createPersistentProfileKey, type AdsPowerProfileClient } from "../src/browser/persistence/index.js";
import { defaultPersistentProfileRoot } from "../src/browser/persistence/persistent-profile-registry.js";
import { acquireFileLease } from "../src/browser/persistence/persistent-profile-lease.js";
import { assertNoLinkedAncestors, readBoundedRegularFile } from "../src/browser/persistence/persistent-profile-filesystem.js";
import { createSignedRegistry } from "../src/browser/persistence/persistent-profile-registry-codec.js";

// Explicit opt-in diagnostic. Uses isolated metadata and cannot create,
// reconfigure, or delete any profile other than the selected project profile.
async function main(): Promise<void> {
  const [id, confirmation] = process.argv.slice(2);
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || id === "k1578wth" || confirmation !== "--recycle-and-restore") {
    throw new Error("USAGE: tsx scripts/verify-adspower-profile-reuse.ts PROFILE_ID --recycle-and-restore");
  }
  // Isolated metadata must not mean isolated ownership. Respect the same
  // remote-profile IPC lease used by real workers throughout this diagnostic.
  const productionRoot = defaultPersistentProfileRoot();
  await assertNoLinkedAncestors(productionRoot);
  const { bytes: productionSecret } = await readBoundedRegularFile(join(productionRoot, "installation.secret"), 32);
  if (productionSecret.byteLength !== 32) throw new Error("VERIFICATION_PRODUCTION_SECRET_INVALID");
  const productionLease = await acquireFileLease(join(productionRoot, ".ipc-profile", id), {
    busyError: "PERSISTENT_PROFILE_IN_USE", endpointSecret: productionSecret,
  });
  try { await verify(id); }
  finally { await productionLease.release(); }
}

async function verify(id: string): Promise<void> {
  // Enable only this process's isolated metadata override; API calls remain real.
  process.env.NODE_ENV = "test";
  const api = new AdsPowerApiClient();
  const profiles = await api.listAllProfiles();
  const profile = profiles.find((item) => item.profileId === id);
  if (!profile?.remark.startsWith("cita-huellas/") || profiles.length > 15 ||
    (await api.getProfileStatus(id)).status !== "INACTIVE") {
    throw new Error("VERIFICATION_TARGET_UNSAFE");
  }
  const config = profile.userProxyConfig;
  if (!("proxy_type" in config)) throw new Error("VERIFICATION_PROXY_UNSUPPORTED");
  const proxy: AdsPowerProxyDescriptor = {
    protocol: config.proxy_type, host: config.proxy_host, port: Number(config.proxy_port),
    username: config.proxy_user, password: config.proxy_password,
  };
  if (JSON.stringify(toAdsPowerUserProxyConfig(proxy)) !== JSON.stringify(config)) {
    throw new Error("VERIFICATION_PROXY_MISMATCH");
  }
  const root = await mkdtemp(join(tmpdir(), "cita-adspower-reuse-verification-"));
  const secret = randomBytes(32);
  const fingerprint = `sha256:${createHmac("sha256", secret)
    .update("cita-huellas-proxy-fingerprint\0").update(JSON.stringify(config)).digest("hex")}`;
  // Synthetic exit metadata only; no target-site or IP-probe request is made.
  const key = createPersistentProfileKey({ exitAddress: "8.8.8.8", identityKey: fingerprint }, secret);
  const registry = createSignedRegistry(1, `tx-${randomBytes(32).toString("hex")}`, [{
    logicalProfileId: key.logicalProfileId, exitIpHash: key.exitIpHash,
    adsPowerProfileId: id, profileAction: "REUSED", state: "ready", proxyFingerprint: fingerprint,
  }], secret);
  await writeFile(join(root, "installation.secret"), secret, { mode: 0o600, flag: "wx" });
  await writeFile(join(root, "registry.v2.json"), JSON.stringify(registry), { mode: 0o600, flag: "wx" });
  const deny = async (): Promise<never> => { throw new Error("VERIFICATION_UNEXPECTED_MUTATION"); };
  const client: AdsPowerProfileClient = {
    listAllProfiles: () => api.listAllProfiles(),
    getProfileStatus: (target) => api.getProfileStatus(target),
    createProfile: deny, updateProfile: deny,
    startProfile: (target, options) => target === id ? api.startProfile(target, options) : deny(),
    stopProfile: (target) => target === id ? api.stopProfile(target) : deny(),
    deleteProfile: (target) => target === id ? api.deleteProfile(target) : deny(),
    findTrashedProfile: (target) => api.findTrashedProfile(target),
    restoreProfile: (target, group) => target === id ? api.restoreProfile(target, group) : deny(),
  };
  const options = {
    client, proxy, exitAddress: "8.8.8.8", testProfileRoot: root, maxProfiles: 15,
    protectedIds: [...new Set(["k1578wth", ...profiles.filter((item) => item.profileId !== id).map((item) => item.profileId)])],
  };
  const first = await acquirePersistentProfile(options);
  await first.discardForRejection!();
  console.log(JSON.stringify({ profileId: id, stage: "trashed", metadataRoot: root }));
  const restored = await acquirePersistentProfile(options);
  try {
    if (restored.adsPowerProfileId !== id || restored.profileAction !== "REUSED") {
      throw new Error("VERIFICATION_ID_CHANGED");
    }
    await restored.start({ headless: true, deleteCache: false, launchArgs: ["about:blank"] });
    if ((await api.getProfileStatus(id)).status !== "ACTIVE") throw new Error("VERIFICATION_START_UNCONFIRMED");
    console.log(JSON.stringify({ profileId: id, stage: "restored-and-started", action: restored.profileAction }));
  } finally {
    await restored.stop();
    await restored.release();
  }
  console.log(JSON.stringify({ profileId: id, stage: "stopped", status: (await api.getProfileStatus(id)).status, metadataRoot: root }));
}

main().catch((error: unknown) => {
  if (error instanceof AdsPowerApiError) {
    console.error(JSON.stringify({ error: error.message, operation: error.operation, code: error.code, httpStatus: error.httpStatus }));
    process.exitCode = 1;
    return;
  }
  console.error(error instanceof Error && /^[A-Z_]+(?::|$)/.test(error.message)
    ? error.message : "ADSPOWER_REUSE_VERIFICATION_FAILED");
  process.exitCode = 1;
});
