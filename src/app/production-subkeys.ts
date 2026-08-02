import { hkdfSync } from "node:crypto";

export interface ProductionSubkeys {
  /** Shared by stores that cross-decrypt BookingCase and BookingRun rows. */
  readonly state: Buffer;
  readonly receipt: Buffer;
}

const KEY_SALT = Buffer.from(
  "cita-huellas:production-runtime:v1",
  "utf8",
);

export function deriveProductionSubkeys(masterKey: Buffer): ProductionSubkeys {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
    throw new TypeError("production master key must be 32 bytes");
  }
  const derive = (domain: string) =>
    Buffer.from(
      hkdfSync(
        "sha256",
        masterKey,
        KEY_SALT,
        Buffer.from(`cita-huellas:${domain}:v1`, "utf8"),
        32,
      ),
    );
  return { state: derive("state"), receipt: derive("receipt") };
}
