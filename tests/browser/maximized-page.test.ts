import { describe, expect, it, vi } from "vitest";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright";

import {
  createMaximizedPage,
  installMaximizedPageWindows,
  maximizeExistingBrowserPages,
  markHeadlessContext,
} from "../../src/browser/profile/maximized-page.js";

describe("maximized page failure handling", () => {
  it("skips window commands for new and reused headless pages", async () => {
    const newCDPSession = vi.fn(async () => { throw new Error("no visible window"); });
    const context = { newCDPSession, newPage: async () => page } as unknown as BrowserContext;
    const page = { context: () => context } as Page;
    markHeadlessContext(context);
    expect(await createMaximizedPage(context)).toBe(page);
    expect(await createMaximizedPage(context)).toBe(page);
    expect(newCDPSession).not.toHaveBeenCalled();
  });
  it("closes a newly created page when maximization fails", async () => {
    const close = vi.fn(async () => undefined);
    const browser = {
      browserType: () => ({ name: () => "chromium" }),
    } as Browser;
    const context = {
      browser: () => browser,
      newCDPSession: async () => {
        throw new Error("transient CDP failure");
      },
    } as unknown as BrowserContext;
    const page = {
      close,
      context: () => context,
    } as unknown as Page;
    Object.assign(context, { newPage: async () => page });

    await expect(createMaximizedPage(context)).rejects.toThrow(
      "transient CDP failure",
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it("retries maximization after a transient failure on the same page", async () => {
    let attempts = 0;
    const session = {
      detach: async () => undefined,
      send: async (method: string) => {
        if (method === "Browser.getWindowForTarget") {
          return attempts === 2
            ? { windowId: 1, bounds: { windowState: "maximized" } }
            : { windowId: 1, bounds: { windowState: "normal" } };
        }
        return {};
      },
    } as unknown as CDPSession;
    const browser = {
      browserType: () => ({ name: () => "chromium" }),
      contexts: () => [context],
    } as unknown as Browser;
    const context = {
      browser: () => browser,
      pages: () => [page],
      newCDPSession: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient CDP failure");
        return session;
      },
    } as unknown as BrowserContext;
    const page = { context: () => context } as unknown as Page;

    await expect(maximizeExistingBrowserPages(browser)).rejects.toThrow(
      "transient CDP failure",
    );
    await expect(maximizeExistingBrowserPages(browser)).resolves.toBeUndefined();
  });

  it("closes an event-created page when maximization fails", async () => {
    let pageHandler: ((page: Page) => void) | undefined;
    const browser = {
      browserType: () => ({ name: () => "chromium" }),
    } as Browser;
    const context = {
      browser: () => browser,
      newCDPSession: async () => {
        throw new Error("transient CDP failure");
      },
      on: (_event: "page", handler: (page: Page) => void) => {
        pageHandler = handler;
        return context;
      },
    } as unknown as BrowserContext;
    const close = vi.fn(async () => undefined);
    const page = { close, context: () => context } as unknown as Page;

    installMaximizedPageWindows(context);
    pageHandler?.(page);

    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });
});
