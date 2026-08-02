import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import {
  VerificationStorage,
} from "../../src/interaction/verification-storage.js";
import type { VerificationResult } from "../../src/interaction/verification.js";

const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(
    workspaces.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

test("does not create a directory while verification storage is off", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({ workspaceRoot });

  await expect(storage.store(result())).resolves.toBeNull();
  await expect(
    readdir(join(workspaceRoot, "reports", "verification-samples")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test("stores an exact PNG copy while enabled", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({
    workspaceRoot,
    clock: () => new Date("2026-07-24T12:34:56.789Z"),
    idFactory: () => "sample-1",
  });
  const image = Buffer.from("png-image");
  const verificationResult = result(image);

  await storage.setEnabled(true, "temporary/verification");
  const stored = await storage.store(verificationResult);

  expect(stored).toEqual({
    filePath: join(
      workspaceRoot,
      "temporary",
      "verification",
      "verification-2026-07-24T12-34-56-789Z-sample-1.png",
    ),
    bytes: image.length,
  });
  await expect(readFile(stored!.filePath)).resolves.toEqual(image);
});

test("observes the switch changing while the same process is running", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({
    workspaceRoot,
    idFactory: () => "before-off",
  });

  await storage.setEnabled(true);
  await expect(storage.store(result())).resolves.not.toBeNull();
  await storage.setEnabled(false);
  await expect(storage.store(result())).resolves.toBeNull();
});

test("rejects storage directories outside the workspace", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({ workspaceRoot });

  await expect(storage.setEnabled(true, "../outside")).rejects.toThrow(
    "verification storage directory must stay inside the workspace",
  );
});

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "verification-storage-"));
  workspaces.push(path);
  return path;
}

function result(image = Buffer.from("png-image")): VerificationResult {
  return {
    image,
    source: "IMAGE",
    width: 220,
    height: 80,
    bytes: image.length,
  };
}
