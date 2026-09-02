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

  it("keeps one finished browser per worker and only replaces that worker", async () => {
    const retention = new LatestLiveBrowserRetention();
    const first = { close: vi.fn(async () => undefined) };
    const second = { close: vi.fn(async () => undefined) };
    const third = { close: vi.fn(async () => undefined) };

    await retention.retain({ workerId: 1, adsPowerProfileId: "profile-1", owner: first });
    expect(first.close).not.toHaveBeenCalled();

    await retention.retain({ workerId: 2, adsPowerProfileId: "profile-2", owner: second });
    expect(first.close).not.toHaveBeenCalled();
    expect(second.close).not.toHaveBeenCalled();

    await retention.retain({ workerId: 1, adsPowerProfileId: "profile-3", owner: third });
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();
    expect(third.close).not.toHaveBeenCalled();

    await retention.closeAll();
    expect(second.close).toHaveBeenCalledOnce();
    expect(third.close).toHaveBeenCalledOnce();
  });

  it("serializes concurrent retain and close operations", async () => {
    const retention = new LatestLiveBrowserRetention();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = { close: vi.fn(async () => { order.push("first-start"); await gate; order.push("first-end"); }) };
    const second = { close: vi.fn(async () => { order.push("second"); }) };
    await retention.retain({ workerId: 1, adsPowerProfileId: "profile-1", owner: first });

    const replacing = retention.retain({
      workerId: 1,
      adsPowerProfileId: "profile-2",
      owner: second,
    });
    const closing = retention.closeAll();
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
    await retention.adoptPending({ workerId: 1, owner: { close } });

    await expect(retention.closeAll()).rejects.toThrow("still connected");
    expect(retention.pendingCount).toBe(1);
    await expect(retention.closeAll()).resolves.toBeUndefined();
    expect(retention.pendingCount).toBe(0);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("continues closing every worker when one retained runtime fails", async () => {
    const retention = new LatestLiveBrowserRetention();
    const old = { close: vi.fn(async () => { throw new Error("old close failed"); }) };
    const next = { close: vi.fn(async () => undefined) };
    await retention.retain({ workerId: 1, adsPowerProfileId: "profile-1", owner: old });
    await retention.retain({ workerId: 2, adsPowerProfileId: "profile-2", owner: next });

    await expect(retention.closeAll()).rejects.toThrow("old close failed");
    expect(next.close).toHaveBeenCalledOnce();
    expect(retention.pendingCount).toBe(1);
  });

  it("rejects a remote AdsPower profile retained by another worker", async () => {
    const retention = new LatestLiveBrowserRetention();
    await retention.retain({
      workerId: 1,
      adsPowerProfileId: "same-profile",
      owner: { close: vi.fn(async () => undefined) },
    });

    await expect(retention.retain({
      workerId: 2,
      adsPowerProfileId: "same-profile",
      owner: { close: vi.fn(async () => undefined) },
    })).rejects.toThrow("ADSPOWER_PROFILE_RETENTION_CONFLICT");
  });

  it("does not allow a pending owner to reserve the same remote profile for another worker", async () => {
    const retention = new LatestLiveBrowserRetention();
    await retention.adoptPending({
      workerId: 1,
      adsPowerProfileId: "same-pending-profile",
      owner: { close: vi.fn(async () => undefined) },
    });

    await expect(retention.retain({
      workerId: 2,
      adsPowerProfileId: "same-pending-profile",
      owner: { close: vi.fn(async () => undefined) },
    })).rejects.toThrow("ADSPOWER_PROFILE_RETENTION_CONFLICT");
  });

  it("rejects registering the same owner under another worker", async () => {
    const retention = new LatestLiveBrowserRetention();
    const owner = { close: vi.fn(async () => undefined) };
    await retention.retain({ workerId: 1, adsPowerProfileId: "owner-profile-1", owner });

    await expect(retention.retain({
      workerId: 2,
      adsPowerProfileId: "owner-profile-2",
      owner,
    })).rejects.toThrow("ADSPOWER_OWNER_RETENTION_CONFLICT");
  });

  it("closeAll closes an owner once and releases every residual profile mapping", async () => {
    const retention = new LatestLiveBrowserRetention();
    const owner = { close: vi.fn(async () => undefined) };
    await retention.retain({ workerId: 1, adsPowerProfileId: "residual-profile-1", owner });
    try {
      // A legacy implementation could leave the same owner in two worker
      // slots. Keep this setup tolerant so the assertions below prove that
      // closeAll handles either the rejected or residual-registration path.
      await retention.retain({
        workerId: 2,
        adsPowerProfileId: "residual-profile-2",
        owner,
      });
    } catch {
      // The fail-closed ownership check is the expected path.
    }

    await retention.closeAll();
    expect(owner.close).toHaveBeenCalledOnce();
    await expect(retention.retain({
      workerId: 3,
      adsPowerProfileId: "residual-profile-1",
      owner: { close: vi.fn(async () => undefined) },
    })).resolves.toBeUndefined();
    await expect(retention.retain({
      workerId: 4,
      adsPowerProfileId: "residual-profile-2",
      owner: { close: vi.fn(async () => undefined) },
    })).resolves.toBeUndefined();
  });

  it("updates a pending owner's reverse-index reservation when its profile becomes known", async () => {
    const retention = new LatestLiveBrowserRetention();
    const owner = { close: vi.fn(async () => undefined) };
    await retention.adoptPending({ workerId: 1, adsPowerProfileId: "old-profile", owner });
    await retention.adoptPending({ workerId: 1, adsPowerProfileId: "new-profile", owner });

    await expect(retention.retain({
      workerId: 2,
      adsPowerProfileId: "old-profile",
      owner: { close: vi.fn(async () => undefined) },
    })).resolves.toBeUndefined();
    await expect(retention.retain({
      workerId: 3,
      adsPowerProfileId: "new-profile",
      owner: { close: vi.fn(async () => undefined) },
    })).rejects.toThrow("ADSPOWER_PROFILE_RETENTION_CONFLICT");
  });

  it("prepareWorker closes only pending cleanup owned by that worker", async () => {
    const retention = new LatestLiveBrowserRetention();
    const worker1 = { close: vi.fn(async () => undefined) };
    const worker2 = { close: vi.fn(async () => undefined) };
    await retention.adoptPending({ workerId: 1, adsPowerProfileId: "profile-1", owner: worker1 });
    await retention.adoptPending({ workerId: 2, adsPowerProfileId: "profile-2", owner: worker2 });

    await retention.prepareWorker(1);

    expect(worker1.close).toHaveBeenCalledOnce();
    expect(worker2.close).not.toHaveBeenCalled();
    expect(retention.pendingCount).toBe(1);
  });

  it("does not replace a worker while its failed cleanup owner is still open", async () => {
    const retention = new LatestLiveBrowserRetention();
    const pending = {
      close: vi.fn()
        .mockRejectedValueOnce(new Error("still connected"))
        .mockResolvedValueOnce(undefined),
    };
    const next = { close: vi.fn(async () => undefined) };
    await retention.adoptPending({ workerId: 1, owner: pending });

    await expect(retention.retain({
      workerId: 1,
      adsPowerProfileId: "profile-next",
      owner: next,
    })).rejects.toThrow("still connected");
    expect(next.close).not.toHaveBeenCalled();
    await retention.prepareWorker(1);
    await retention.retain({ workerId: 1, adsPowerProfileId: "profile-next", owner: next });
  });

  it("is idempotent after all retained runtimes have closed", async () => {
    const retention = new LatestLiveBrowserRetention();
    const owner = { close: vi.fn(async () => undefined) };
    await retention.retain({ workerId: 1, adsPowerProfileId: "profile-1", owner });

    await retention.closeAll();
    await retention.closeAll();

    expect(owner.close).toHaveBeenCalledOnce();
  });
});
