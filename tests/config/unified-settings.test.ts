import { mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

import {
  loadUnifiedSettings,
  maskUnifiedSettingsSummary,
  writeUnifiedSettings,
} from "../../src/config/unified-settings.js";
import {
  UNIFIED_SETTINGS_ANNOTATIONS,
  UNIFIED_SETTINGS_DEFINITIONS,
} from "../../src/config/unified-settings-definitions.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "unified-settings-"));
}

describe("unified settings schema v2", () => {
  it("defaults the no-slot cooldown to 30 seconds and persists custom values", async () => {
    const root = await workspace();
    const settings = await loadUnifiedSettings(root);
    expect(settings.runtime.noSlotsRetrySeconds).toBe(30);
    await writeUnifiedSettings(root, { ...settings, runtime: { ...settings.runtime, noSlotsRetrySeconds: 45 } });
    expect((await loadUnifiedSettings(root)).runtime.noSlotsRetrySeconds).toBe(45);
    for (const value of [0, -1, 86_401, 1.5, null, "30"]) {
      await expect(writeUnifiedSettings(root, {
        ...settings, runtime: { ...settings.runtime, noSlotsRetrySeconds: value },
      } as never)).rejects.toThrow("INVALID_UNIFIED_SETTINGS:runtime.noSlotsRetrySeconds");
    }
  });
  it("migrates missing headless to false and round-trips boolean choices", async () => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const path = join(root, "settings.local.json");
    const document = JSON.parse(await readFile(path, "utf8"));
    delete document.profiles.headless;
    await writeFile(path, JSON.stringify(document));
    expect((await loadUnifiedSettings(root)).profiles.headless).toBe(false);
    for (const headless of [true, false]) {
      const settings = await loadUnifiedSettings(root);
      await writeUnifiedSettings(root, { ...settings, profiles: { ...settings.profiles, headless } });
      expect((await loadUnifiedSettings(root)).profiles.headless).toBe(headless);
      expect(JSON.parse(await readFile(path, "utf8")).profiles.headless.value).toBe(headless);
    }
    const settings = await loadUnifiedSettings(root);
    await expect(writeUnifiedSettings(root, {
      ...settings, profiles: { ...settings.profiles, headless: "true" },
    } as never)).rejects.toThrow("INVALID_UNIFIED_SETTINGS:profiles.headless");
  });
  it("removes the obsolete startup interval from existing settings", async () => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const path = join(root, "settings.local.json");
    const document = JSON.parse(await readFile(path, "utf8"));
    document.runtime.attemptIntervalSeconds = { value: 15, annotation: "old" };
    await writeFile(path, JSON.stringify(document));
    const settings = await loadUnifiedSettings(root);
    expect(settings.runtime).not.toHaveProperty("attemptIntervalSeconds");
    expect(JSON.parse(await readFile(path, "utf8")).runtime).not.toHaveProperty("attemptIntervalSeconds");
  });

  it("creates annotated v2 defaults and returns a deeply immutable snapshot", async () => {
    const root = await workspace();
    const settings = await loadUnifiedSettings(root);

    expect(settings.schemaVersion).toBe(2);
    expect(settings.runtime).toEqual({
      noSlotsRetrySeconds: 30,
      concurrentBrowsers: 1,
      caseLimit: null,
    });
    expect(settings.network).toEqual({
      mode: "direct-then-proxy",
      routeCooldownSeconds: 300,
    });
    expect(settings.profiles).toEqual({
      headless: false,
      maxProfiles: 15,
      protectedIds: ["k1578wth"],
      browserSystems: ["windows"],
    });
    expect(Object.isFrozen(settings)).toBe(true);
    expect(Object.isFrozen(settings.runtime)).toBe(true);
    expect(Object.isFrozen(settings.profiles)).toBe(true);
    expect(Object.isFrozen(settings.profiles.protectedIds)).toBe(true);
    expect(Object.isFrozen(settings.profiles.browserSystems)).toBe(true);

    const document = JSON.parse(await readFile(join(root, "settings.local.json"), "utf8"));
    expect(document.schemaVersion).toBe(2);
    expect(document.runtime.caseLimit).toEqual({
      value: null,
      annotation: UNIFIED_SETTINGS_ANNOTATIONS.runtime.caseLimit,
    });
    expect(document.network).not.toHaveProperty("proxyType");
    expect(document.profiles).not.toHaveProperty("enabled");
    expect(document.profiles.protectedIds.value).toEqual(["k1578wth"]);
    expect(document.profiles.browserSystems.value).toEqual(["windows"]);
  });

  it("canonicalizes annotations during load and accepts caseLimit null", async () => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const document = JSON.parse(await readFile(join(root, "settings.local.json"), "utf8"));
    document.runtime.caseLimit = { value: null, annotation: "do something else" };
    await writeFile(join(root, "settings.local.json"), JSON.stringify(document));

    expect((await loadUnifiedSettings(root)).runtime.caseLimit).toBeNull();
    const rewritten = JSON.parse(await readFile(join(root, "settings.local.json"), "utf8"));
    expect(rewritten.runtime.caseLimit.annotation).toBe(
      UNIFIED_SETTINGS_ANNOTATIONS.runtime.caseLimit,
    );
  });

  it("upgrades an existing v1 document while preserving unrelated settings", async () => {
    const root = await workspace();
    const path = join(root, "settings.local.json");
    await writeFile(path, JSON.stringify({
      schemaVersion: 1,
      runtime: {
        concurrentBrowsers: { value: 4, annotation: "old" },
        caseLimit: { value: 9, annotation: "old" },
        attemptIntervalSeconds: { value: 27, annotation: "old" },
      },
      network: {
        mode: { value: "smart-proxy", annotation: "old" },
        proxyType: { value: "socks5", annotation: "old" },
        routeCooldownSeconds: { value: 840, annotation: "old" },
      },
      profiles: {
        enabled: { value: false, annotation: "old" },
        maxProfiles: { value: 12, annotation: "old" },
      },
      autoVerification: {
        username: { value: "v1-user", annotation: "old" },
        apiKey: { value: "v1-key", annotation: "old" },
      },
      discordWebhook: {
        value: "https://discord.com/api/webhooks/123/v1-token",
        annotation: "old",
      },
      debug: { value: true, annotation: "old" },
    }));

    await expect(loadUnifiedSettings(root)).resolves.toMatchObject({
      schemaVersion: 2,
      runtime: {
        concurrentBrowsers: 4,
        caseLimit: 9,
        },
      network: { mode: "smart-proxy", routeCooldownSeconds: 840 },
      profiles: { maxProfiles: 12, protectedIds: ["k1578wth"] },
      autoVerification: { username: "v1-user", apiKey: "v1-key" },
      discordWebhook: "https://discord.com/api/webhooks/123/v1-token",
      debug: true,
    });

    const migrated = JSON.parse(await readFile(path, "utf8"));
    expect(migrated.schemaVersion).toBe(2);
    expect(migrated.network).not.toHaveProperty("proxyType");
    expect(migrated.profiles).not.toHaveProperty("enabled");
    expect(migrated.profiles.protectedIds.value).toEqual(["k1578wth"]);
    expect(migrated.profiles.browserSystems.value).toEqual(["windows"]);
    expect(migrated.runtime.concurrentBrowsers.value).toBe(4);
    expect(migrated.network.routeCooldownSeconds.value).toBe(840);
    expect(migrated.autoVerification.apiKey.value).toBe("v1-key");
    expect(migrated.discordWebhook.value).toBe("https://discord.com/api/webhooks/123/v1-token");
    expect(migrated.debug.value).toBe(true);
  });

  it("preserves an old profile limit when it is above the default", async () => {
    const root = await workspace();
    await writeFile(join(root, "settings.local.json"), JSON.stringify({
      schemaVersion: 1,
      runtime: {
        concurrentBrowsers: { value: 1, annotation: "old" },
        caseLimit: { value: null, annotation: "old" },
        attemptIntervalSeconds: { value: 15, annotation: "old" },
      },
      network: {
        mode: { value: "direct-only", annotation: "old" },
        proxyType: { value: "http", annotation: "old" },
        routeCooldownSeconds: { value: 300, annotation: "old" },
      },
      profiles: {
        enabled: { value: true, annotation: "old" },
        maxProfiles: { value: 25, annotation: "old" },
      },
      autoVerification: {
        username: { value: "", annotation: "old" },
        apiKey: { value: "", annotation: "old" },
      },
      discordWebhook: { value: "", annotation: "old" },
      debug: { value: false, annotation: "old" },
    }));

    await expect(loadUnifiedSettings(root)).resolves.toMatchObject({
      profiles: { maxProfiles: 25, protectedIds: ["k1578wth"] },
    });
  });

  it.each([15, 30, 50])("accepts a per-deployment Profile limit of %s", async (maxProfiles) => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);

    await writeUnifiedSettings(root, {
      ...defaults,
      profiles: { ...defaults.profiles, maxProfiles },
    });

    await expect(loadUnifiedSettings(root)).resolves.toMatchObject({
      profiles: { maxProfiles },
    });
  });

  it("migrates a v2 settings file missing browserSystems and rewrites the new field", async () => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const path = join(root, "settings.local.json");
    const document = JSON.parse(await readFile(path, "utf8"));
    delete document.profiles.browserSystems;
    await writeFile(path, JSON.stringify(document));

    const settings = await loadUnifiedSettings(root);

    expect(settings.profiles.browserSystems).toEqual(["windows"]);
    const rewritten = JSON.parse(await readFile(path, "utf8"));
    expect(rewritten.profiles.browserSystems.value).toEqual(["windows"]);
  });

  it("accepts selected desktop systems in the unified settings snapshot", async () => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);

    await writeUnifiedSettings(root, {
      ...defaults,
      profiles: {
        ...defaults.profiles,
        browserSystems: ["windows", "macos", "linux"],
      },
    });

    await expect(loadUnifiedSettings(root)).resolves.toMatchObject({
      profiles: { browserSystems: ["windows", "macos", "linux"] },
    });
  });

  it.each([
    ["empty", []],
    ["null", null],
    ["mobile", ["android"]],
    ["mobile case", ["iOS"]],
    ["unknown", ["chromeos"]],
    ["duplicate", ["windows", "windows"]],
    ["non-string", ["windows", 42]],
  ])("rejects invalid browser systems: %s", async (_label, browserSystems) => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);

    await expect(writeUnifiedSettings(root, {
      ...defaults,
      profiles: {
        ...defaults.profiles,
        browserSystems,
      },
    } as never)).rejects.toThrow("INVALID_UNIFIED_SETTINGS:profiles.browserSystems");
  });

  it("keeps protected IDs out of the editable field catalog", () => {
    expect(UNIFIED_SETTINGS_DEFINITIONS.some(({ path }) => path === "profiles.protectedIds")).toBe(false);
  });

  it.each([
    ["profiles.maxProfiles", 0],
    ["profiles.maxProfiles", Number.MAX_SAFE_INTEGER + 1],
    ["profiles.maxProfiles", 15.5],
    ["runtime.concurrentBrowsers", 0],
    ["runtime.concurrentBrowsers", 11],
    ["runtime.caseLimit", 0],
    ["runtime.caseLimit", 101],
    ["network.routeCooldownSeconds", 59],
    ["network.routeCooldownSeconds", 86_401],
  ])("rejects an out-of-range %s without echoing its value", async (path, value) => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const document = JSON.parse(await readFile(join(root, "settings.local.json"), "utf8"));
    const [section, field] = path.split(".") as [string, string];
    document[section][field].value = value;
    await writeFile(join(root, "settings.local.json"), JSON.stringify(document));

    await expect(loadUnifiedSettings(root)).rejects.toThrow(path);
    await expect(loadUnifiedSettings(root)).rejects.not.toThrow(String(value));
  });

  it("accepts a validated protection list and preserves its order", async () => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);
    await writeUnifiedSettings(root, {
      ...defaults,
      profiles: {
        maxProfiles: 2,
        protectedIds: ["k1578wth", "custom-profile-2"],
      },
    });

    const settings = await loadUnifiedSettings(root);
    expect(settings.profiles).toEqual({
      headless: false,
      maxProfiles: 2,
      protectedIds: ["k1578wth", "custom-profile-2"],
      browserSystems: ["windows"],
    });
  });

  it.each([
    ["duplicate IDs", ["k1578wth", "k1578wth"]],
    ["blank ID", ["k1578wth", ""]],
    ["whitespace ID", ["k1578wth", "custom profile"]],
    ["non-string ID", ["k1578wth", 42]],
  ])("rejects an invalid protection list: %s", async (_label, protectedIds) => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);
    await expect(writeUnifiedSettings(root, {
      ...defaults,
      profiles: {
        ...defaults.profiles,
        protectedIds,
      },
    } as never)).rejects.toThrow("profiles.protectedIds");
  });

  it.each([
    ["network.proxyType", (document: any) => { document.network.proxyType = { value: "http", annotation: "legacy" }; }],
    ["profiles.enabled", (document: any) => { document.profiles.enabled = { value: true, annotation: "legacy" }; }],
    ["profiles.persistentProfiles", (document: any) => { document.profiles.persistentProfiles = { value: true, annotation: "legacy" }; }],
    ["profiles.maxPersistentProfiles", (document: any) => { document.profiles.maxPersistentProfiles = { value: 25, annotation: "legacy" }; }],
    ["profiles.onExitIpChange", (document: any) => { document.profiles.onExitIpChange = { value: "stop", annotation: "legacy" }; }],
  ])("rejects removed legacy switch %s", async (expectedPath, mutate) => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const document = JSON.parse(await readFile(join(root, "settings.local.json"), "utf8"));
    mutate(document);
    await writeFile(join(root, "settings.local.json"), JSON.stringify(document));

    await expect(loadUnifiedSettings(root)).rejects.toThrow(expectedPath.split(".").slice(0, 2).join("."));
  });

  it.each([
    ["root", (document: any) => { document.surprise = true; }, "surprise"],
    ["section", (document: any) => { document.runtime.surprise = { value: 1, annotation: "x" }; }, "runtime.surprise"],
    ["leaf", (document: any) => { document.runtime.caseLimit.surprise = true; }, "runtime.caseLimit.surprise"],
  ])("rejects unknown keys at the %s boundary", async (_boundary, mutate, expectedPath) => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const document = JSON.parse(await readFile(join(root, "settings.local.json"), "utf8"));
    mutate(document);
    await writeFile(join(root, "settings.local.json"), JSON.stringify(document));

    await expect(loadUnifiedSettings(root)).rejects.toThrow(expectedPath);
  });

  it("requires AutoVerification username and key as a pair", async () => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const document = JSON.parse(await readFile(join(root, "settings.local.json"), "utf8"));
    document.autoVerification.apiKey.value = "fixture-secret";
    await writeFile(join(root, "settings.local.json"), JSON.stringify(document));

    await expect(loadUnifiedSettings(root)).rejects.toThrow("autoVerification");
    await expect(loadUnifiedSettings(root)).rejects.not.toThrow("fixture-secret");
  });

  it("masks secrets in summaries", async () => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);
    await writeUnifiedSettings(root, {
      ...defaults,
      autoVerification: { username: "fixture-user", apiKey: "fixture-secret" },
      discordWebhook: "https://discord.com/api/webhooks/123/fixture-token",
    });

    const summary = JSON.stringify(maskUnifiedSettingsSummary(await loadUnifiedSettings(root)));
    expect(summary).not.toContain("fixture-secret");
    expect(summary).not.toContain("fixture-token");
    expect(summary).toContain("********");
  });

  it.each([
    "http://discord.com/api/webhooks/123/token",
    "https://example.com/api/webhooks/123/token",
    "https://discord.com/api/webhooks/123/token?wait=true",
    "https://user:pass@discord.com/api/webhooks/123/token",
  ])("rejects an unsafe Discord webhook without echoing it: %s", async (webhook) => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);
    await expect(writeUnifiedSettings(root, { ...defaults, discordWebhook: webhook }))
      .rejects.toThrow("discordWebhook");
    await expect(writeUnifiedSettings(root, { ...defaults, discordWebhook: webhook }))
      .rejects.not.toThrow(webhook);
  });

  it("writes atomically without leaving temporary files", async () => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);
    await writeUnifiedSettings(root, { ...defaults, debug: true });
    await expect((await import("node:fs/promises")).readdir(root)).resolves.toEqual([
      "settings.local.json",
    ]);
    expect((await loadUnifiedSettings(root)).debug).toBe(true);
  });

  it("restores the old settings if Windows replacement fails after backup", async () => {
    const root = await workspace();
    const defaults = await loadUnifiedSettings(root);
    const oldSource = await readFile(join(root, "settings.local.json"), "utf8");
    let injected = 0;
    await expect(writeUnifiedSettings(root, { ...defaults, debug: true }, {
      testFaultInjection(stage) {
        if (stage === "direct-replace") {
          const error = new Error("fixture direct failure") as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        }
        if (stage === "install-replacement" && injected++ === 0) {
          throw new Error("fixture install failure");
        }
      },
    })).rejects.toThrow("fixture install failure");

    expect(await readFile(join(root, "settings.local.json"), "utf8")).toBe(oldSource);
    expect((await (await import("node:fs/promises")).readdir(root))
      .filter((name) => /\.(?:tmp|bak)$/.test(name))).toEqual([]);
  });

  it("recovers the writer's unique validated backup after a process crash", async () => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const path = join(root, "settings.local.json");
    const oldSource = await readFile(path, "utf8");
    await rename(path, `${path}.123.11111111-1111-4111-8111-111111111111.bak`);
    await writeFile(`${path}.123.22222222-2222-4222-8222-222222222222.tmp`, "partial secret material");

    const recovered = await loadUnifiedSettings(root);
    expect(recovered.schemaVersion).toBe(2);
    expect(recovered.profiles.protectedIds).toEqual(["k1578wth"]);
    expect(await readFile(path, "utf8")).toBe(oldSource);
    expect(await (await import("node:fs/promises")).readdir(root)).toEqual([
      "settings.local.json",
    ]);
  });

  it.each(["multiple backups", "temporary file without backup", "multiple temporary files"])(
    "fails closed for ambiguous crash state: %s",
    async (state) => {
      const root = await workspace();
      const path = join(root, "settings.local.json");
      const fixtureRoot = await workspace();
      await loadUnifiedSettings(fixtureRoot);
      const valid = await readFile(join(fixtureRoot, "settings.local.json"), "utf8");
      if (state !== "temporary file without backup") {
        await writeFile(`${path}.123.11111111-1111-4111-8111-111111111111.bak`, valid);
      }
      if (state === "multiple backups") {
        await writeFile(`${path}.124.22222222-2222-4222-8222-222222222222.bak`, valid);
      } else {
        await writeFile(`${path}.123.33333333-3333-4333-8333-333333333333.tmp`, "partial");
        if (state === "multiple temporary files") {
          await writeFile(`${path}.124.44444444-4444-4444-8444-444444444444.tmp`, "partial");
        }
      }

      await expect(loadUnifiedSettings(root)).rejects.toThrow("AMBIGUOUS_UNIFIED_SETTINGS_RECOVERY");
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("cleans exact stale writer artifacts beside a valid main file without touching unknown files", async () => {
    const root = await workspace();
    await loadUnifiedSettings(root);
    const path = join(root, "settings.local.json");
    const backup = `${path}.123.11111111-1111-4111-8111-111111111111.bak`;
    const temporary = `${path}.123.22222222-2222-4222-8222-222222222222.tmp`;
    const unknown = `${path}.manual-copy.bak`;
    await writeFile(backup, "old fixture secret");
    await writeFile(temporary, "new fixture secret");
    await writeFile(unknown, "user-owned copy");

    await loadUnifiedSettings(root);
    const entries = await (await import("node:fs/promises")).readdir(root);
    expect(entries).toContain("settings.local.json");
    expect(entries).toContain("settings.local.json.manual-copy.bak");
    expect(entries).not.toContain(backup.slice(root.length + 1));
    expect(entries).not.toContain(temporary.slice(root.length + 1));
    expect(await readFile(unknown, "utf8")).toBe("user-owned copy");
  });

  it("ignores obsolete network.local.json values on first load", async () => {
    const root = await workspace();
    await writeFile(join(root, "network.local.json"), JSON.stringify({
      networkMode: "proxy-only",
      proxyType: "socks5",
      threads: 3,
      routeCooldownSeconds: 600,
      cycleDelaySeconds: 17,
      persistentProfiles: false,
      maxPersistentProfiles: 40,
      onExitIpChange: "stop",
    }));
    await writeFile(join(root, "debug.local.json"), JSON.stringify({ enabled: true }));

    const settings = await loadUnifiedSettings(root);
    expect(settings.schemaVersion).toBe(2);
    expect(settings.runtime).toEqual({
      noSlotsRetrySeconds: 30,
      concurrentBrowsers: 1,
      caseLimit: null,
    });
    expect(settings.network).toEqual({ mode: "direct-then-proxy", routeCooldownSeconds: 300 });
    expect(settings.profiles).toEqual({
      headless: false,
      maxProfiles: 15,
      protectedIds: ["k1578wth"],
      browserSystems: ["windows"],
    });
    expect(settings.debug).toBe(true);
  });
});
