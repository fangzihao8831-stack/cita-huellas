import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserContext } from "playwright";
import { chromium } from "playwright";

import {
  acquireReadyPersistentProfile,
  cleanPersistentProfileOffline,
  createLiveBrowserRuntimeOwner,
  launchPersistentLiveRunContext,
  replacePersistentProfileDirectory,
} from "../../src/browser/profile/persistent-live-context.js";

const temporaryDirectories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
  await Promise.all(servers.splice(0).map(async (server) => {
    server.close();
    await once(server, "close");
  }));
});

describe("persistent profile phase lifecycle", () => {
  it("cleans a maintenance slot offline, closes Chrome, retires, releases, then reacquires", async () => {
    const order: string[] = [];
    const maintenance = {
      phase: "maintenance" as const,
      profileId: "profile-maintenance",
      requiresReset: true as const,
      reason: "capacity-reduction" as const,
      resetUserDataDir: await temporaryDirectory(),
      completeRetirement: vi.fn(async () => { order.push("retire"); }),
      release: vi.fn(async () => { order.push("release-maintenance"); }),
    };
    const ready = {
      phase: "ready" as const,
      profileId: "profile-ready",
      requiresReset: false as const,
      userDataDir: await temporaryDirectory(),
      release: vi.fn(async () => { order.push("release-ready"); }),
    };
    const acquire = vi.fn()
      .mockResolvedValueOnce(maintenance)
      .mockResolvedValueOnce(ready);

    await expect(acquireReadyPersistentProfile(
      { exitAddress: "80.24.1.2", maxPersistentProfiles: 1, onExitIpChange: "switch-profile" },
      {
        acquire,
        cleanOffline: async () => { order.push("clean"); },
      },
    )).resolves.toBe(ready);

    expect(order).toEqual(["clean", "retire", "release-maintenance"]);
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it("closes an offline resetting context before marking the slot ready", async () => {
    const order: string[] = [];
    const ready = {
      phase: "ready" as const,
      profileId: "profile-ready",
      requiresReset: false as const,
      userDataDir: await temporaryDirectory(),
      release: vi.fn(async () => undefined),
    };
    const resetting = {
      phase: "resetting" as const,
      profileId: "profile-resetting",
      requiresReset: true as const,
      resetUserDataDir: await temporaryDirectory(),
      completeReset: vi.fn(async () => { order.push("complete"); return ready; }),
      release: vi.fn(async () => { order.push("release"); }),
    };

    await expect(acquireReadyPersistentProfile(
      { exitAddress: "80.24.1.2", maxPersistentProfiles: 1, onExitIpChange: "switch-profile" },
      {
        acquire: vi.fn(async () => resetting),
        cleanOffline: async () => { order.push("clean-and-close"); },
      },
    )).resolves.toBe(ready);
    expect(order).toEqual(["clean-and-close", "complete"]);
  });

  it("leaves resetting durable and performs zero navigation when cleanup fails", async () => {
    const resetting = {
      phase: "resetting" as const,
      profileId: "profile-resetting",
      requiresReset: true as const,
      resetUserDataDir: await temporaryDirectory(),
      completeReset: vi.fn(async () => { throw new Error("must not complete"); }),
      release: vi.fn(async () => undefined),
    };
    const goto = vi.fn();

    await expect(acquireReadyPersistentProfile(
      { exitAddress: "80.24.1.2", maxPersistentProfiles: 1, onExitIpChange: "switch-profile" },
      {
        acquire: vi.fn(async () => resetting),
        cleanOffline: async () => { throw new Error("cleanup failed"); },
      },
    )).rejects.toThrow("cleanup failed");
    expect(goto).not.toHaveBeenCalled();
    expect(resetting.completeReset).not.toHaveBeenCalled();
    expect(resetting.release).toHaveBeenCalledOnce();
  });

  it("rejects an unknown runtime phase instead of treating it as resetting", async () => {
    const release = vi.fn(async () => undefined);
    await expect(acquireReadyPersistentProfile(
      { exitAddress: "80.24.1.2", maxPersistentProfiles: 1, onExitIpChange: "switch-profile" },
      { acquire: vi.fn(async () => ({ phase: "unknown", release }) as never) },
    )).rejects.toThrow("PERSISTENT_PROFILE_PHASE_INVALID");
    expect(release).toHaveBeenCalledOnce();
  });
});

describe("offline profile cleanup", () => {
  it("uses CDP cleanup, origin clearing, service-worker unregister, and permissions without goto", async () => {
    const commands: Array<[string, unknown]> = [];
    const detach = vi.fn(async () => undefined);
    const clearPermissions = vi.fn(async () => undefined);
    const unregister = vi.fn(async () => true);
    const page = { goto: vi.fn() };
    const context = {
      pages: () => [page],
      newPage: vi.fn(async () => page),
      newCDPSession: vi.fn(async () => ({
        send: async (method: string, params?: unknown) => { commands.push([method, params]); },
        detach,
      })),
      serviceWorkers: () => [{ evaluate: unregister }],
      clearPermissions,
      close: vi.fn(async () => undefined),
    };

    await cleanPersistentProfileOffline("C:\\opaque-slot", {
      launchOffline: vi.fn(async () => context as never),
    });

    expect(commands.map(([method]) => method)).toEqual([
      "Network.clearBrowserCookies",
      "Network.clearBrowserCache",
      "Storage.clearDataForOrigin",
      "Storage.clearDataForOrigin",
    ]);
    expect(page.goto).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledOnce();
    expect(clearPermissions).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(detach).toHaveBeenCalledOnce();
  });

  it("moves retired data outside profiles without following an internal junction", async () => {
    const root = await temporaryDirectory();
    const profiles = join(root, "profiles");
    const slot = join(profiles, `slot-${"a".repeat(64)}`);
    const outside = join(root, "outside");
    await mkdir(slot, { recursive: true });
    await mkdir(outside);
    await writeFile(join(slot, "old.txt"), "old");
    await writeFile(join(outside, "marker.txt"), "outside");
    await symlink(outside, join(slot, "linked-outside"), "junction");

    await replacePersistentProfileDirectory(slot);

    await expect(readFile(join(outside, "marker.txt"), "utf8")).resolves.toBe("outside");
    await expect(readFile(join(slot, "old.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(profiles)).toEqual([basename(slot)]);
    expect((await readdir(root)).filter((name) => name.startsWith(".retired-slot-"))).toHaveLength(1);
    await replacePersistentProfileDirectory(slot);
    await expect(readFile(join(outside, "marker.txt"), "utf8")).resolves.toBe("outside");
    expect((await readdir(root)).filter((name) => name.startsWith(".retired-slot-"))).toHaveLength(1);
  });

  it("reaps more than the quarantine limit on every platform", async () => {
    const root = await temporaryDirectory();
    const profiles = join(root, "profiles");
    const slot = join(profiles, `slot-${"c".repeat(64)}`);
    await mkdir(slot, { recursive: true });
    for (let index = 0; index < 34; index += 1) {
      await writeFile(join(slot, `generation-${index}.txt`), "owned");
      await replacePersistentProfileDirectory(slot);
    }
    expect((await readdir(root)).filter((name) => name.startsWith(".retired-slot-"))).toHaveLength(1);
  });
});

describe("unified live runtime owner", () => {
  it("closes once in context, browser, lease, transport order", async () => {
    const order: string[] = [];
    const owner = createLiveBrowserRuntimeOwner({
      session: { close: async () => { order.push("session"); } } as never,
      closeBrowser: async () => { order.push("browser"); },
      profileLease: {
        userDataDir: "C:\\profiles\\ordered-close",
        release: async () => { order.push("lease"); },
      },
      transport: { close: async () => { order.push("transport"); } },
    });

    await Promise.all([owner.close(), owner.close(), owner.close()]);
    expect(order).toEqual(["session", "browser", "lease", "transport"]);
  });

  it("does not release the lease or route when context close fails and retries close", async () => {
    const order: string[] = [];
    let attempts = 0;
    const owner = createLiveBrowserRuntimeOwner({
      session: { close: async () => {
        order.push(`session-${++attempts}`);
        if (attempts === 1) throw new Error("still connected");
      } } as never,
      profileLease: {
        userDataDir: "C:\\profiles\\retry-close",
        release: async () => { order.push("lease"); },
      },
      transport: { close: async () => { order.push("transport"); } },
    });

    await expect(owner.close()).rejects.toThrow("still connected");
    expect(order).toEqual(["session-1"]);
    await expect(owner.close()).resolves.toBeUndefined();
    expect(order).toEqual(["session-1", "session-2", "lease", "transport"]);
  });

  it("forces a still-connected persistent browser closed before releasing its lease", async () => {
    const order: string[] = [];
    let connected = true;
    const browser = {
      isConnected: () => connected,
      close: async () => { order.push("force-browser"); connected = false; },
    };
    const owner = createLiveBrowserRuntimeOwner({
      session: {
        close: async () => { order.push("session"); },
        browserContext: { browser: () => browser },
      } as never,
      profileLease: {
        userDataDir: "C:\\profiles\\force-close",
        release: async () => { order.push("lease"); },
      },
      transport: { close: async () => { order.push("transport"); } },
    });

    await owner.close();
    expect(order).toEqual(["session", "force-browser", "lease", "transport"]);
  });

  it("releases after forced disconnect even when the first context close rejects", async () => {
    const order: string[] = [];
    let connected = true;
    let closeAttempts = 0;
    const browser = {
      isConnected: () => connected,
      close: async () => { order.push("force-browser"); connected = false; },
    };
    const owner = createLiveBrowserRuntimeOwner({
      session: {
        close: async () => {
          order.push(`session-${++closeAttempts}`);
          if (closeAttempts === 1) throw new Error("context close failed");
        },
        browserContext: { browser: () => browser },
      } as never,
      profileLease: {
        userDataDir: "C:\\profiles\\forced-disconnect",
        release: async () => { order.push("lease"); },
      },
      transport: { close: async () => { order.push("transport"); } },
    });
    await expect(owner.close()).resolves.toBeUndefined();
    expect(order).toEqual(["session-1", "force-browser", "lease", "transport"]);
    await expect(owner.close()).resolves.toBeUndefined();
    expect(order).toEqual(["session-1", "force-browser", "lease", "transport"]);
  });

  it("settles when forced browser close rejects after disconnecting", async () => {
    const order: string[] = [];
    let connected = true;
    const owner = createLiveBrowserRuntimeOwner({
      session: {
        close: async () => { order.push("session"); throw new Error("context close failed"); },
        browserContext: { browser: () => ({
          isConnected: () => connected,
          close: async () => {
            order.push("force-browser");
            connected = false;
            throw new Error("browser channel closed during close");
          },
        }) },
      } as never,
      profileLease: {
        userDataDir: "C:\\profiles\\reject-after-disconnect",
        release: async () => { order.push("lease"); },
      },
      transport: { close: async () => { order.push("transport"); } },
    });

    await expect(owner.close()).resolves.toBeUndefined();
    await expect(owner.close()).resolves.toBeUndefined();
    expect(order).toEqual(["session", "force-browser", "lease", "transport"]);
  });

  it("probes the exact profile after a handle-less rejected close before releasing", async () => {
    const order: string[] = [];
    const probes: string[] = [];
    const userDataDir = "C:\\profiles\\slot-exact";
    const confirmProfileDisconnected = vi.fn(async (candidate: string) => {
      probes.push(candidate);
      return probes.length > 1;
    });
    const owner = createLiveBrowserRuntimeOwner({
      session: {
        close: async () => { order.push("session"); throw new Error("context close failed"); },
        browserContext: { browser: () => null },
      } as never,
      profileLease: {
        userDataDir,
        release: async () => { order.push("lease"); },
      },
      transport: { close: async () => { order.push("transport"); } },
      confirmProfileDisconnected,
    });

    await expect(owner.close()).rejects.toThrow("PERSISTENT_BROWSER_CLEANUP_UNPROVEN");
    expect(order).toEqual(["session"]);
    await expect(owner.close()).resolves.toBeUndefined();
    expect(probes).toEqual([userDataDir, userDataDir]);
    expect(order).toEqual(["session", "session", "lease", "transport"]);
    await expect(owner.close()).resolves.toBeUndefined();
    expect(order).toEqual(["session", "session", "lease", "transport"]);
  });

  it("retries only the first unfinished close stage", async () => {
    const order: string[] = [];
    let transportAttempts = 0;
    const owner = createLiveBrowserRuntimeOwner({
      session: { close: async () => { order.push("session"); } } as never,
      closeBrowser: async () => { order.push("browser"); },
      transport: { close: async () => {
        order.push(`transport-${++transportAttempts}`);
        if (transportAttempts === 1) throw new Error("transport close failed");
      } },
    });

    await expect(owner.close()).rejects.toThrow("transport close failed");
    await expect(owner.close()).resolves.toBeUndefined();
    expect(order).toEqual(["session", "browser", "transport-1", "transport-2"]);
  });
});

describe("persistent Chromium integration", () => {
  it("rejects context-level identity and proxy overrides before launching a profile", async () => {
    const launch = vi.fn();
    await expect(launchPersistentLiveRunContext({
      userDataDir: await temporaryDirectory(),
      binding: { caseId: "case-override", runId: "run-override" },
      launchOptions: { headless: true, args: ["--no-proxy-server"] },
      contextOptions: { userAgent: "fake" },
      launchPersistentContext: launch,
    })).rejects.toThrow("LIVE_BROWSER_IDENTITY_OVERRIDE_FORBIDDEN");
    await expect(launchPersistentLiveRunContext({
      userDataDir: await temporaryDirectory(),
      binding: { caseId: "case-proxy", runId: "run-proxy" },
      launchOptions: { headless: true, args: ["--no-proxy-server"] },
      contextOptions: { proxy: { server: "http://unexpected.invalid:8080" } },
      launchPersistentContext: launch,
    })).rejects.toThrow("PERSISTENT_CONTEXT_PROXY_OVERRIDE_FORBIDDEN");
    expect(launch).not.toHaveBeenCalled();
  });

  it("reopens the same slot with cookies, origin state, and reusable HTTP cache", async () => {
    const directory = await temporaryDirectory();
    let assetRequests = 0;
    const server = createServer((request, response) => {
      if (request.url === "/asset") {
        assetRequests += 1;
        response.setHeader("cache-control", "public, max-age=3600");
        response.end("cached-body");
        return;
      }
      response.setHeader("content-type", "text/html");
      response.end("<!doctype html><html><body>profile</body></html>");
    });
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;

    const first = await launchPersistentLiveRunContext({
      userDataDir: directory,
      binding: { caseId: "case-first", runId: "run-first" },
      launchOptions: { headless: true, args: ["--no-proxy-server"] },
    });
    const firstPage = await first.page();
    await firstPage.goto(origin);
    await firstPage.evaluate(async () => {
      document.cookie = "persisted=yes; Max-Age=3600; SameSite=Lax";
      localStorage.setItem("persisted", "yes");
      await fetch("/asset");
    });
    await first.close();

    const second = await launchPersistentLiveRunContext({
      userDataDir: directory,
      binding: { caseId: "case-second", runId: "run-second" },
      launchOptions: { headless: true, args: ["--no-proxy-server"] },
    });
    try {
      const secondPage = await second.page();
      expect(secondPage.url()).toBe("about:blank");
      await secondPage.goto(origin);
      await expect(secondPage.evaluate(async () => {
        const body = await (await fetch("/asset")).text();
        return {
          cookie: document.cookie,
          storage: localStorage.getItem("persisted"),
          body,
        };
      })).resolves.toEqual({
        cookie: "persisted=yes",
        storage: "yes",
        body: "cached-body",
      });
      expect(assetRequests).toBe(1);
    } finally {
      await second.close();
    }
  }, 30_000);

  it("rejects an invalid HAR path before persistent Chromium can start", async () => {
    const directory = await temporaryDirectory();
    const profile = join(directory, "profile");
    const launch = vi.fn();
    await expect(launchPersistentLiveRunContext({
      userDataDir: directory,
      binding: { caseId: "case-har", runId: "run-har" },
      launchOptions: { headless: true },
      contextOptions: { recordHar: { path: directory } },
      launchPersistentContext: launch,
    })).rejects.toThrow("PERSISTENT_HAR_PATH_INVALID");
    expect(launch).not.toHaveBeenCalled();

    const context = await chromium.launchPersistentContext(profile, { headless: true });
    await context.close();
  });

  it("clears persistent cookies and disk cache in a real offline maintenance launch", async () => {
    const directory = await temporaryDirectory();
    let assetRequests = 0;
    const server = createServer((request, response) => {
      if (request.url === "/asset") {
        assetRequests += 1;
        response.setHeader("cache-control", "public, max-age=3600");
        response.end("asset");
        return;
      }
      response.end("<!doctype html><html><body>reset</body></html>");
    });
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;
    const first = await launchPersistentLiveRunContext({
      userDataDir: directory,
      binding: { caseId: "case-reset-first", runId: "run-reset-first" },
      launchOptions: { headless: true, args: ["--no-proxy-server"] },
    });
    const firstPage = await first.page();
    await firstPage.goto(origin);
    await firstPage.evaluate(async () => {
      document.cookie = "reset-me=yes; Max-Age=3600; SameSite=Lax";
      await fetch("/asset");
    });
    await first.close();

    await cleanPersistentProfileOffline(directory, {
      launchOffline: (userDataDir, options) =>
        chromium.launchPersistentContext(userDataDir, {
          ...options,
          headless: true,
        }),
    });

    const second = await launchPersistentLiveRunContext({
      userDataDir: directory,
      binding: { caseId: "case-reset-second", runId: "run-reset-second" },
      launchOptions: { headless: true, args: ["--no-proxy-server"] },
    });
    try {
      const secondPage = await second.page();
      await secondPage.goto(origin);
      await expect(secondPage.evaluate(async () => ({
        cookie: document.cookie,
        asset: await (await fetch("/asset")).text(),
      }))).resolves.toEqual({ cookie: "", asset: "asset" });
      expect(assetRequests).toBe(2);
    } finally {
      await second.close();
    }
  }, 30_000);

  it("reassigns a slot by replacing all browser data, including an arbitrary origin", async () => {
    const root = await temporaryDirectory();
    const slot = join(root, "profiles", `slot-${"b".repeat(64)}`);
    await mkdir(slot, { recursive: true });
    const server = createServer((request, response) => {
      if (request.url === "/sw.js") {
        response.setHeader("content-type", "application/javascript");
        response.end("self.addEventListener('fetch', () => {});");
        return;
      }
      response.end("<!doctype html><html><body>arbitrary</body></html>");
    });
    const origin = `http://127.0.0.1:${await listen(server)}`;
    const first = await launchPersistentLiveRunContext({
      userDataDir: slot,
      binding: { caseId: "case-old", runId: "run-old" },
      launchOptions: { headless: true, args: ["--no-proxy-server"] },
    });
    const firstPage = await first.page();
    await firstPage.goto(origin);
    await firstPage.evaluate(async () => {
      localStorage.setItem("old", "yes");
      await new Promise<void>((resolveDatabase, rejectDatabase) => {
        const request = indexedDB.open("old-db", 1);
        request.onsuccess = () => { request.result.close(); resolveDatabase(); };
        request.onerror = () => rejectDatabase(request.error);
      });
      await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
    });
    await first.close();

    const ready = {
      phase: "ready" as const,
      profileId: "new-profile",
      requiresReset: false as const,
      userDataDir: slot,
      release: vi.fn(async () => undefined),
    };
    const resetting = {
      phase: "resetting" as const,
      profileId: "new-profile",
      requiresReset: true as const,
      resetUserDataDir: slot,
      completeReset: vi.fn(async () => ready),
      release: vi.fn(async () => undefined),
    };
    await acquireReadyPersistentProfile(
      { exitAddress: "80.24.1.2", maxPersistentProfiles: 1, onExitIpChange: "switch-profile" },
      {
        acquire: vi.fn(async () => resetting),
        cleanupDependencies: {
          launchOffline: (userDataDir, options) => chromium.launchPersistentContext(
            userDataDir,
            { ...options, headless: true },
          ),
        },
      },
    );

    const second = await launchPersistentLiveRunContext({
      userDataDir: slot,
      binding: { caseId: "case-new", runId: "run-new" },
      launchOptions: { headless: true, args: ["--no-proxy-server"] },
    });
    try {
      const page = await second.page();
      await page.goto(origin);
      await expect(page.evaluate(async () => ({
        local: localStorage.getItem("old"),
        databases: (await indexedDB.databases()).map(({ name }) => name),
        workers: (await navigator.serviceWorker.getRegistrations()).length,
      }))).resolves.toEqual({ local: null, databases: [], workers: 0 });
    } finally {
      await second.close();
    }
  }, 30_000);
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cita-persistent-context-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("listen failed");
  return address.port;
}
