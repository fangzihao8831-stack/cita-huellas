import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  EncryptedJsonStore,
  KeyReferenceResolver,
  decryptJsonValue,
  encryptJsonValue,
} from "../../src/security/encrypted-json-store.js";

describe("EncryptedJsonStore", () => {
  it("round-trips JSON without persisting plaintext", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-encrypted-"));
    const path = join(directory, "case.enc.json");
    const key = randomBytes(32);
    const store = new EncryptedJsonStore(key);
    const value = { caseId: "private-case", documentNumber: "TEST-DOCUMENT" };

    await store.write(pathToFileURL(path).href, value);
    expect(await store.read<typeof value>(pathToFileURL(path).href)).toEqual(value);
    expect(await readFile(path, "utf8")).not.toContain("private-case");
    expect(await readFile(path, "utf8")).not.toContain("TEST-DOCUMENT");
  });

  it("rejects authentication with the wrong key", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-encrypted-"));
    const path = join(directory, "case.enc.json");
    await new EncryptedJsonStore(randomBytes(32)).write(pathToFileURL(path).href, {
      ok: true,
    });
    await expect(
      new EncryptedJsonStore(randomBytes(32)).read(pathToFileURL(path).href),
    ).rejects.toThrow(/decrypt/i);
  });

  it("optionally binds an envelope to caller-supplied GCM additional data", () => {
    const key = randomBytes(32);
    const envelope = encryptJsonValue(key, { ok: true }, "store:row-a");
    expect(decryptJsonValue(key, envelope, "store:row-a")).toEqual({ ok: true });
    expect(() => decryptJsonValue(key, envelope, "store:row-b")).toThrow();
    expect(() => decryptJsonValue(key, envelope)).toThrow(/additional data/i);

    const legacy = encryptJsonValue(key, { legacy: true });
    expect(decryptJsonValue(key, legacy, "ignored-for-legacy-compatibility")).toEqual({
      legacy: true,
    });
  });
});

describe("KeyReferenceResolver", () => {
  it("resolves a key from an environment reference", async () => {
    const key = randomBytes(32);
    const resolver = new KeyReferenceResolver({ TEST_CASE_KEY: key.toString("base64") });
    expect(await resolver.resolve("env:TEST_CASE_KEY")).toEqual(key);
  });

  it("resolves a key from a separate file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-key-"));
    const keyPath = join(directory, "case.key");
    const key = randomBytes(32);
    await writeFile(keyPath, key.toString("hex"), { mode: 0o600 });
    const resolver = new KeyReferenceResolver({});
    expect(await resolver.resolve(pathToFileURL(keyPath).href)).toEqual(key);
  });
});
