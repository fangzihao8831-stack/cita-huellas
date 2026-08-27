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

  it("只返回网络、持久档案和验证码状态，不带代理地址或任意敏感字段", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "cita-cli-"));
    directories.push(workspace);
    await writeFile(
      join(workspace, "network.local.json"),
      JSON.stringify({
        networkMode: "smart-auto",
        proxyFile: "proxies.local.txt",
        persistentProfiles: true,
        maxPersistentProfiles: 25,
        onExitIpChange: "switch-profile",
        applicantDocument: "X1234567Z",
        webhookUrl: "https://example.test/private-token",
      }),
    );
    await writeFile(
      join(workspace, "verification.local.json"),
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        directory: "reports/private-contact-name",
      }),
    );

    const summary = await loadLocalConfigurationSummary(workspace);

    expect(summary).toEqual({
      networkMode: "SMART_AUTO",
      proxyConfigured: true,
      persistentProfiles: true,
      maxPersistentProfiles: 25,
      onExitIpChange: "switch-profile",
      verificationStorageEnabled: true,
    });
    expect(JSON.stringify(summary)).not.toContain("X1234567Z");
    expect(JSON.stringify(summary)).not.toContain("private-token");
    expect(JSON.stringify(summary)).not.toContain("private-contact-name");
  });

  it("对无效持久档案字段安全降级", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "cita-cli-"));
    directories.push(workspace);
    await writeFile(
      join(workspace, "network.local.json"),
      JSON.stringify({
        persistentProfiles: "true",
        maxPersistentProfiles: 1_001,
        onExitIpChange: "continue",
      }),
    );

    await expect(loadLocalConfigurationSummary(workspace)).resolves.toMatchObject({
      persistentProfiles: null,
      maxPersistentProfiles: null,
      onExitIpChange: null,
    });
  });
});
