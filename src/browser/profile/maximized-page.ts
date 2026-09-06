import type { Browser, BrowserContext, Page } from "playwright";

const maximizationTasks = new WeakMap<Page, Promise<void>>();
const headlessContexts = new WeakSet<BrowserContext>();

/** Headless contexts have no visible window to maximize, including on reuse. */
export function markHeadlessContext(context: BrowserContext): void {
  headlessContexts.add(context);
}

class BrowserWindowStateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BrowserWindowStateError";
  }
}

function ensurePageWindowMaximized(page: Page): Promise<void> {
  const existing = maximizationTasks.get(page);
  if (existing) return existing;
  const task = maximizeChromiumPageWindow(page);
  maximizationTasks.set(page, task);
  return task.catch((error: unknown) => {
    if (maximizationTasks.get(page) === task) {
      maximizationTasks.delete(page);
    }
    throw error;
  });
}

export async function createMaximizedPage(
  context: BrowserContext,
): Promise<Page> {
  const page = await context.newPage();
  try {
    await ensurePageWindowMaximized(page);
    return page;
  } catch (error) {
    await page.close().catch(() => undefined);
    throw error;
  }
}

export function maximizePageWindow(page: Page): Promise<void> {
  return ensurePageWindowMaximized(page);
}

export function installMaximizedPageWindows(context: BrowserContext): void {
  context.on("page", (page) => {
    void ensurePageWindowMaximized(page).catch(async () => {
      await page.close().catch(() => undefined);
    });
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
  if (headlessContexts.has(context)) return;
  if (typeof context.newCDPSession !== "function") return;
  const browser = context.browser();
  if (browser !== null && browser.browserType().name() !== "chromium") return;

  const session = await context.newCDPSession(page);
  try {
    const current = await session.send("Browser.getWindowForTarget");
    if (current.bounds.windowState === "maximized") return;
    if (
      current.bounds.windowState === "minimized" ||
      current.bounds.windowState === "fullscreen"
    ) {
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
    if (verified.bounds.windowState !== "maximized") {
      throw new BrowserWindowStateError(
        `browser window remained ${verified.bounds.windowState}`,
      );
    }
  } finally {
    await session.detach();
  }
}
