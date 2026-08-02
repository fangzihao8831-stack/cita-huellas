import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { DiscordBookingNotifier } from "../../src/notifications/discord-booking-notifier.js";

describe("DiscordBookingNotifier", () => {
  it("sends the verified booking PDF immediately", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-discord-direct-"));
    const pdf = Buffer.from("%PDF-1.4\nfixture\n%%EOF", "ascii");
    const path = join(root, "receipt.pdf");
    await writeFile(path, pdf);
    const sendPdf = vi.fn(async (
      _url: string,
      _payload: Readonly<Record<string, unknown>>,
      _attachment: { readonly fileName: string; readonly data: Uint8Array },
    ) => undefined);
    const notifier = new DiscordBookingNotifier({
      client: { sendPdf },
      webhookUrl: "https://discord.com/api/webhooks/100/token",
      pdfRoot: root,
    });

    await notifier.send({
      fullName: "Test Person",
      procedure: "TOMA DE HUELLAS",
      office: "Office A",
      appointmentDate: "2026-08-04",
      appointmentTime: "09:30",
      locator: "LOCATOR-1",
      pdfUri: pathToFileURL(path).href,
      pdfSha256: `sha256:${createHash("sha256").update(pdf).digest("hex")}`,
      pdfByteLength: pdf.length,
    });

    expect(sendPdf).toHaveBeenCalledOnce();
    expect(sendPdf.mock.calls[0]?.[2]).toMatchObject({
      fileName: "receipt.pdf",
      data: pdf,
    });
    expect(sendPdf.mock.calls[0]?.[1]).toMatchObject({
      content: "✅ 预约成功",
      embeds: [{
        title: "预约成功",
        fields: expect.arrayContaining([
          expect.objectContaining({ name: "姓名", value: "Test Person" }),
          expect.objectContaining({ name: "预约编号", value: "LOCATOR-1" }),
        ]),
      }],
      attachments: [{
        filename: "receipt.pdf",
        description: "预约回执 PDF",
      }],
    });
  });

  it("stops when the PDF is outside output/pdf or does not match its evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-discord-direct-"));
    const outside = await mkdtemp(join(tmpdir(), "cita-discord-outside-"));
    const pdf = Buffer.from("%PDF-1.4\nfixture\n%%EOF", "ascii");
    const path = join(outside, "receipt.pdf");
    await writeFile(path, pdf);
    const notifier = new DiscordBookingNotifier({
      client: { sendPdf: vi.fn(async () => undefined) },
      webhookUrl: "https://discord.com/api/webhooks/100/token",
      pdfRoot: root,
    });

    await expect(notifier.send({
      fullName: "Test Person",
      procedure: "TOMA DE HUELLAS",
      office: "Office A",
      appointmentDate: "2026-08-04",
      appointmentTime: "09:30",
      locator: "LOCATOR-1",
      pdfUri: pathToFileURL(path).href,
      pdfSha256: `sha256:${"0".repeat(64)}`,
      pdfByteLength: pdf.length,
    })).rejects.toThrow("DISCORD_PDF_INVALID");
  });
});
