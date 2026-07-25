import { describe, expect, it, vi } from "vitest";

import { PageState } from "../../src/domain/index.js";
import {
  DiscordLiveStatusChannel,
  discordBrowserStatusPayload,
} from "../../src/notifications/index.js";

describe("DiscordLiveStatusChannel", () => {
  it("sends real page progress, suppresses duplicates, and reports a stuck page", async () => {
    const payloads: Array<Readonly<Record<string, unknown>>> = [];
    const sendJson = vi.fn(async (
      _url: string,
      payload: Readonly<Record<string, unknown>>,
    ) => {
      payloads.push(payload);
    });
    const channel = new DiscordLiveStatusChannel({
      client: { sendJson },
      webhookUrl: "https://discord.com/api/webhooks/123/token",
      stuckMs: 30_000,
      repeatMs: 300_000,
    });

    channel.publish({ kind: "PAGE_STATE", state: PageState.PROVINCE, at: 1_000 });
    channel.publish({ kind: "PAGE_STATE", state: PageState.PROVINCE, at: 2_000 });
    channel.publish({ kind: "TICK", at: 31_000 });
    await channel.flush();

    expect(sendJson).toHaveBeenCalledTimes(2);
    expect(payloads[0]).toMatchObject({ allowed_mentions: { parse: [] } });
    expect(String(payloads[0]?.content)).toContain("选择省份页面");
    expect(String(payloads[1]?.content)).toContain("卡在");
  });

  it("keeps Discord failures outside the browser execution path", async () => {
    const sendJson = vi.fn(async () => {
      throw new Error("secret webhook failure");
    });
    const channel = new DiscordLiveStatusChannel({
      client: { sendJson },
      webhookUrl: "https://discord.com/api/webhooks/123/token",
      stuckMs: 30_000,
      repeatMs: 0,
    });

    channel.publish({ kind: "PAGE_STATE", state: PageState.NO_SLOTS });
    await expect(channel.flush()).resolves.toBeUndefined();
    expect(sendJson).toHaveBeenCalledOnce();
  });

  it("disables Discord mentions in every browser status payload", () => {
    expect(discordBrowserStatusPayload({
      code: "ACCESS_DENIED",
      severity: "ERROR",
      text: "@everyone 网站拒绝访问",
      observedAt: 1_000,
    })).toMatchObject({
      allowed_mentions: { parse: [] },
      content: expect.stringContaining("@everyone"),
    });
  });
});
