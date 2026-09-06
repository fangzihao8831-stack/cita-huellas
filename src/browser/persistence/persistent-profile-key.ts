import { createHmac } from "node:crypto";

import { canonicalizePublicIpAddress } from "./exit-ip-resolver.js";

const PROFILE_KEY_VERSION = "cita-persistent-profile-v1";

export interface PersistentProfileKeyInput {
  readonly exitAddress: string;
  /**
   * Stable route/proxy identity.  When supplied, this is the profile's
   * logical identity; the observed exit address remains validation metadata.
   * The legacy omission is retained for direct callers of this helper.
   */
  readonly identityKey?: string;
}

export interface PersistentProfileKey {
  /** Stable logical identity derived from the route/proxy identity. */
  readonly logicalProfileId: string;
  /** Transitional alias retained for callers that have not renamed the field. */
  readonly profileId: string;
  readonly exitIpHash: string;
  readonly canonicalExitAddress: string;
  readonly identityHash: string;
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
  // Keep the old exit-derived helper behavior for callers that have not yet
  // supplied a route identity. The registry always supplies one (DIRECT or a
  // keyed proxy fingerprint), so exit rotation cannot create another profile.
  const stableIdentity = input.identityKey === undefined
    ? canonicalExitAddress
    : input.identityKey;
  if (stableIdentity.trim() === "") throw new Error("INVALID_PERSISTENT_PROFILE_IDENTITY");
  const identityHash = digest(installationSecret, "identity", stableIdentity);
  const profileDigest = digest(
    installationSecret,
    PROFILE_KEY_VERSION,
    stableIdentity,
  ).slice("sha256:".length);
  const logicalProfileId = `profile-${profileDigest}`;
  return Object.freeze({
    logicalProfileId,
    profileId: logicalProfileId,
    exitIpHash,
    canonicalExitAddress,
    identityHash,
  });
}

function digest(secret: Uint8Array, label: string, value: string): string {
  return `sha256:${createHmac("sha256", secret)
    .update(label, "utf8")
    .update("\0")
    .update(value, "utf8")
    .digest("hex")}`;
}
