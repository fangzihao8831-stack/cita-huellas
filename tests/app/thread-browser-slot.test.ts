import { describe, expect, it, vi } from "vitest";

import {
  ThreadBrowserSlot,
  type ThreadBrowserSlotRuntime,
} from "../../src/app/thread-browser-slot.js";
import type { LiveNetworkRouteLease } from "../../src/network/live-network-route-pool.js";

const routeLease: LiveNetworkRouteLease = {
  leaseId: "lease-1",
  route: {
    id: "DIRECT",
    kind: "DIRECT",
    fingerprint: () => "DIRECT",
    environment: (base) => ({ ...base }),
  },
};

function runtime(): ThreadBrowserSlotRuntime {
  return {
    openRun: vi.fn(async (binding) => ({
      binding,
      page: vi.fn(),
    }) as never),
    resetForReuse: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
}

describe("ThreadBrowserSlot", () => {
  it("opens AdsPower once and rebinds the same browser for the next applicant", async () => {
    const browser = runtime();
    const open = vi.fn(async () => ({
      session: { binding: { caseId: "case-a", runId: "run-a" } },
      runtime: browser,
    }));
    const slot = new ThreadBrowserSlot(1, routeLease);

    await slot.run({ caseId: "case-a", runId: "run-a" }, open);
    await slot.resetForReuse();
    await slot.run({ caseId: "case-b", runId: "run-b" }, open);

    expect(open).toHaveBeenCalledOnce();
    expect(browser.openRun).toHaveBeenCalledWith({
      caseId: "case-b",
      runId: "run-b",
    });
    expect(browser.resetForReuse).toHaveBeenCalledOnce();
  });

  it("closes the slot when run-local cleanup cannot be proven", async () => {
    const browser = runtime();
    vi.mocked(browser.resetForReuse).mockRejectedValueOnce(new Error("DIRTY_CONTEXT"));
    const slot = new ThreadBrowserSlot(1, routeLease);

    await slot.run({ caseId: "case-a", runId: "run-a" }, async () => ({
      session: { binding: { caseId: "case-a", runId: "run-a" } },
      runtime: browser,
    }));

    await expect(slot.resetForReuse()).rejects.toThrow("DIRTY_CONTEXT");
    expect(browser.close).toHaveBeenCalledOnce();
    await expect(slot.run({ caseId: "case-b", runId: "run-b" }, async () => {
      throw new Error("must not reopen a dirty slot");
    })).rejects.toThrow("THREAD_BROWSER_SLOT_CLOSED");
  });

  it("closes the slot on open failure while preserving a cleanup error as its cause", async () => {
    const browser = runtime();
    const openError = new Error("ADSPOWER_CONTEXT_GONE");
    const cleanupError = new Error("ADSPOWER_API_REMOTE_ERROR");
    vi.mocked(browser.openRun).mockRejectedValueOnce(openError);
    vi.mocked(browser.close).mockRejectedValueOnce(cleanupError);
    const slot = new ThreadBrowserSlot(1, routeLease);

    await slot.run({ caseId: "case-a", runId: "run-a" }, async () => ({
      session: { binding: { caseId: "case-a", runId: "run-a" } },
      runtime: browser,
    }));

    let thrown: unknown;
    try {
      await slot.run({ caseId: "case-b", runId: "run-b" }, async () => {
        throw new Error("must not reopen after the first runtime exists");
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(openError);
    expect((thrown as Error).cause).toBe(cleanupError);
    expect(browser.close).toHaveBeenCalledOnce();
    expect(slot.closed).toBe(true);
    expect(slot.primaryFailure).toBe(openError);
  });

  it("keeps an existing primary cause while attaching a later slot cleanup cause", async () => {
    const browser = runtime();
    const originalCause = new Error("ADSPOWER_CDP_DISCONNECTED");
    const openError = new Error("ADSPOWER_CONTEXT_GONE", { cause: originalCause });
    const cleanupError = new Error("ADSPOWER_API_REMOTE_ERROR");
    vi.mocked(browser.openRun).mockRejectedValueOnce(openError);
    vi.mocked(browser.close).mockRejectedValueOnce(cleanupError);
    const slot = new ThreadBrowserSlot(1, routeLease);

    await slot.run({ caseId: "case-a", runId: "run-a" }, async () => ({
      session: { binding: { caseId: "case-a", runId: "run-a" } },
      runtime: browser,
    }));

    await expect(slot.run({ caseId: "case-b", runId: "run-b" }, async () => {
      throw new Error("must not reopen after the first runtime exists");
    })).rejects.toBe(openError);

    expect(openError.cause).toBe(originalCause);
    expect((openError as Error & { readonly cleanupCause?: unknown }).cleanupCause)
      .toBe(cleanupError);
  });

  it("closes an unregistered partial owner before its route can be released", async () => {
    const pendingOwner = { close: vi.fn(async () => undefined) };
    const openError = new Error("ADSPOWER_CONTEXT_GONE");
    Object.defineProperty(openError, "pendingCleanupOwner", {
      value: pendingOwner,
      configurable: true,
    });
    const slot = new ThreadBrowserSlot(1, routeLease);

    await expect(slot.run(
      { caseId: "case-pending", runId: "run-pending" },
      async () => { throw openError; },
    )).rejects.toBe(openError);

    expect(slot.pendingCleanupOwner).toBe(pendingOwner);
    await expect(slot.close()).resolves.toBeUndefined();
    expect(pendingOwner.close).toHaveBeenCalledOnce();
  });

  it("retries a failed rejection discard before generic slot close", async () => {
    const browser = runtime();
    const discardForRejection = vi.fn()
      .mockRejectedValueOnce(new Error("PROFILE_DISCARD_TRANSIENT"))
      .mockResolvedValueOnce(undefined);
    const slot = new ThreadBrowserSlot(1, routeLease);
    const opened = await slot.run(
      { caseId: "case-rejected", runId: "run-rejected" },
      async () => ({
        session: { binding: { caseId: "case-rejected", runId: "run-rejected" } },
        runtime: { ...browser, discardForRejection },
      }),
    );

    await expect(opened.runtime.discardForRejection?.()).rejects.toThrow(
      "PROFILE_DISCARD_TRANSIENT",
    );
    await expect(slot.close()).resolves.toBeUndefined();
    expect(discardForRejection).toHaveBeenCalledTimes(2);
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it("keeps the slot fail-closed when rejection discard retries still fail", async () => {
    const browser = runtime();
    const discardForRejection = vi.fn()
      .mockRejectedValue(new Error("PROFILE_DISCARD_UNCERTAIN"));
    const slot = new ThreadBrowserSlot(1, routeLease);
    const opened = await slot.run(
      { caseId: "case-rejected", runId: "run-rejected" },
      async () => ({
        session: { binding: { caseId: "case-rejected", runId: "run-rejected" } },
        runtime: { ...browser, discardForRejection },
      }),
    );

    await expect(opened.runtime.discardForRejection?.()).rejects.toThrow(
      "PROFILE_DISCARD_UNCERTAIN",
    );
    await expect(slot.close()).rejects.toThrow("PROFILE_DISCARD_UNCERTAIN");
    expect(discardForRejection).toHaveBeenCalledTimes(2);
    expect(slot.closed).toBe(true);
  });

  it("stays permanently fail-closed when an uncertain open has no reachable owner", async () => {
    const openError = new Error("ADSPOWER_OPEN_PARTIAL_CLEANUP_UNCERTAIN");
    Object.defineProperty(openError, "cleanupUncertain", {
      value: true,
      configurable: true,
    });
    const slot = new ThreadBrowserSlot(1, routeLease);

    await expect(slot.run(
      { caseId: "case-sealed", runId: "run-sealed" },
      async () => { throw openError; },
    )).rejects.toBe(openError);

    expect(slot.pendingCleanupOwner).toBeNull();
    await expect(slot.close()).rejects.toMatchObject({
      message: "THREAD_BROWSER_SLOT_CLEANUP_UNCERTAIN",
    });
    expect(slot.closed).toBe(true);
  });

  it("closes its browser exactly once on repeated shutdown", async () => {
    const browser = runtime();
    const slot = new ThreadBrowserSlot(1, routeLease);
    await slot.run({ caseId: "case-a", runId: "run-a" }, async () => ({
      session: { binding: { caseId: "case-a", runId: "run-a" } },
      runtime: browser,
    }));

    await Promise.all([slot.close(), slot.close()]);
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it("serializes concurrent first opens so only one opener can claim a slot", async () => {
    const browser = runtime();
    const open = vi.fn(async () => ({
      session: { binding: { caseId: "case-a", runId: "run-a" } },
      runtime: browser,
    }));
    const slot = new ThreadBrowserSlot(1, routeLease);

    const first = slot.run({ caseId: "case-a", runId: "run-a" }, open);
    const second = slot.run({ caseId: "case-b", runId: "run-b" }, open);

    await expect(first).resolves.toMatchObject({
      session: { binding: { caseId: "case-a", runId: "run-a" } },
    });
    await expect(second).resolves.toMatchObject({ runtime: browser });
    expect(open).toHaveBeenCalledOnce();
    expect(browser.openRun).toHaveBeenCalledWith({
      caseId: "case-b",
      runId: "run-b",
    });
  });

  it("does not reactivate a runtime when close starts during an in-flight open", async () => {
    const browser = runtime();
    let releaseOpen!: () => void;
    const pendingOpen = new Promise<void>((resolve) => { releaseOpen = resolve; });
    const open = vi.fn(async () => {
      await pendingOpen;
      return {
        session: { binding: { caseId: "case-a", runId: "run-a" } },
        runtime: browser,
      };
    });
    const slot = new ThreadBrowserSlot(1, routeLease);

    const opening = slot.run({ caseId: "case-a", runId: "run-a" }, open);
    await Promise.resolve();
    const closing = slot.close();
    releaseOpen();

    await expect(opening).rejects.toThrow("THREAD_BROWSER_SLOT_CLOSED");
    await expect(closing).resolves.toBeUndefined();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(slot.closed).toBe(true);
  });
});
