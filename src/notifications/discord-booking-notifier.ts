import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  DiscordPdfAttachment,
  DiscordWebhookClient,
  DiscordWebhookPayload,
} from "./discord-webhook-client.js";

export interface DirectBookingNotification {
  readonly fullName: string;
  readonly procedure: string;
  readonly office: string;
  readonly appointmentDate: string;
  readonly appointmentTime: string;
  readonly locator: string;
  readonly pdfUri: string;
  readonly pdfSha256: string;
  readonly pdfByteLength: number;
}

export interface DiscordBookingNotifierOptions {
  readonly client: Pick<DiscordWebhookClient, "sendPdf">;
  readonly webhookUrl: string;
  readonly pdfRoot: string;
}

/** Sends one confirmed booking immediately; it has no queue or database. */
export class DiscordBookingNotifier {
  readonly #client: DiscordBookingNotifierOptions["client"];
  readonly #webhookUrl: string;
  readonly #pdfRoot: string;

  public constructor(options: DiscordBookingNotifierOptions) {
    if (typeof options.webhookUrl !== "string" || options.webhookUrl.trim() === "") {
      throw new Error("DISCORD_WEBHOOK_INVALID");
    }
    this.#client = options.client;
    this.#webhookUrl = options.webhookUrl;
    this.#pdfRoot = resolve(options.pdfRoot);
  }

  public async send(notification: DirectBookingNotification): Promise<void> {
    const attachment = await this.#verifiedAttachment(notification);
    await this.#client.sendPdf(
      this.#webhookUrl,
      directDiscordBookingPayload(notification, attachment.fileName),
      attachment,
    );
  }

  async #verifiedAttachment(
    notification: DirectBookingNotification,
  ): Promise<DiscordPdfAttachment> {
    try {
      if (!notification.pdfUri.startsWith("file:")) throw new Error();
      const path = resolve(fileURLToPath(notification.pdfUri));
      const fromRoot = relative(this.#pdfRoot, path);
      if (
        fromRoot === "" ||
        isAbsolute(fromRoot) ||
        fromRoot.startsWith("..")
      ) throw new Error();
      const bytes = await readFile(path);
      if (
        bytes.length !== notification.pdfByteLength ||
        !/^sha256:[a-f0-9]{64}$/.test(notification.pdfSha256) ||
        `sha256:${createHash("sha256").update(bytes).digest("hex")}` !==
          notification.pdfSha256 ||
        !bytes.subarray(0, 5).equals(Buffer.from("%PDF-", "ascii")) ||
        !bytes.subarray(Math.max(0, bytes.length - 128))
          .toString("ascii")
          .includes("%%EOF")
      ) throw new Error();
      return { fileName: safePdfFileName(basename(path)), data: bytes };
    } catch {
      throw new Error("DISCORD_PDF_INVALID");
    }
  }
}

export function directDiscordBookingPayload(
  notification: DirectBookingNotification,
  fileName: string,
): DiscordWebhookPayload {
  return {
    content: "✅ 预约成功",
    allowed_mentions: { parse: [] },
    embeds: [{
      title: "预约成功",
      color: 0x2ecc71,
      fields: [
        { name: "姓名", value: displayValue(notification.fullName), inline: false },
        { name: "手续", value: displayValue(notification.procedure), inline: false },
        { name: "办公室", value: displayValue(notification.office), inline: false },
        { name: "日期", value: displayValue(notification.appointmentDate), inline: true },
        { name: "时间", value: displayValue(notification.appointmentTime), inline: true },
        { name: "预约编号", value: displayValue(notification.locator), inline: false },
      ],
    }],
    attachments: [{
      id: 0,
      filename: fileName,
      description: "预约回执 PDF",
    }],
  };
}

function displayValue(value: string): string {
  const normalized = value.trim();
  return normalized === "" ? "未提供" : normalized.slice(0, 1_024);
}

function safePdfFileName(value: string): string {
  if (
    value.length === 0 ||
    value.length > 255 ||
    !value.toLocaleLowerCase("en").endsWith(".pdf") ||
    /[\\/\u0000-\u001f\u007f]/.test(value)
  ) return "cita-confirmada.pdf";
  return value;
}
