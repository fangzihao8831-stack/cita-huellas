import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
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
  blockEdits = false;
  failPosts = false;
  failPdfEdits = false;
  readonly pdfEdits: Array<{ id: string; fileName: string; payload: Record<string, unknown> }> = [];

  async createJson(url: string, payload: Record<string, unknown>) {
    this.created.push({ url, payload });
    return { id: String(this.nextId++) };
  }
  async editJson(_url: string, id: string, payload: Record<string, unknown>) {
    if (this.blockEdits) await new Promise<void>(() => undefined);
    if (this.edit404) {
      this.edit404 = false;
      const error = new Error("DISCORD_WEBHOOK_HTTP_ERROR") as Error & { status: number };
      error.status = 404;
      throw error;
    }
    this.edited.push({ id, payload });
  }
  async postJson(url: string, payload: Record<string, unknown>) {
    if (this.failPosts) throw new Error("offline");
    this.posted.push({ url, payload });
  }
  async editPdf(_url: string, id: string, payload: Record<string, unknown>, attachment: { fileName: string }) {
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
  it("creates one applicant card and edits it instead of posting every attempt", async () => {
    const { service, transport } = await fixture();
    await service.attemptStarted("a1");
    await service.attemptFinished("a1", "NO_SLOTS", 60_000);
    await service.attemptStarted("a1");
    await service.attemptFinished("a1", "PROXY_NO_RESPONSE", 60_000);

    expect(transport.created).toHaveLength(2); // batch + applicant
    expect(transport.posted).toHaveLength(0);
    expect(transport.edited.length).toBeGreaterThan(0);
    const text = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(text).toContain("Alice");
    expect(text).toContain("X1");
    expect(text).toContain("总尝试");
    expect(text).not.toContain("PROXY_1");
  });

  it("posts only major events and describes automatic recovery without asking for action", async () => {
    const { service, transport } = await fixture();
    await service.attemptFinished("a1", "PROXY_NO_RESPONSE", 60_000);
    expect(transport.posted).toHaveLength(0);

    await service.majorEvent("a1", "SLOT_FOUND", "发现可预约时段，程序将自动继续。", {
      needsAction: false,
    });
    expect(transport.posted).toHaveLength(0);
    expect(JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload)).toContain("发现可预约时段");
  });

  it("raises one alert after three consecutive page anomalies and reports recovery once", async () => {
    const { service, transport } = await fixture();
    for (let index = 0; index < 3; index += 1) {
      await service.attemptStarted("a1");
      await service.attemptFinished("a1", "OTHER_FAILURE", 60_000);
    }
    expect(transport.posted).toHaveLength(0);
    expect(JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload)).toContain("连续异常");
    await service.attemptStarted("a1");
    await service.attemptFinished("a1", "NO_SLOTS", 60_000);
    expect(transport.posted).toHaveLength(0);
    expect(JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload)).toContain("自动恢复");
  });

  it("reports the in-memory NIE replacement count on the applicant card", async () => {
    const { service, transport, directory } = await fixture();

    await service.attemptFinished("a1", "NIE_SHADOW_BANNED", undefined, {
      operationCode: "OP-1",
      occurredAt: "2026-08-26T15:00:00.000Z",
    });
    await service.attemptFinished("a1", "NIE_SHADOW_BANNED", undefined, {
      operationCode: "OP-2",
      occurredAt: "2026-08-26T15:01:00.000Z",
    });

    const card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).toContain('"name":"NIE 更换次数","value":"2"');
    expect(card).toContain('"name":"状态","value":"自动恢复中"');
    expect(card).toContain('"name":"是否需要操作","value":"否"');
    expect(card).toContain("最近结果");
    expect(card).toContain("NIE Shadow Ban｜Cod. Oper. OP-2");

    const persisted = await readFile(join(directory, "state.json"), "utf8");
    expect(persisted).not.toContain("nieReplacementCount");
    expect(persisted).not.toContain("第 2 次需要更换 NIE");
  });

  it("keeps the replacement count while showing a later no-slots result", async () => {
    const { service, transport } = await fixture();

    await service.attemptFinished("a1", "NIE_SHADOW_BANNED");
    await service.attemptFinished("a1", "NO_SLOTS", 60_000);

    const card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).toContain('"name":"NIE 更换次数","value":"1"');
    expect(card).toContain('"name":"最近结果","value":"无号"');
    expect(card).not.toContain("第 1 次需要更换 NIE｜无号");
  });

  it("resets the NIE replacement count when the process service restarts", async () => {
    const { service, transport, directory } = await fixture();
    await service.attemptFinished("a1", "NIE_SHADOW_BANNED");

    const restarted = new DiscordRemoteStatus({
      webhookUrl: LIVE_URL,
      pdfRoot: directory,
      statePath: join(directory, "state.json"),
      transport,
      clock: () => new Date("2026-08-26T15:05:00.000Z"),
    });
    await restarted.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await restarted.heartbeat();
    let card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).not.toContain("NIE 更换次数");

    await restarted.attemptFinished("a1", "NIE_SHADOW_BANNED");
    card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).toContain('"name":"NIE 更换次数","value":"1"');
    expect(card).toContain('"name":"最近结果","value":"NIE Shadow Ban"');
  });

  it("persists message ids while applicant confirmation only edits the fixed card", async () => {
    const { service, transport, directory } = await fixture();
    await service.majorEvent("a1", "CONFIRMED", "网站已明确确认预约，请勿重新预约。", {
      booked: true,
      dedupeKey: "confirmed:locator-hash",
    });
    const saved = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(saved.applicants.a1.messageId).toBeTruthy();
    expect(saved.sentKeys).not.toContain("confirmed:locator-hash");

    await service.majorEvent("a1", "CONFIRMED", "网站已明确确认预约，请勿重新预约。", {
      booked: true,
      dedupeKey: "confirmed:locator-hash",
    });
    expect(transport.posted).toHaveLength(0);
  });

  it("recreates a status card when PATCH returns 404", async () => {
    const { service, transport } = await fixture();
    transport.edit404 = true;
    await service.heartbeat();
    expect(transport.created).toHaveLength(3);
  });

  it("never includes route or proxy secrets in status payloads", async () => {
    const { service, transport } = await fixture();
    await service.observeStep("a1", "IDENTITY", "proxy://user:secret@host");
    const payload = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(payload).toContain("身份资料");
    expect(payload).not.toContain("secret");
    expect(payload).not.toContain("host");
  });

  it("can test both webhooks without applicant data", async () => {
    const { service, transport } = await fixture();
    await service.testWebhooks();
    const messages = transport.posted.slice(-1);
    expect(messages.map(({ url }) => url)).toEqual([LIVE_URL]);
    expect(JSON.stringify(messages)).not.toContain("Alice");
    expect(JSON.stringify(messages)).not.toContain("X1");
  });

  it("edits the applicant's existing message to confirmed and attaches the PDF", async () => {
    const { service, transport, directory } = await fixture();
    await service.markConfirmed("a1", "网站已明确确认预约，请勿重新预约");
    expect(transport.created).toHaveLength(2);
    const pdfPath = join(directory, "receipt.pdf");
    const bytes = Buffer.from("%PDF-test\n%%EOF", "ascii");
    await writeFile(pdfPath, bytes);
    const { createHash } = await import("node:crypto");
    await service.attachApplicantPdf("a1", {
      filePath: pdfPath,
      fileName: "receipt.pdf",
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      byteLength: bytes.length,
    });
    await service.heartbeat();
    expect(transport.pdfEdits).toHaveLength(1);
    expect(transport.pdfEdits[0]).toEqual(expect.objectContaining({ id: "2", fileName: "receipt.pdf" }));
    expect(transport.pdfEdits[0]?.payload).toEqual(expect.objectContaining({
      attachments: [{ id: 0, filename: "receipt.pdf", description: "预约回执 PDF" }],
    }));
    expect(transport.posted).toHaveLength(0);
  });

  it("persists confirmation without waiting for Discord network PATCH", async () => {
    const { service, transport } = await fixture();
    transport.blockEdits = true;
    await expect(Promise.race([
      service.markConfirmed("a1", "网站已确认"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("blocked")), 100)),
    ])).resolves.toBeUndefined();
  });

  it("keeps a failed PDF attachment pending and never reports it as attached", async () => {
    const { service, transport, directory } = await fixture();
    await service.markConfirmed("a1", "网站已确认");
    const pdfPath = join(directory, "bad.pdf");
    const bytes = Buffer.from("%PDF-test\n%%EOF", "ascii");
    await writeFile(pdfPath, bytes);
    const { createHash } = await import("node:crypto");
    transport.failPdfEdits = true;
    await service.attachApplicantPdf("a1", {
      filePath: pdfPath,
      fileName: "bad.pdf",
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      byteLength: bytes.length,
    });
    await service.heartbeat();
    await writeFile(pdfPath, Buffer.from("tampered", "ascii"));
    transport.failPdfEdits = false;
    await service.heartbeat();
    expect(transport.pdfEdits).toHaveLength(0);
    const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(state.applicants.a1.pendingPdf).toBeTruthy();
    expect(state.applicants.a1.pdfAttached).toBe(false);
    await service.heartbeat();
    const card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).toContain("PDF 回执附加失败");
    expect(card).not.toContain("PDF 回执已附加");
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

  it("resumes an active crashed batch but resets a normally finished new batch", async () => {
    const { service, transport, directory } = await fixture();
    await service.attemptStarted("a1");
    await service.attemptFinished("a1", "NO_SLOTS", 60_000);

    const resumed = new DiscordRemoteStatus({
      webhookUrl: LIVE_URL, pdfRoot: directory,
      statePath: join(directory, "state.json"), transport,
      clock: () => new Date("2026-08-26T15:05:00.000Z"),
    });
    await resumed.initialize([{ id: "a1", fullName: "Alice New", documentNumber: "NEW" }]);
    await resumed.heartbeat();
    let payload = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(payload).toContain("Alice New");
    expect(payload).toContain("总尝试\",\"value\":\"1");

    await resumed.finishBatch("done");
    const fresh = new DiscordRemoteStatus({
      webhookUrl: LIVE_URL, pdfRoot: directory,
      statePath: join(directory, "state.json"), transport,
      clock: () => new Date("2026-08-26T16:00:00.000Z"),
    });
    await fresh.initialize([{ id: "a1", fullName: "Current", documentNumber: "CUR" }]);
    await fresh.heartbeat();
    payload = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(payload).toContain("Current");
    expect(payload).toContain("总尝试\",\"value\":\"0");
    expect(payload).toContain("是否需要操作\",\"value\":\"否");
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
