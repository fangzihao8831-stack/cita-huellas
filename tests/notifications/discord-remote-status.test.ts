import { mkdtemp, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DiscordRemoteStatus,
  type DiscordStatusTransport,
} from "../../src/notifications/discord-remote-status.js";

const LIVE_URL = "https://discord.com/api/webhooks/1/live";
const BOOKED_URL = "https://discord.com/api/webhooks/2/booked";

class FakeTransport implements DiscordStatusTransport {
  readonly created: Array<{ url: string; payload: Record<string, unknown> }> = [];
  readonly edited: Array<{ id: string; payload: Record<string, unknown> }> = [];
  readonly posted: Array<{ url: string; payload: Record<string, unknown> }> = [];
  nextId = 1;
  edit404 = false;
  editAppointment404 = false;
  blockEdits = false;
  failPosts = false;
  failPdfEdits = false;
  pdfEdit404 = false;
  pdfEditGate?: Promise<void>;
  postAttempts = 0;
  readonly pdfEditAttempts: string[] = [];
  readonly pdfEdits: Array<{ id: string; fileName: string; payload: Record<string, unknown> }> = [];

  async createJson(url: string, payload: Record<string, unknown>) {
    this.created.push({ url, payload });
    return { id: String(this.nextId++) };
  }
  async editJson(_url: string, id: string, payload: Record<string, unknown>) {
    if (this.blockEdits) await new Promise<void>(() => undefined);
    if (this.editAppointment404 && JSON.stringify(payload).includes("预约 LOC-IDEMP")) {
      this.editAppointment404 = false;
      const error = new Error("DISCORD_WEBHOOK_HTTP_ERROR") as Error & { status: number };
      error.status = 404;
      throw error;
    }
    if (this.edit404) {
      this.edit404 = false;
      const error = new Error("DISCORD_WEBHOOK_HTTP_ERROR") as Error & { status: number };
      error.status = 404;
      throw error;
    }
    this.edited.push({ id, payload });
  }
  async postJson(url: string, payload: Record<string, unknown>) {
    this.postAttempts += 1;
    if (this.failPosts) throw new Error("offline");
    this.posted.push({ url, payload });
  }
  async editPdf(_url: string, id: string, payload: Record<string, unknown>, attachment: { fileName: string }) {
    this.pdfEditAttempts.push(id);
    const gate = this.pdfEditGate;
    if (gate !== undefined) {
      delete this.pdfEditGate;
      await gate;
    }
    if (this.pdfEdit404) {
      this.pdfEdit404 = false;
      const error = new Error("DISCORD_WEBHOOK_HTTP_ERROR") as Error & { status: number };
      error.status = 404;
      throw error;
    }
    if (this.failPdfEdits) throw new Error("offline");
    this.pdfEdits.push({ id, fileName: attachment.fileName, payload });
  }
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "discord-status-"));
  const transport = new FakeTransport();
  const service = new DiscordRemoteStatus({
    webhookUrl: LIVE_URL,
    pdfRoot: directory,
    statePath: join(directory, "state.json"),
    transport,
    clock: () => new Date("2026-08-26T15:00:00.000Z"),
  });
  await service.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
  await service.heartbeat();
  return { directory, transport, service };
}

describe("DiscordRemoteStatus", () => {
  it("keeps routine attempts and heartbeat silent without persistent progress", async () => {
    const { service, transport, directory } = await fixture();
    for (let i = 0; i < 5; i++) {
      await service.attemptStarted("a1");
      await service.observeStep("a1", "SMS", "secret");
      await service.attemptFinished("a1", "NO_SLOTS", 60_000);
      await service.heartbeat();
    }
    expect(transport.created).toHaveLength(0);
    expect(transport.edited).toHaveLength(0);
    expect(transport.posted).toHaveLength(0);
    const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(state.applicants.a1.recent).toBeUndefined();
    expect(state.applicants.a1.attempts).toBeUndefined();
  });

  it("delivers action-required errors once and suppresses automatic recovery messages", async () => {
    const { service, transport } = await fixture();
    await service.attemptFinished("a1", "ACTION_REQUIRED");
    await service.attemptFinished("a1", "ACTION_REQUIRED");
    await service.majorEvent("a1", "AUTOMATIC_RECOVERY", "recovered");
    await service.heartbeat();
    expect(transport.posted).toHaveLength(1);
  });

  it("does not write state for suppressed or duplicate events", async () => {
    const { service, directory } = await fixture();
    await service.majorEvent(null, "BATCH_CRASHED", "error", { dedupeKey: "same" });
    const statePath = join(directory, "state.json");
    const old = new Date("2000-01-01T00:00:00Z");
    await utimes(statePath, old, old);
    const before = (await stat(statePath)).mtimeMs;
    await service.majorEvent(null, "AUTOMATIC_RECOVERY", "recovered");
    await service.enqueueMajorEvent(null, "CLEANUP_RECOVERED", "recovered");
    await service.majorEvent(null, "BATCH_CRASHED", "error", { dedupeKey: "same" });
    await service.enqueueMajorEvent(null, "BATCH_CRASHED", "error", { dedupeKey: "same" });
    await service.heartbeat();
    expect((await stat(statePath)).mtimeMs).toBe(before);
  });

  it("discards legacy routine queued messages on restart while retaining critical events", async () => {
    const { directory, transport } = await fixture();
    const statePath = join(directory, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.pending = ["attempt:NO_SLOTS:a1", "batch-end:old", "AUTOMATIC_RECOVERY:a1", "cleanup-recovered:a1", "batch-crashed:stable"].map(key => ({
      key, applicantId: null, booked: false, payload: { content: key },
    }));
    await writeFile(statePath, JSON.stringify(state));
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await resumed.heartbeat();
    expect(transport.posted.map(item => item.payload.content)).toEqual(["batch-crashed:stable"]);
  });

  it("resumes old action-required and failed rotation alerts", async () => {
    const { directory, transport } = await fixture();
    const statePath = join(directory, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.pending = ["attempt:ACTION_REQUIRED:a1", "attempt:SHADOW_BAN:a1"].map(key => ({
      key, applicantId: "a1", booked: false,
      payload: { embeds: [{ fields: [{ name: "是否需要操作", value: "需要操作" }] }] },
    }));
    await writeFile(statePath, JSON.stringify(state));
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await resumed.heartbeat();
    expect(transport.posted).toHaveLength(2);
  });

  it("edits a migrated applicant card for a legacy confirmation", async () => {
    const { directory, transport } = await fixture();
    const statePath = join(directory, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.applicants.a1.messageId = "99";
    await writeFile(statePath, JSON.stringify(state));
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await resumed.markConfirmed("a1", "legacy confirmation");
    await resumed.heartbeat();
    await resumed.heartbeat();
    expect(transport.edited).toHaveLength(1);
    expect(transport.edited[0]?.id).toBe("99");
    expect(JSON.stringify(transport.edited)).toContain("legacy confirmation");
  });

  it("sends an old confirmed applicant that has no Discord message", async () => {
    const { directory, transport } = await fixture();
    const statePath = join(directory, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    state.applicants.a1.confirmed = true;
    await writeFile(statePath, JSON.stringify(state));
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await resumed.heartbeat();
    await resumed.heartbeat();
    expect(transport.created).toHaveLength(1);
  });

  it("recreates a deleted legacy confirmation before retrying its PDF", async () => {
    const { service, transport, directory } = await fixture();
    await service.markConfirmed("a1", "legacy confirmation");
    await service.heartbeat();
    const bytes = Buffer.from("%PDF-legacy\n%%EOF", "ascii");
    const filePath = join(directory, "legacy.pdf");
    await writeFile(filePath, bytes);
    const { createHash } = await import("node:crypto");
    transport.pdfEdit404 = true;
    await service.attachApplicantPdf("a1", {
      filePath, fileName: "legacy.pdf", byteLength: bytes.length,
      sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    });
    await service.heartbeat();
    await service.heartbeat();
    expect(transport.created).toHaveLength(2);
    expect(transport.pdfEdits).toHaveLength(1);
    expect(transport.pdfEdits[0]?.id).toBe("2");
    const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(state.applicants.a1.pendingPdf).toBeUndefined();
    expect(state.applicants.a1.pdfAttached).toBe(true);
  });

  it("keeps PDF recovery and delivery idempotency state separate for each locator", async () => {
    const { service, transport, directory } = await fixture();
    const firstPath = join(directory, "first.pdf");
    const secondPath = join(directory, "second.pdf");
    const firstBytes = Buffer.from("%PDF-first\n%%EOF", "ascii");
    const secondBytes = Buffer.from("%PDF-second\n%%EOF", "ascii");
    await writeFile(firstPath, firstBytes);
    await writeFile(secondPath, secondBytes);
    const { createHash } = await import("node:crypto");
    const firstAttachment = {
      filePath: firstPath,
      fileName: "first.pdf",
      sha256: `sha256:${createHash("sha256").update(firstBytes).digest("hex")}`,
      byteLength: firstBytes.length,
    };
    const secondAttachment = {
      filePath: secondPath,
      fileName: "second.pdf",
      sha256: `sha256:${createHash("sha256").update(secondBytes).digest("hex")}`,
      byteLength: secondBytes.length,
    };
    transport.failPdfEdits = true;

    await (service.markConfirmed as unknown as (...args: unknown[]) => Promise<void>)(
      "a1", "LOC-FIRST", "网站已确认 LOC-FIRST",
    );
    await (service.attachApplicantPdf as unknown as (...args: unknown[]) => Promise<void>)(
      "a1", "LOC-FIRST", firstAttachment,
    );
    await (service.markConfirmed as unknown as (...args: unknown[]) => Promise<void>)(
      "a1", "LOC-SECOND", "网站已确认 LOC-SECOND",
    );
    await (service.attachApplicantPdf as unknown as (...args: unknown[]) => Promise<void>)(
      "a1", "LOC-SECOND", secondAttachment,
    );
    await service.heartbeat();

    const persisted = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(persisted.applicants.a1.appointments).toEqual(expect.objectContaining({
      "LOC-FIRST": expect.objectContaining({
        locator: "LOC-FIRST",
        pdfAttached: false,
        pendingPdf: expect.objectContaining({ fileName: "first.pdf" }),
      }),
      "LOC-SECOND": expect.objectContaining({
        locator: "LOC-SECOND",
        pdfAttached: false,
        pendingPdf: expect.objectContaining({ fileName: "second.pdf" }),
      }),
    }));
    expect(persisted.applicants.a1.appointments["LOC-FIRST"].pendingPdf.fileName)
      .not.toBe(persisted.applicants.a1.appointments["LOC-SECOND"].pendingPdf.fileName);

    transport.failPdfEdits = false;
    await service.heartbeat();
    expect(transport.pdfEdits.map(({ id, fileName }) => ({ id, fileName }))).toEqual([
      { id: "1", fileName: "first.pdf" },
      { id: "2", fileName: "second.pdf" },
    ]);
    const delivered = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(delivered.applicants.a1.appointments["LOC-FIRST"]).toMatchObject({
      confirmationStatus: "SENT",
      pdfStatus: "SAVED",
      pdfAttached: true,
      pdfEvidence: expect.objectContaining({ fileName: "first.pdf" }),
    });
    expect(delivered.applicants.a1.appointments["LOC-SECOND"]).toMatchObject({
      confirmationStatus: "SENT",
      pdfStatus: "SAVED",
      pdfAttached: true,
      pdfEvidence: expect.objectContaining({ fileName: "second.pdf" }),
    });
  });

  it("stores special locator keys as own appointment entries without mutating prototypes", async () => {
    const { service, directory } = await fixture();
    const prototype = Object.prototype as Record<string, unknown>;
    try {
      await service.markConfirmed("a1", "__proto__", "网站已确认 __proto__");
      await service.markConfirmed("a1", "constructor", "网站已确认 constructor");
      await service.heartbeat();

      const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
      const appointments = state.applicants.a1.appointments;
      expect(Object.keys(appointments).sort()).toEqual(["__proto__", "constructor"]);
      expect(Object.prototype.hasOwnProperty.call(appointments, "__proto__")).toBe(true);
      expect(appointments["__proto__"]).toMatchObject({ locator: "__proto__" });
      expect(appointments.constructor).toMatchObject({ locator: "constructor" });
      expect(prototype.confirmationMessage).toBeUndefined();
    } finally {
      delete prototype.confirmationMessage;
      delete prototype.confirmationStatus;
      delete prototype.confirmationFailureReason;
    }
  });

  it("keeps a sent locator confirmation idempotent when marked confirmed again", async () => {
    const { service, transport, directory } = await fixture();
    await service.markConfirmed("a1", "LOC-IDEMP", "网站已确认 LOC-IDEMP");
    await service.heartbeat();
    const first = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    const firstAppointment = first.applicants.a1.appointments["LOC-IDEMP"];
    expect(firstAppointment.confirmationStatus).toBe("SENT");

    transport.editAppointment404 = true;
    await service.markConfirmed("a1", "LOC-IDEMP", "网站已确认 LOC-IDEMP");
    await service.heartbeat();

    const repeated = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(repeated.applicants.a1.appointments["LOC-IDEMP"]).toMatchObject({
      confirmationStatus: "SENT",
      messageId: firstAppointment.messageId,
    });
    expect(transport.created).toHaveLength(1);
  });

  it("rebuilds a locator confirmation before retrying its PDF after a 404", async () => {
    const { service, transport, directory } = await fixture();
    const pdfPath = join(directory, "404.pdf");
    const bytes = Buffer.from("%PDF-404\n%%EOF", "ascii");
    await writeFile(pdfPath, bytes);
    const { createHash } = await import("node:crypto");
    await service.markConfirmed("a1", "LOC-PDF-404", "网站已确认 LOC-PDF-404");
    await service.heartbeat();
    const initial = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    const oldMessageId = initial.applicants.a1.appointments["LOC-PDF-404"].messageId;

    let releasePdfEdit!: () => void;
    transport.pdfEditGate = new Promise<void>((resolve) => { releasePdfEdit = resolve; });
    transport.pdfEdit404 = true;
    await service.attachApplicantPdf("a1", "LOC-PDF-404", {
      filePath: pdfPath,
      fileName: "404.pdf",
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      byteLength: bytes.length,
    });
    await expect.poll(() => transport.pdfEditAttempts.length).toBe(1);
    releasePdfEdit();
    await expect.poll(async () => {
      const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
      return state.applicants.a1.appointments["LOC-PDF-404"].pdfStatus;
    }).toBe("FAILED");

    const failed = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(failed.applicants.a1.appointments["LOC-PDF-404"]).toMatchObject({
      confirmationStatus: "PENDING",
      pdfStatus: "FAILED",
      pdfAttached: false,
      pendingPdf: expect.objectContaining({ fileName: "404.pdf" }),
    });
    expect(failed.applicants.a1.appointments["LOC-PDF-404"].messageId).toBeUndefined();

    await service.heartbeat();
    const recovered = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(recovered.applicants.a1.appointments["LOC-PDF-404"]).toMatchObject({
      confirmationStatus: "SENT",
      pdfStatus: "SAVED",
      pdfAttached: true,
    });
    expect(recovered.applicants.a1.appointments["LOC-PDF-404"].messageId).not.toBe(oldMessageId);
    expect(transport.pdfEditAttempts).toEqual([oldMessageId, recovered.applicants.a1.appointments["LOC-PDF-404"].messageId]);
    expect(transport.pdfEdits.at(-1)?.id).toBe(recovered.applicants.a1.appointments["LOC-PDF-404"].messageId);
  });

  it("rejects PDF paths outside the trusted root and symlinks that escape it", async () => {
    const { service, directory } = await fixture();
    const outside = join(tmpdir(), `outside-${Date.now()}.pdf`);
    const bytes = Buffer.from("%PDF-test\n%%EOF", "ascii");
    await writeFile(outside, bytes);
    const { createHash } = await import("node:crypto");
    const attachment = {
      fileName: "outside.pdf",
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      byteLength: bytes.length,
    };
    await expect(service.attachApplicantPdf("a1", { ...attachment, filePath: outside }))
      .rejects.toThrow("DISCORD_PDF_OUTSIDE_ROOT");

    const link = join(directory, "escape.pdf");
    try {
      await symlink(outside, link, "file");
      await expect(service.attachApplicantPdf("a1", { ...attachment, filePath: link }))
        .rejects.toThrow("DISCORD_PDF_OUTSIDE_ROOT");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
  });

  it("rejects malformed persisted applicant and pending PDF schemas", async () => {
    const { directory } = await fixture();
    const statePath = join(directory, "state.json");
    const base = JSON.parse(await readFile(statePath, "utf8"));
    const malformed = [
      { ...base, active: "yes" },
      { ...base, applicants: null },
      { ...base, batchStartedAt: "not-a-date" },
      { ...base, applicants: { a1: { ...base.applicants.a1, messageId: "bad" } } },
      { ...base, applicants: { a1: { ...base.applicants.a1, pendingPdf: { relativePath: "../escape.pdf", fileName: "escape.pdf", sha256: `sha256:${"0".repeat(64)}`, byteLength: 1 } } } },
      { ...base, pending: [{ key: 3 }] },
    ];
    for (const value of malformed) {
      await writeFile(statePath, JSON.stringify(value), "utf8");
      const service = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport: new FakeTransport() });
      await expect(service.initialize([{ id: "a1", fullName: "A", documentNumber: "X" }]))
        .rejects.toThrow("DISCORD_STATE_CORRUPT");
    }
  });

  it("does not collide when two instances persist the same state path concurrently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "discord-concurrent-"));
    const statePath = join(directory, "state.json");
    const applicants = [{ id: "a1", fullName: "Alice", documentNumber: "X1" }];

    for (let index = 0; index < 20; index += 1) {
      const first = new DiscordRemoteStatus({
        webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport: new FakeTransport(),
      });
      const second = new DiscordRemoteStatus({
        webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport: new FakeTransport(),
      });
      await Promise.all([first.initialize(applicants), second.initialize(applicants)]);
    }

    expect(JSON.parse(await readFile(statePath, "utf8"))).toHaveProperty("applicants.a1");
  });

  it("fails closed on corrupt persistent state instead of erasing it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "discord-corrupt-"));
    const statePath = join(directory, "state.json");
    await writeFile(statePath, "{broken", "utf8");
    const service = new DiscordRemoteStatus({
      webhookUrl: LIVE_URL, pdfRoot: directory,
      statePath, transport: new FakeTransport(),
    });
    await expect(service.initialize([{ id: "a1", fullName: "A", documentNumber: "X" }]))
      .rejects.toThrow("DISCORD_STATE_CORRUPT");
    expect(await readFile(statePath, "utf8")).toBe("{broken");
  });

  it("keeps a failed critical event pending and delivers it after restart", async () => {
    const { service, transport, directory } = await fixture();
    transport.failPosts = true;
    await service.majorEvent(null, "BATCH_CRASHED", "crashed", {
      dedupeKey: "batch-crashed:stable",
    });
    const pending = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(pending.pending).toHaveLength(1);
    transport.failPosts = false;
    const resumed = new DiscordRemoteStatus({
      webhookUrl: LIVE_URL, pdfRoot: directory,
      statePath: join(directory, "state.json"), transport,
    });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await resumed.heartbeat();
    expect(transport.posted.some(({ payload }) => JSON.stringify(payload).includes("crashed"))).toBe(true);
  });
});
