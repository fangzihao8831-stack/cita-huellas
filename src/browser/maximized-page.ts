import type { Browser, BrowserContext, Page } from "playwright";

const maximizationTasks = new WeakMap<Page, Promise<void>>();

export class BrowserWindowStateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BrowserWindowStateError";
  }
}

export function ensurePageWindowMaximized(page: Page): Promise<void> {
  const existing = maximizationTasks.get(page);
  if (existing) return existing;
  const task = maximizeChromiumPageWindow(page);
  maximizationTasks.set(page, task);
  return task;
}

export async function createMaximizedPage(
  context: BrowserContext,
): Promise<Page> {
  const page = await context.newPage();
  await ensurePageWindowMaximized(page);
  return page;
}

export function installMaximizedPageWindows(context: BrowserContext): void {
  context.on("page", (page) => {
    void ensurePageWindowMaximized(page).catch(() => undefined);
  });
}

export async function maximizeExistingBrowserPages(
  browser: Browser,
): Promise<void> {
  await Promise.all(
    browser.contexts().flatMap((context) =>
      context.pages().map((page) => ensurePageWindowMaximized(page))
    ),
  );
}

async function maximizeChromiumPageWindow(page: Page): Promise<void> {
  if (typeof page.context !== "function") return;
  const context = page.context();
  if (typeof context.newCDPSession !== "function") return;
  const browser = context.browser();
  if (browser === null || browser.browserType().name() !== "chromium") return;

  const session = await context.newCDPSession(page);
  try {
    const current = await session.send("Browser.getWindowForTarget");
    if (
      current.bounds.windowState === "maximized" ||
      current.bounds.windowState === "fullscreen"
    ) return;
    if (current.bounds.windowState === "minimized") {
      await session.send("Browser.setWindowBounds", {
        windowId: current.windowId,
        bounds: { windowState: "normal" },
      });
    }
    await session.send("Browser.setWindowBounds", {
      windowId: current.windowId,
      bounds: { windowState: "maximized" },
    });
    const verified = await session.send("Browser.getWindowForTarget");
    if (
      verified.bounds.windowState !== "maximized" &&
      verified.bounds.windowState !== "fullscreen"
    ) {
      throw new BrowserWindowStateError(
        `browser window remained ${verified.bounds.windowState}`,
      );
    }
  } finally {
    await session.detach();
  }
}
