import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadLocalConfigurationSummary } from "../../src/cli/local-configuration-summary.js";

describe("本地配置安全摘要", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((directory) =>
        rm(directory, { force: true, recursive: true })
      ),
    );
  });

  it("只返回掩码后的统一设置和代理是否配置", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "cita-cli-"));
    directories.push(workspace);
    await writeFile(join(workspace, "proxies.local.txt"), "127.0.0.1:8080\n");

    const summary = await loadLocalConfigurationSummary(workspace);

    expect(summary.proxyConfigured).toBe(true);
    expect(summary.settings).toMatchObject({ runtime: { concurrentBrowsers: 1 }, profiles: { maxProfiles: 15 } });
  });

  it("摘要中的秘密始终掩码", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "cita-cli-"));
    directories.push(workspace);
    await writeFile(join(workspace, ".env"), "AUTOFICATIONS_USERNAME=user\nAUTOFICATIONS_API_KEY=private-secret\nDISCORD_NOTIFICATIONS_ENABLED=true\nDISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/123/private-webhook\n");
    const summary = await loadLocalConfigurationSummary(workspace);
    expect(JSON.stringify(summary)).not.toContain("private-secret");
    expect(JSON.stringify(summary)).not.toContain("private-webhook");
    expect(summary.settings).toMatchObject({ autoVerification: { username: "user", apiKey: "********" }, discordWebhook: "********" });
  });
});
