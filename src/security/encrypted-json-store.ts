import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface EncryptedEnvelope {
  readonly version: 1;
  readonly algorithm: "aes-256-gcm";
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
  readonly aad?: "external-v1";
}

export function encryptJsonValue(
  key: Buffer,
  value: unknown,
  additionalData?: string | Buffer,
): EncryptedEnvelope {
  if (key.length !== 32) throw new Error("AES-256-GCM requires a 32-byte key");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (additionalData !== undefined) {
    cipher.setAAD(toBuffer(additionalData));
  }
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return {
    version: 1,
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    ...(additionalData === undefined ? {} : { aad: "external-v1" as const }),
  };
}

export function decryptJsonValue<T>(
  key: Buffer,
  envelope: EncryptedEnvelope,
  additionalData?: string | Buffer,
): T {
  if (key.length !== 32) throw new Error("AES-256-GCM requires a 32-byte key");
  if (envelope.version !== 1 || envelope.algorithm !== "aes-256-gcm") {
    throw new Error("unsupported encrypted envelope");
  }
  if (envelope.aad !== undefined && envelope.aad !== "external-v1") {
    throw new Error("unsupported encrypted envelope additional data mode");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.iv, "base64"),
  );
  if (envelope.aad === "external-v1") {
    if (additionalData === undefined) {
      throw new Error("encrypted envelope requires caller-supplied additional data");
    }
    decipher.setAAD(toBuffer(additionalData));
  }
  decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8")) as T;
}

function toBuffer(value: string | Buffer): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
}

function decodeKey(value: string): Buffer {
  const trimmed = value.trim();
  const key = /^[0-9a-f]{64}$/i.test(trimmed)
    ? Buffer.from(trimmed, "hex")
    : Buffer.from(trimmed, "base64");
  if (key.length !== 32) throw new Error("encryption key must be exactly 32 bytes");
  return key;
}

function filePath(uri: string): string {
  if (uri.startsWith("file:")) return fileURLToPath(uri);
  return resolve(uri);
}

export class KeyReferenceResolver {
  constructor(private readonly environment: NodeJS.ProcessEnv = process.env) {}

  async resolve(reference: string): Promise<Buffer> {
    if (reference.startsWith("env:")) {
      const name = reference.slice(4);
      const value = this.environment[name];
      if (!value) throw new Error(`key environment reference is missing: ${name}`);
      return decodeKey(value);
    }
    if (reference.startsWith("file:")) {
      return decodeKey(await readFile(filePath(reference), "utf8"));
    }
    throw new Error("key reference must use env: or file:");
  }
}

export class EncryptedJsonStore {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error("AES-256-GCM requires a 32-byte key");
  }

  async write(uri: string, value: unknown): Promise<void> {
    const path = filePath(uri);
    const envelope = encryptJsonValue(this.key, value);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, JSON.stringify(envelope), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  }

  async read<T>(uri: string): Promise<T> {
    try {
      const envelope = JSON.parse(await readFile(filePath(uri), "utf8")) as EncryptedEnvelope;
      return decryptJsonValue<T>(this.key, envelope);
    } catch (error) {
      throw new Error("failed to decrypt or parse encrypted JSON", { cause: error });
    }
  }
}
