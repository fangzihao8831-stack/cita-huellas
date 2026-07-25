import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const run = promisify(execFile);

describe("run-live-batch with no enabled applicants", () => {
  it("finishes without reading network or opening a browser", async () => {
    const repository = process.cwd();
    const root = await mkdtemp(join(tmpdir(), "cita-batch-empty-"));
    const workspace = join(root, "workspace");
    const local = join(root, "local");
    const roaming = join(root, "roaming");
    const configDirectory = join(
      local,
      "cita-huellas-assistant",
      "live",
    );
    await mkdir(configDirectory, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "applicant.local.json"), JSON.stringify({
      applicants: [{
        id: "A",
        enabled: false,
        fullName: "TEST PERSON",
        documentType: "NIE",
        documentNumber: "X0000000A",
        email: "person@example.test",
        phone: "",
        nationality: "",
        province: "Asturias",
        procedure: "toma_huellas",
      }],
    }));
    await writeFile(join(configDirectory, "run-config.json"), JSON.stringify({
      schemaVersion: 2,
      caseId: null,
      cases: [],
      bookingCaseUri: "file:///unused",
      bookingCaseKeyPath: join(root, "missing.key"),
      interactionEventUri: "file:///unused",
      interactionHmacKeyPath: join(root, "missing-hmac.key"),
    }));

    const result = await run(
      process.execPath,
      [
        resolve(repository, "node_modules", "tsx", "dist", "cli.mjs"),
        resolve(repository, "scripts", "run-live-batch.ts"),
      ],
      {
        cwd: workspace,
        env: { ...process.env, LOCALAPPDATA: local, APPDATA: roaming },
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
  }, 20_000);
});
