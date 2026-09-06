import { describe, expect, it, vi } from "vitest";

import { AppointmentPreferenceTier } from "../../src/domain/index.js";
import {
  BrowserContextBindingError,
  bindPreloadedRunContext,
  bindFreshRunContext,
  bindFreshRunContextWithBlankPage,
  bindPersistentRunContextWithBlankPage,
  LIVE_BROWSER_CLOSE_DELAY_MS,
} from "../../src/runtime/index.js";

function fakeContext() {
  return {
    pages: vi.fn(() => []),
    newPage: vi.fn(async () => ({ id: "page" })),
    clearCookies: vi.fn(async () => undefined),
    storageState: vi.fn(async () => ({ cookies: [], origins: [] })),
    close: vi.fn(async () => undefined),
  };
}

describe("run-bound BrowserContext", () => {
  it("binds one context to exactly one caseId + runId and keeps slot state local", async () => {
    const context = fakeContext();
    const session = await bindFreshRunContext(context as never, {
      caseId: "case-1",
      runId: "run-1",
    });

    expect(session.binding).toEqual({ caseId: "case-1", runId: "run-1" });
    session.rememberSelectedSlot("slot-local-only");
    expect(session.selectedSlot).toBe("slot-local-only");
    expect(await session.page()).toEqual({ id: "page" });
    expect(await session.page()).toEqual({ id: "page" });
    expect(context.newPage).toHaveBeenCalledTimes(1);

    expect(() => session.assertBinding("case-1", "run-other")).toThrow(
      BrowserContextBindingError,
    );
    await expect(
      bindFreshRunContext(context as never, {
        caseId: "case-2",
        runId: "run-2",
      }),
    ).rejects.toBeInstanceOf(BrowserContextBindingError);

    await session.close();
    expect(session.selectedSlot).toBeNull();
    expect(context.clearCookies).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
  });

  it("persists sanitized selected appointment metadata for recovery and timeline consumers", async () => {
    const context = fakeContext();
    const session = await bindFreshRunContext(context as never, {
      caseId: "case-metadata",
      runId: "run-metadata",
    });
    const selection = {
      date: "2026-10-06",
      time: "10:00",
      preferenceTier: AppointmentPreferenceTier.IDEAL_DATE_IDEAL_TIME,
      idealDate: true,
      idealTime: true,
      slotId: "HUECO1",
    } as const;

    session.rememberSelectedAppointment(selection);

    expect(session.selectedAppointment).toEqual(selection);
    await session.close();
    expect(session.selectedAppointment).toBeNull();
  });

  it("rejects a context that already contains pages because it may carry run state", async () => {
    const context = fakeContext();
    context.pages.mockReturnValue([{ id: "existing" }] as never);

    await expect(
      bindFreshRunContext(context as never, {
        caseId: "case-1",
        runId: "run-1",
      }),
    ).rejects.toThrow(/fresh/i);
  });

  it("explicitly adopts one empty about:blank page without creating another", async () => {
    const context = fakeContext();
    const page = { url: vi.fn(() => "about:blank") };
    context.pages.mockReturnValue([page] as never);

    const session = await bindFreshRunContextWithBlankPage(
      context as never,
      { caseId: "case-blank", runId: "run-blank" },
      page as never,
    );

    expect(await session.page()).toBe(page);
    expect(context.newPage).not.toHaveBeenCalled();
    await session.close();
  });

  it("adopts one preloaded public entry with state limited to that site", async () => {
    const context = fakeContext();
    const page = { url: vi.fn(() => "https://entry.example.test/start") };
    context.pages.mockReturnValue([page] as never);
    context.storageState.mockResolvedValue({
      cookies: [{ domain: ".example.test", name: "session", value: "opaque" }],
      origins: [{ origin: "https://entry.example.test", localStorage: [] }],
    } as never);

    const session = await bindPreloadedRunContext(
      context as never,
      { caseId: "case-preloaded", runId: "run-preloaded" },
      page as never,
      "https://entry.example.test/start",
    );

    expect(await session.page()).toBe(page);
    expect(context.newPage).not.toHaveBeenCalled();
    await session.close();
  });

  it("rejects foreign state on a preloaded public entry", async () => {
    const context = fakeContext();
    const page = { url: vi.fn(() => "https://entry.example.test/start") };
    context.pages.mockReturnValue([page] as never);
    context.storageState.mockResolvedValue({
      cookies: [{ domain: "foreign.test", name: "session", value: "opaque" }],
      origins: [],
    } as never);

    await expect(bindPreloadedRunContext(
      context as never,
      { caseId: "case-preloaded", runId: "run-preloaded" },
      page as never,
      "https://entry.example.test/start",
    )).rejects.toThrow(/only for its expected public entry/i);
  });

  it("rejects cookies or origin storage inherited from another run", async () => {
    const context = fakeContext();
    context.storageState.mockResolvedValue({
      cookies: [{ name: "session", value: "old" }],
      origins: [],
    } as never);

    await expect(
      bindFreshRunContext(context as never, {
        caseId: "case-1",
        runId: "run-1",
      }),
    ).rejects.toThrow(/without cookies or origin storage/i);
  });

  it("binds a persistent about:blank page with existing site state and preserves it on close", async () => {
    const context = fakeContext();
    const page = { url: vi.fn(() => "about:blank") };
    context.pages.mockReturnValue([page] as never);
    context.storageState.mockResolvedValue({
      cookies: [{ domain: ".example.test", name: "session", value: "opaque" }],
      origins: [{ origin: "https://example.test", localStorage: [] }],
    } as never);

    const session = await bindPersistentRunContextWithBlankPage(
      context as never,
      { caseId: "case-persistent", runId: "run-persistent" },
      page as never,
    );

    expect(await session.page()).toBe(page);
    await Promise.all([session.close(), session.close()]);
    expect(context.clearCookies).not.toHaveBeenCalled();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("parks a new about:blank page before closing the last run page", async () => {
    let disconnected = false;
    const pageCounts: number[] = [];
    const pages: Array<{ url: () => string; close: () => Promise<void> }> = [];
    const firstPage = {
      url: vi.fn(() => "about:blank"),
      close: vi.fn(async () => {
        const index = pages.indexOf(firstPage);
        if (index >= 0) pages.splice(index, 1);
        if (pages.length === 0) disconnected = true;
      }),
    };
    const dockPage = {
      url: vi.fn(() => "about:blank"),
      close: vi.fn(async () => {
        const index = pages.indexOf(dockPage);
        if (index >= 0) pages.splice(index, 1);
        if (pages.length === 0) disconnected = true;
      }),
    };
    pages.push(firstPage);
    const context = fakeContext();
    context.pages.mockImplementation((() => {
      if (disconnected) throw new Error("CONTEXT_DISCONNECTED");
      pageCounts.push(pages.length);
      return pages;
    }) as never);
    context.newPage.mockImplementation(async () => {
      pages.push(dockPage);
      return dockPage as never;
    });

    const first = await bindPersistentRunContextWithBlankPage(
      context as never,
      { caseId: "case-a", runId: "run-a" },
      firstPage as never,
    );
    await expect(first.resetForReuse()).resolves.toBeUndefined();

    expect(pageCounts.every((count) => count >= 1)).toBe(true);
    expect(pages).toEqual([dockPage]);
    expect(firstPage.close).toHaveBeenCalledOnce();
    expect(dockPage.close).not.toHaveBeenCalled();
    expect(context.clearCookies).not.toHaveBeenCalled();
    expect(context.storageState).not.toHaveBeenCalled();
    expect(context.close).not.toHaveBeenCalled();
  });

  it("does not let a reset run close a newer binding in the same context", async () => {
    const pages: Array<{ url: () => string; close: () => Promise<void> }> = [];
    const firstPage = {
      url: vi.fn(() => "about:blank"),
      close: vi.fn(async () => {
        const index = pages.indexOf(firstPage);
        if (index >= 0) pages.splice(index, 1);
      }),
    };
    const dockPage = {
      url: vi.fn(() => "about:blank"),
      close: vi.fn(async () => {
        const index = pages.indexOf(dockPage);
        if (index >= 0) pages.splice(index, 1);
      }),
    };
    pages.push(firstPage);
    const context = fakeContext();
    context.pages.mockImplementation((() => pages) as never);
    context.newPage.mockImplementation(async () => {
      pages.push(dockPage);
      return dockPage as never;
    });

    const first = await bindPersistentRunContextWithBlankPage(
      context as never,
      { caseId: "case-stale-a", runId: "run-stale-a" },
      firstPage as never,
    );
    await first.resetForReuse();
    const second = await bindPersistentRunContextWithBlankPage(
      context as never,
      { caseId: "case-stale-b", runId: "run-stale-b" },
      dockPage as never,
    );

    await first.close();
    expect(context.close).not.toHaveBeenCalled();
    expect(await second.page()).toBe(dockPage);

    await second.close();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("allows a persistent context close to be retried after the driver rejects", async () => {
    const context = fakeContext();
    const page = { url: vi.fn(() => "about:blank") };
    context.pages.mockReturnValue([page] as never);
    context.close.mockRejectedValueOnce(new Error("still connected")).mockResolvedValueOnce(undefined);
    const session = await bindPersistentRunContextWithBlankPage(
      context as never,
      { caseId: "case-retry", runId: "run-retry" },
      page as never,
    );

    await expect(session.close()).rejects.toThrow("still connected");
    await expect(session.close()).resolves.toBeUndefined();
    expect(context.close).toHaveBeenCalledTimes(2);
  });

  it("keeps a configured live context open for 500ms before closing it", async () => {
    vi.useFakeTimers();
    try {
      const context = fakeContext();
      const session = await bindFreshRunContext(
        context as never,
        { caseId: "case-delay", runId: "run-delay" },
        { closeDelayMs: LIVE_BROWSER_CLOSE_DELAY_MS },
      );

      const closing = session.close();
      await vi.advanceTimersByTimeAsync(LIVE_BROWSER_CLOSE_DELAY_MS - 1);
      expect(context.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(context.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
