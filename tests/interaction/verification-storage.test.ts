import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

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

test("stores every captured verification image even when debug mode is off", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({
    workspaceRoot,
    clock: () => new Date("2026-09-08T08:57:48.000Z"),
    idFactory: () => "live-captcha",
  });

  const stored = await storage.store(result());

  expect(stored?.filePath).toBe(join(
    workspaceRoot,
    "reports",
    "verification-samples",
    "verification-2026-09-08T08-57-48-000Z-live-captcha.png",
  ));
  await expect(readFile(stored!.filePath)).resolves.toEqual(Buffer.from("png-image"));
});

test("stores an exact PNG copy while debug mode is enabled", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({
    workspaceRoot,
    clock: () => new Date("2026-07-24T12:34:56.789Z"),
    idFactory: () => "sample-1",
  });
  const image = Buffer.from("png-image");
  const verificationResult = result(image);

  await storage.setEnabled(true, "temporary/verification");
  await writeFile(
    join(workspaceRoot, "debug.local.json"),
    `${JSON.stringify({ enabled: true })}\n`,
  );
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

test("the legacy storage switch cannot disable required capture", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({
    workspaceRoot,
    idFactory: () => "before-off",
  });

  await storage.setEnabled(true);
  await expect(storage.store(result())).resolves.not.toBeNull();
  await storage.setEnabled(false);
  await expect(storage.store(result())).resolves.not.toBeNull();
});

test("rejects storage directories outside the workspace", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({ workspaceRoot });

  await expect(storage.setEnabled(true, "../outside")).rejects.toThrow(
    "verification storage directory must stay inside the workspace",
  );
});

test("debug mode forces verification image storage on", async () => {
  const workspaceRoot = await workspace();
  await writeFile(
    join(workspaceRoot, "debug.local.json"),
    `${JSON.stringify({ enabled: true })}\n`,
  );
  const storage = new VerificationStorage({
    workspaceRoot,
    idFactory: () => "debug-sample",
  });

  const stored = await storage.store(result());

  expect(stored?.filePath).toMatch(
    /reports[\\/]verification-samples[\\/]verification-.*-debug-sample\.png$/,
  );
});

test("normal mode still stores verification images", async () => {
  const workspaceRoot = await workspace();
  const storage = new VerificationStorage({ workspaceRoot });
  await storage.setEnabled(true);

  await expect(storage.store(result())).resolves.not.toBeNull();
});

test.each([
  { enabled: false },
  { enabled: true },
])(
  "debug mode remains authoritative when legacy verification config is malformed: $enabled",
  async ({ enabled }) => {
    const workspaceRoot = await workspace();
    await writeFile(join(workspaceRoot, "verification.local.json"), "not-json");
    await writeFile(
      join(workspaceRoot, "debug.local.json"),
      `${JSON.stringify({ enabled })}\n`,
    );
    const storage = new VerificationStorage({
      workspaceRoot,
      idFactory: () => "authoritative-debug",
    });

    const value = await storage.store(result());

    expect(value !== null).toBe(true);
  },
);

test("uses a supplied attempt debug snapshot without rereading changed config", async () => {
  const workspaceRoot = await workspace();
  await writeFile(join(workspaceRoot, "debug.local.json"), '{"enabled":false}\n');
  const storage = new VerificationStorage({
    workspaceRoot,
    debugModeState: { configured: true, enabled: true },
    idFactory: () => "snapshot",
  });

  await expect(storage.store(result())).resolves.not.toBeNull();
});

test("continues when a verification image cannot be written", async () => {
  const workspaceRoot = await workspace();
  await writeFile(join(workspaceRoot, "reports"), "blocks diagnostics");
  const onFailure = vi.fn();
  const storage = new VerificationStorage({
    workspaceRoot,
    debugModeState: { configured: true, enabled: true },
    idFactory: () => "write-failure",
    onFailure,
  });

  await expect(storage.store(result())).resolves.toBeNull();
  expect(onFailure).toHaveBeenCalledWith({
    attemptedPath: join(workspaceRoot, "reports", "verification-samples"),
    errorCode: "ENOTDIR",
  });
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
