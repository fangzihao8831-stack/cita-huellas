import { describe, expect, it, vi } from "vitest";

import {
  LatestLiveBrowserRetention,
  keepLiveBrowserOpen,
} from "../../src/app/live-browser-retention.js";

describe("live browser retention", () => {
  it("honors the documented key and the existing local compatibility key", () => {
    expect(keepLiveBrowserOpen({ CITA_LIVE_KEEP_BROWSER_OPEN: "1" })).toBe(true);
    expect(keepLiveBrowserOpen({ CITA_KEEP_BROWSER_OPEN: "1" })).toBe(true);
    expect(keepLiveBrowserOpen({ CITA_LIVE_KEEP_BROWSER_OPEN: "0" })).toBe(false);
    expect(keepLiveBrowserOpen({})).toBe(false);
  });

  it("retains the headed browser for manual control after filling verification", () => {
    expect(keepLiveBrowserOpen({}, "VERIFICATION_FILLED")).toBe(true);
    expect(keepLiveBrowserOpen({}, "OPTIONS")).toBe(true);
  });

  it("keeps the newest finished browser and closes the previous one", async () => {
    const retention = new LatestLiveBrowserRetention();
    const first = { close: vi.fn(async () => undefined) };
    const second = { close: vi.fn(async () => undefined) };

    await retention.retain(first);
    expect(first.close).not.toHaveBeenCalled();

    await retention.retain(second);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();

    await retention.close();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it("serializes concurrent retain and close operations", async () => {
    const retention = new LatestLiveBrowserRetention();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = { close: vi.fn(async () => { order.push("first-start"); await gate; order.push("first-end"); }) };
    const second = { close: vi.fn(async () => { order.push("second"); }) };
    await retention.retain(first);

    const replacing = retention.retain(second);
    const closing = retention.close();
    await Promise.resolve();
    expect(order).toEqual(["first-start"]);
    release();
    await Promise.all([replacing, closing]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });

  it("keeps failed cleanup owners pending and retries them before later work", async () => {
    const retention = new LatestLiveBrowserRetention();
    const close = vi.fn()
      .mockRejectedValueOnce(new Error("still connected"))
      .mockResolvedValueOnce(undefined);
    await retention.adoptPending({ close });

    await expect(retention.close()).rejects.toThrow("still connected");
    expect(retention.pendingCount).toBe(1);
    await expect(retention.close()).resolves.toBeUndefined();
    expect(retention.pendingCount).toBe(0);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("does not take ownership of next when closing the retained runtime fails", async () => {
    const retention = new LatestLiveBrowserRetention();
    const old = { close: vi.fn(async () => { throw new Error("old close failed"); }) };
    const next = { close: vi.fn(async () => undefined) };
    await retention.retain(old);

    await expect(retention.retain(next)).rejects.toThrow("old close failed");
    expect(next.close).not.toHaveBeenCalled();
    await next.close();
    expect(next.close).toHaveBeenCalledOnce();
  });
});
