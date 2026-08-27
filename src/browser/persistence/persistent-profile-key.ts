import { createHmac } from "node:crypto";

import { canonicalizePublicIpAddress } from "./exit-ip-resolver.js";

const PROFILE_KEY_VERSION = "cita-persistent-profile-v1";

export interface PersistentProfileKeyInput {
  readonly exitAddress: string;
}

export interface PersistentProfileKey {
  readonly profileId: string;
  readonly exitIpHash: string;
  readonly canonicalExitAddress: string;
}

export function createPersistentProfileKey(
  input: PersistentProfileKeyInput,
  installationSecret: Uint8Array,
): PersistentProfileKey {
  if (installationSecret.byteLength !== 32) {
    throw new Error("INVALID_PERSISTENT_PROFILE_INSTALLATION_SECRET");
  }
  const canonicalExitAddress = canonicalizePublicIpAddress(input.exitAddress);
  const exitIpHash = digest(installationSecret, "exit", canonicalExitAddress);
  const profileDigest = digest(
    installationSecret,
    PROFILE_KEY_VERSION,
    canonicalExitAddress,
  ).slice("sha256:".length);
  return Object.freeze({
    profileId: `profile-${profileDigest}`,
    exitIpHash,
    canonicalExitAddress,
  });
}

function digest(secret: Uint8Array, label: string, value: string): string {
  return `sha256:${createHmac("sha256", secret)
    .update(label, "utf8")
    .update("\0")
    .update(value, "utf8")
    .digest("hex")}`;
}
