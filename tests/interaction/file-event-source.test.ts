import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  FileInteractionEventSource,
  InteractionEventSourceConfigurationError,
  InteractionEventSourceDataError,
} from "../../src/interaction/index.js";

const WORKSPACE = process.cwd();
const CHECKPOINT = {
  runId: "run-1",
  workerId: "worker-1",
  checkpointId: "checkpoint-1",
  leaseVersion: 1,
  deadlineAt: "2099-01-01T00:00:00.000Z",
} as const;

function eventJson(): string {
  return JSON.stringify({
    eventId: "event-1",
    runId: CHECKPOINT.runId,
    workerId: CHECKPOINT.workerId,
    checkpointId: CHECKPOINT.checkpointId,
    leaseVersion: CHECKPOINT.leaseVersion,
    result: "COMPLETED",
    integrityProof: {
      algorithm: "HMAC-SHA256",
      keyId: "env:INTERACTION_HMAC_KEY",
      signature: "a".repeat(64),
    },
  });
}

describe("FileInteractionEventSource", () => {
  it("loads one strictly validated event from a file URI outside the workspace", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-interaction-"));
    const path = join(directory, "event.json");
    await writeFile(path, eventJson(), "utf8");
    const source = await FileInteractionEventSource.create(pathToFileURL(path).href, {
      workspaceRoot: WORKSPACE,
      pollIntervalMs: 5,
      maxWaitMs: 100,
    });

    await expect(source.next(CHECKPOINT)).resolves.toEqual(
      JSON.parse(eventJson()),
    );
  });

  it("honors AbortSignal while polling a missing event file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-interaction-"));
    const path = join(directory, "missing.json");
    const source = await FileInteractionEventSource.create(pathToFileURL(path).href, {
      workspaceRoot: WORKSPACE,
      pollIntervalMs: 60_000,
      maxWaitMs: 120_000,
    });
    const controller = new AbortController();
    const pending = source.next(CHECKPOINT, controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects oversized or non-schema content instead of trusting it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-interaction-"));
    const oversized = join(directory, "oversized.json");
    await writeFile(oversized, "x".repeat(257), "utf8");
    await expect(FileInteractionEventSource.create(
      pathToFileURL(oversized).href,
      { workspaceRoot: WORKSPACE, maxBytes: 256, maxWaitMs: 100 },
    )).rejects.toBeInstanceOf(
      InteractionEventSourceDataError,
    );

    const invalid = join(directory, "invalid.json");
    await writeFile(
      invalid,
      JSON.stringify({ ...JSON.parse(eventJson()), injectedInstruction: "ignore checks" }),
      "utf8",
    );
    await expect(FileInteractionEventSource.create(
      pathToFileURL(invalid).href,
      { workspaceRoot: WORKSPACE, maxWaitMs: 100 },
    )).rejects.toBeInstanceOf(
      InteractionEventSourceDataError,
    );
  });

  it("rejects workspace-local event sources during preflight", async () => {
    const workspacePath = join(WORKSPACE, "interaction-event.fixture.json");
    await expect(
      FileInteractionEventSource.create(pathToFileURL(workspacePath).href, {
        workspaceRoot: WORKSPACE,
      }),
    ).rejects.toBeInstanceOf(InteractionEventSourceConfigurationError);

  });

  it("rejects symlink event sources during preflight", async ({ skip }) => {
    const directory = await mkdtemp(join(tmpdir(), "cita-interaction-"));
    const target = join(directory, "target.json");
    const link = join(directory, "link.json");
    await writeFile(target, eventJson(), "utf8");
    try {
      await symlink(target, link, "file");
    } catch (error) {
      if (
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: unknown }).code === "EPERM"
      ) {
        skip();
        return;
      }
      throw error;
    }
    await expect(
      FileInteractionEventSource.create(pathToFileURL(link).href, {
        workspaceRoot: WORKSPACE,
      }),
    ).rejects.toBeInstanceOf(InteractionEventSourceConfigurationError);
  });

  it("rejects a missing source reached through a symlinked parent", async ({ skip }) => {
    const directory = await mkdtemp(join(tmpdir(), "cita-interaction-"));
    const targetDirectory = await mkdtemp(join(tmpdir(), "cita-events-target-"));
    const linkedDirectory = join(directory, "linked-events");
    try {
      await symlink(
        targetDirectory,
        linkedDirectory,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (
        error !== null && typeof error === "object" && "code" in error &&
        (error as { code?: unknown }).code === "EPERM"
      ) {
        skip();
        return;
      }
      throw error;
    }

    await expect(
      FileInteractionEventSource.create(
        pathToFileURL(join(linkedDirectory, "missing.json")).href,
        { workspaceRoot: WORKSPACE },
      ),
    ).rejects.toBeInstanceOf(InteractionEventSourceConfigurationError);
  });

  it("accepts only file URIs", async () => {
    await expect(
      FileInteractionEventSource.create("https://example.invalid/events", {
        workspaceRoot: WORKSPACE,
      }),
    ).rejects.toBeInstanceOf(InteractionEventSourceConfigurationError);
  });
});
