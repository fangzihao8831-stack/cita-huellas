import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { acquireFileLease } from "../../../src/browser/persistence/persistent-profile-lease.js";

it.skipIf(process.platform !== "win32")("refuses live verification while production owns the target profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "cita-verify-ownership-test-"));
  const store = join(root, "cita-huellas", "browser-profiles", "v2");
  await mkdir(store, { recursive: true });
  const secret = Buffer.alloc(32, 7);
  await writeFile(join(store, "installation.secret"), secret);
  const lease = await acquireFileLease(join(store, ".ipc-profile", "owned-profile"), {
    busyError: "PERSISTENT_PROFILE_IN_USE", endpointSecret: secret,
  });
  try {
    const result = await promisify(execFile)(process.execPath, [
      "--import", "tsx", resolve("scripts/verify-adspower-profile-reuse.ts"),
      "owned-profile", "--recycle-and-restore",
    ], { env: { ...process.env, LOCALAPPDATA: root, APPDATA: root }, timeout: 10_000 })
      .catch((error: { stderr: string }) => error);
    expect(result.stderr).toContain("PERSISTENT_PROFILE_IN_USE");
  } finally {
    await lease.release();
    await rm(root, { recursive: true, force: true });
  }
});
