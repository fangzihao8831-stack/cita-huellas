import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const run = promisify(execFile);

describe("run-live-batch with no enabled applicants", () => {
  it("needs no prepared config and does not create an encrypted applicant copy", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-empty-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    await mkdir(workspace, { recursive: true });
    await writeFile(
      join(workspace, "applicant.local.json"),
      JSON.stringify({ applicants: [] }),
    );
    const configPath = join(
      local,
      "cita-huellas-assistant",
      "live",
      "run-config.json",
    );
    await expect(readFile(configPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const result = await run(
      process.execPath,
      [
        resolve(repository, "node_modules", "tsx", "dist", "cli.mjs"),
        resolve(repository, "scripts", "run-live-batch.ts"),
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          LOCALAPPDATA: local,
          APPDATA: roaming,
          DISCORD_NOTIFICATIONS_ENABLED: "0",
        },
      },
    );

    expect(JSON.parse(result.stdout.trim())).toEqual({
      schemaVersion: 1,
      phase: "BATCH_COMPLETE",
      stopped: false,
      confirmedCount: 0,
      remainingCount: 0,
      routesExhausted: false,
      routes: [],
    });
    const generatedConfig = JSON.parse(await readFile(configPath, "utf8"));
    expect(generatedConfig).toMatchObject({
      schemaVersion: 2,
      caseId: null,
      cases: [],
    });
    await expect(readFile(
      join(local, "cita-huellas", "data", "applicants.enc.json"),
      "utf8",
    )).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(
      join(roaming, "cita-huellas", "keys", "applicants.key"),
      "utf8",
    )).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);
});
