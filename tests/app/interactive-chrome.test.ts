import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  launchInteractiveChrome,
  preparePrivateChromeProfile,
  resolveInteractiveChromeProxyArgument,
  resolveChromeExecutable,
} from "../../src/app/interactive-chrome.js";

describe("interactive Chrome proxy launch", () => {
  it("keeps direct and unauthenticated proxy routes on the same Chrome path", () => {
    expect(resolveInteractiveChromeProxyArgument(undefined)).toBeNull();
    expect(resolveInteractiveChromeProxyArgument({
      server: "http://127.0.0.1:30001",
    })).toBe("--proxy-server=http://127.0.0.1:30001");
  });

  it("requires authenticated upstream proxies to use the local bridge", () => {
    expect(() => resolveInteractiveChromeProxyArgument({
      server: "http://proxy.test:8080",
      username: "user",
      password: "secret",
    })).toThrow("LIVE_CHROME_PROXY_CREDENTIALS_UNEXPECTED");
  });
});

describe("interactive Chrome executable discovery", () => {
  it("applies stealth evasions after attaching Playwright over CDP", async () => {
    const browser = await launchInteractiveChrome({
      channel: "chrome",
      headless: false,
    });
    try {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const identity = await page.evaluate(() => ({
          webdriver: navigator.webdriver,
          languages: [...navigator.languages],
          plugins: navigator.plugins.length,
        }));
        expect(identity).toEqual({
          webdriver: false,
          languages: ["es-ES", "es"],
          plugins: expect.any(Number),
        });
        expect(identity.plugins).toBeGreaterThan(0);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });

  it("sets WebRTC IP handling inside each disposable Chrome profile", async () => {
    const profile = await mkdtemp(join(tmpdir(), "cita-live-chrome-"));
    try {
      await preparePrivateChromeProfile(profile);
      const preferences = JSON.parse(
        await readFile(join(profile, "Default", "Preferences"), "utf8"),
      );
      expect(preferences.webrtc).toEqual({
        ip_handling_policy: "disable_non_proxied_udp",
        multiple_routes_enabled: false,
        nonproxied_udp_enabled: false,
      });
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  it("does not leave a temporary profile when startup validation fails", async () => {
    const before = new Set(
      (await readdir(tmpdir())).filter((name) => name.startsWith("cita-live-chrome-")),
    );
    await expect(launchInteractiveChrome({
      channel: "chrome",
      headless: false,
    }, { preConnectDelayMs: -1 })).rejects.toThrow(
      "LIVE_CHROME_PRECONNECT_DELAY_INVALID",
    );
    const after = (await readdir(tmpdir()))
      .filter((name) => name.startsWith("cita-live-chrome-"));
    const leaked = after.filter((name) => !before.has(name));
    try {
      expect(leaked).toEqual([]);
    } finally {
      await Promise.all(leaked.map((name) =>
        rm(join(tmpdir(), name), { recursive: true, force: true })
      ));
    }
  });

  it("prefers an explicitly configured Chrome executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-chrome-explicit-"));
    try {
      const executable = join(root, "portable-chrome.exe");
      await writeFile(executable, "fixture");
      expect(resolveChromeExecutable({
        CITA_CHROME_EXECUTABLE: executable,
      }, "win32")).toBe(executable);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("handles copied Windows environment keys case-insensitively", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-program-files-"));
    try {
      const executable = join(
        root,
        "Google",
        "Chrome",
        "Application",
        "chrome.exe",
      );
      await mkdir(join(executable, ".."), { recursive: true });
      await writeFile(executable, "fixture");
      expect(resolveChromeExecutable({ ProgramFiles: root }, "win32")).toBe(
        executable,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the environment supplied by the live caller", async () => {
    const missing = join(tmpdir(), "missing-cita-chrome", "chrome.exe");
    await expect(launchInteractiveChrome({
      channel: "chrome",
      headless: false,
    }, {}, {
      CITA_CHROME_EXECUTABLE: missing,
    })).rejects.toThrow("LIVE_CHROME_EXECUTABLE_MISSING");
  });

  it("finds Chrome from PATH on Linux", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-chrome-path-"));
    try {
      const executable = join(root, "google-chrome");
      await writeFile(executable, "fixture");
      expect(resolveChromeExecutable({ PATH: root }, "linux")).toBe(executable);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds a user-installed Chrome on macOS", async () => {
    const home = await mkdtemp(join(tmpdir(), "cita-chrome-home-"));
    try {
      const executable = join(
        home,
        "Applications",
        "Google Chrome.app",
        "Contents",
        "MacOS",
        "Google Chrome",
      );
      await mkdir(join(executable, ".."), { recursive: true });
      await writeFile(executable, "fixture");
      expect(resolveChromeExecutable({ HOME: home }, "darwin")).toBe(executable);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
