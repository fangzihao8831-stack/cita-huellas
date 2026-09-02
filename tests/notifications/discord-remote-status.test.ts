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
  it("creates one applicant card and delivers each distinct runtime outcome once", async () => {
    const { service, transport } = await fixture();
    await service.attemptStarted("a1");
    await service.attemptFinished("a1", "NO_SLOTS", 60_000);
    await service.attemptStarted("a1");
    await service.attemptFinished("a1", "PROXY_NO_RESPONSE", 60_000);

    expect(transport.created).toHaveLength(2); // batch + applicant
    expect(transport.posted).toHaveLength(2);
    expect(JSON.stringify(transport.posted)).toContain("本次尝试未发现可预约时段");
    expect(JSON.stringify(transport.posted)).toContain("代理连接失败");
    expect(transport.edited.length).toBeGreaterThan(0);
    const text = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(text).toContain("Alice");
    expect(text).toContain("X1");
    expect(text).toContain("总尝试");
    expect(text).not.toContain("PROXY_1");
  });

  it("delivers Shadow Ban evidence and retains a failed delivery for retry", async () => {
    const { service, transport, directory } = await fixture();
    transport.failPosts = true;

    await service.attemptFinished("a1", "SHADOW_BAN", undefined, {
      operationCode: "OP-DELIVERY",
      occurredAt: "2026-08-26T15:00:00.000Z",
    });

    const pending = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(pending.pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "attempt:SHADOW_BAN:a1:OP-DELIVERY" }),
    ]));

    transport.failPosts = false;
    await service.heartbeat();
    expect(JSON.stringify(transport.posted)).toContain("Cod. Oper. OP-DELIVERY");
  });

  it("stops an offline pending flush after the first failed delivery", async () => {
    const { transport, directory } = await fixture();
    transport.failPosts = true;
    const statePath = join(directory, "state.json");
    const seeded = JSON.parse(await readFile(statePath, "utf8"));
    seeded.pending = ["first", "second", "third"].map((key) => ({
      key,
      applicantId: "a1",
      booked: false,
      payload: { content: key },
    }));
    await writeFile(statePath, JSON.stringify(seeded), "utf8");
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);

    await resumed.heartbeat();

    expect(transport.postAttempts).toBe(1);
    const persisted = JSON.parse(await readFile(statePath, "utf8"));
    expect(persisted.pending).toHaveLength(3);
  });

  it("persists an attempt outcome before a blocked status-card edit can reach Discord", async () => {
    const { service, transport, directory } = await fixture();
    transport.blockEdits = true;
    void service.attemptFinished("a1", "NO_SLOTS", 60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const persisted = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    expect(persisted.pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "attempt:NO_SLOTS:a1" }),
    ]));
  });

  it("coalesces offline Shadow Ban delivery overflow without corrupting restart state", async () => {
    const { service, transport, directory } = await fixture();
    transport.failPosts = true;
    const statePath = join(directory, "state.json");
    const seeded = JSON.parse(await readFile(statePath, "utf8"));
    seeded.pending = Array.from({ length: 9_999 }, (_, index) => ({
      key: `attempt:SHADOW_BAN:a1:OP-${index}`,
      applicantId: "a1",
      booked: false,
      payload: {},
    }));
    await writeFile(statePath, JSON.stringify(seeded), "utf8");
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    for (const index of [9_999, 10_000]) {
      await resumed.attemptFinished("a1", "SHADOW_BAN", undefined, {
        operationCode: `OP-${index}`,
        occurredAt: "2026-08-26T15:00:00.000Z",
      });
    }

    const persisted = JSON.parse(await readFile(statePath, "utf8"));
    expect(persisted.pending).toHaveLength(10_000);
    expect(JSON.stringify(persisted.pending)).toContain("2 项尝试结果已合并");
    expect(JSON.stringify(persisted.applicants.a1)).toContain("OP-10000");

    const restarted = new DiscordRemoteStatus({
      webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport,
    });
    await expect(restarted.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]))
      .resolves.toBeUndefined();
  }, 30_000);

  it("keeps repeated overflow summaries within the persisted latest-result bound", async () => {
    const { transport, directory } = await fixture();
    transport.failPosts = true;
    const statePath = join(directory, "state.json");
    const seeded = JSON.parse(await readFile(statePath, "utf8"));
    seeded.pending = Array.from({ length: 9_999 }, (_, index) => ({
      key: `attempt:SHADOW_BAN:a1:FULL-${index}`,
      applicantId: "a1",
      booked: false,
      payload: {},
    }));
    await writeFile(statePath, JSON.stringify(seeded), "utf8");
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    for (let index = 0; index < 100; index += 1) {
      await resumed.attemptFinished("a1", "SHADOW_BAN", undefined, {
        operationCode: `LONG-${"X".repeat(2_000)}-${index}`,
        occurredAt: "2026-08-26T15:00:00.000Z",
      });
    }
    const persisted = JSON.parse(await readFile(statePath, "utf8"));
    expect(persisted.applicants.a1.latestResult.length).toBeLessThanOrEqual(2_048);
    const restarted = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await expect(restarted.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]))
      .resolves.toBeUndefined();
  });

  it("retains outcome dedupe keys for the active batch beyond the old 2,000-key cutoff", async () => {
    const { service, transport, directory } = await fixture();
    const statePath = join(directory, "state.json");
    const seeded = JSON.parse(await readFile(statePath, "utf8"));
    seeded.sentKeys = Array.from({ length: 2_000 }, (_, index) => `attempt:SHADOW_BAN:a1:ROLL-${index}`);
    await writeFile(statePath, JSON.stringify(seeded), "utf8");
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await resumed.attemptFinished("a1", "SHADOW_BAN", undefined, {
      operationCode: "ROLL-2000",
      occurredAt: "2026-08-26T15:00:00.000Z",
    });
    expect(transport.posted).toHaveLength(1);

    const restarted = new DiscordRemoteStatus({
      webhookUrl: LIVE_URL, pdfRoot: directory,
      statePath, transport,
    });
    await restarted.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await restarted.attemptFinished("a1", "SHADOW_BAN", undefined, {
      operationCode: "ROLL-0",
      occurredAt: "2026-08-26T15:00:00.000Z",
    });
    expect(transport.posted).toHaveLength(1);
  }, 30_000);

  it("records dedupe capacity before sending an outcome that cannot be remembered", async () => {
    const { transport, directory } = await fixture();
    const statePath = join(directory, "state.json");
    const seeded = JSON.parse(await readFile(statePath, "utf8"));
    seeded.sentKeys = Array.from({ length: 100_000 }, (_, index) => `delivered-${index}`);
    await writeFile(statePath, JSON.stringify(seeded), "utf8");
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    for (let index = 0; index < 2; index += 1) {
      await resumed.attemptFinished("a1", "SHADOW_BAN", undefined, {
        operationCode: "AT-CAP",
        occurredAt: "2026-08-26T15:00:00.000Z",
      });
    }
    expect(transport.posted).toHaveLength(0);
    const persisted = JSON.parse(await readFile(statePath, "utf8"));
    expect(persisted.applicants.a1.needsAction).toBe(true);
    expect(persisted.applicants.a1.latestResult).toContain("去重记录已达到本批次上限");
  });

  it("does not transmit a queued event once a prior delivery fills dedupe capacity", async () => {
    const { transport, directory } = await fixture();
    const statePath = join(directory, "state.json");
    const seeded = JSON.parse(await readFile(statePath, "utf8"));
    seeded.sentKeys = Array.from({ length: 99_999 }, (_, index) => `delivered-${index}`);
    seeded.pending = ["first", "second"].map((key) => ({
      key: `pending-${key}`,
      applicantId: "a1",
      booked: false,
      payload: { content: key },
    }));
    await writeFile(statePath, JSON.stringify(seeded), "utf8");
    const resumed = new DiscordRemoteStatus({ webhookUrl: LIVE_URL, pdfRoot: directory, statePath, transport });
    await resumed.initialize([{ id: "a1", fullName: "Alice", documentNumber: "X1" }]);
    await resumed.heartbeat();

    expect(transport.posted.map(({ payload }) => payload.content)).toEqual(["first"]);
    const persisted = JSON.parse(await readFile(statePath, "utf8"));
    expect(persisted.pending).toEqual([
      expect.objectContaining({ key: "pending-second" }),
    ]);
    expect(persisted.applicants.a1.needsAction).toBe(true);
  });

  it("delivers the first runtime outcome and keeps automatic recovery on the status card", async () => {
    const { service, transport } = await fixture();
    await service.attemptFinished("a1", "PROXY_NO_RESPONSE", 60_000);
    expect(transport.posted).toHaveLength(1);

    await service.majorEvent("a1", "SLOT_FOUND", "发现可预约时段，程序将自动继续。", {
      needsAction: false,
    });
    expect(transport.posted).toHaveLength(1);
    expect(JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload)).toContain("发现可预约时段");
  });

  it("raises one alert after three consecutive page anomalies and reports recovery once", async () => {
    const { service, transport } = await fixture();
    for (let index = 0; index < 3; index += 1) {
      await service.attemptStarted("a1");
      await service.attemptFinished("a1", "OTHER_FAILURE", 60_000);
    }
    expect(transport.posted).toHaveLength(1);
    expect(JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload)).toContain("连续异常");
    await service.attemptStarted("a1");
    await service.attemptFinished("a1", "NO_SLOTS", 60_000);
    expect(transport.posted).toHaveLength(2);
    expect(JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload)).toContain("自动恢复");
  });

  it("reports the in-memory paired identity rotation count without exposing generated values", async () => {
    const { service, transport, directory } = await fixture();

    await service.attemptFinished("a1", "SHADOW_BAN", undefined, {
      operationCode: "OP-1",
      occurredAt: "2026-08-26T15:00:00.000Z",
    });
    await service.attemptFinished("a1", "SHADOW_BAN", undefined, {
      operationCode: "OP-2",
      occurredAt: "2026-08-26T15:01:00.000Z",
    });

    const card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).toContain('"name":"身份轮换次数","value":"2"');
    expect(card).toContain('"name":"状态","value":"自动恢复中"');
    expect(card).toContain('"name":"是否需要操作","value":"否"');
    expect(card).toContain("最近结果");
    expect(card).toContain("Shadow Ban｜Cod. Oper. OP-2");
    expect(card).not.toContain("Y1234567X");
    expect(card).not.toContain("712345678");

    const persisted = await readFile(join(directory, "state.json"), "utf8");
    expect(persisted).not.toContain("identityRotationCount");
    expect(persisted).not.toContain("第 2 次身份轮换");
  });

  it("keeps the paired identity rotation count while showing a later no-slots result", async () => {
    const { service, transport } = await fixture();

    await service.attemptFinished("a1", "SHADOW_BAN");
    await service.attemptFinished("a1", "NO_SLOTS", 60_000);

    const card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).toContain('"name":"身份轮换次数","value":"1"');
    expect(card).toContain('"name":"最近结果","value":"无号"');
    expect(card).not.toContain("第 1 次身份轮换｜无号");
  });

  it("reports a failed shadow-ban identity rotation as action required without counting or disclosing a replacement", async () => {
    const { service, transport } = await fixture();

    await service.attemptFinished("a1", "SHADOW_BAN", 60_000, {
      operationCode: "OP-FAILED",
      occurredAt: "2026-08-26T15:02:00.000Z",
    }, true);

    const card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).toContain('"name":"状态","value":"需要人工处理"');
    expect(card).toContain('"name":"是否需要操作","value":"是"');
    expect(card).toContain('"name":"下次尝试","value":"等待调度"');
    expect(card).toContain("Shadow Ban｜Cod. Oper. OP-FAILED｜身份轮换失败");
    expect(card).not.toContain("身份轮换次数");
    expect(card).not.toContain("Y7654321G");
    expect(card).not.toContain("712345678");
  });

  it("resets the identity rotation count when the process service restarts", async () => {
    const { service, transport, directory } = await fixture();
    await service.attemptFinished("a1", "SHADOW_BAN");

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
    expect(card).not.toContain("身份轮换次数");

    await restarted.attemptFinished("a1", "SHADOW_BAN");
    card = JSON.stringify(transport.edited.filter(({ id }) => id === "2").at(-1)?.payload);
    expect(card).toContain('"name":"身份轮换次数","value":"1"');
    expect(card).toContain('"name":"最近结果","value":"Shadow Ban"');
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
      { id: "3", fileName: "first.pdf" },
      { id: "4", fileName: "second.pdf" },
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
    expect(transport.created).toHaveLength(3);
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
