import { describe, expect, it, vi } from "vitest";
import { runChineseCli, type ChineseCliDependencies } from "../../src/cli/chinese-entry.js";
import { UNIFIED_SETTINGS_DEFINITIONS } from "../../src/config/unified-settings-definitions.js";

describe("统一设置菜单", () => {
  it("从统一字段目录显示分类、当前值、默认值和中文说明，并掩码秘密", async () => {
    const output: string[] = [];
    const execute = vi.fn(async () => undefined);
    const answers = ["3", "0", "0"];
    const dependencies: ChineseCliDependencies = {
      ask: async () => answers.shift() ?? "0", write: (line) => output.push(line), execute,
      loadConfigurationSummary: async () => ({ settings: { runtime: { concurrentBrowsers: 3 }, autoVerification: { apiKey: "********" }, discordWebhook: "********" } }),
    };
    await runChineseCli(dependencies);
    const rendered = output.join("\n");
    for (const field of UNIFIED_SETTINGS_DEFINITIONS) expect(rendered).toContain(field.annotation);
    expect(rendered).toContain("=== 运行 ===");
    expect(rendered).toContain("当前：3；默认：1");
    expect(rendered).not.toContain("private-secret");
    expect(rendered).not.toContain("浏览器启动间隔");
  });

  it.each([
    ["2", "null", "runtime.caseLimit"],
    ["1", "4", "runtime.concurrentBrowsers"],
    ["3", "proxy-only", "network.mode"],
    ["5", "15", "profiles.maxProfiles"],
    ["6", "windows,macos", "profiles.browserSystems"],
  ])("校验并提交字段 %s 的值 %s", async (field, value, path) => {
    const answers = ["3", field, value, "0", "0"];
    const execute = vi.fn(async () => undefined);
    await runChineseCli({ ask: async () => answers.shift() ?? "0", write: () => undefined, execute, loadConfigurationSummary: async () => ({ settings: {} }) });
    expect(execute).toHaveBeenCalledWith("network:setup", [`--set=${path}`, `--value=${value}`]);
  });

  it("无效值留在输入循环，且错误不回显秘密", async () => {
    const output: string[] = [];
    const answers = ["3", "1", "not-a-secret-value", "2", "0", "0"];
    const execute = vi.fn(async () => undefined);
    await runChineseCli({ ask: async () => answers.shift() ?? "0", write: (line) => output.push(line), execute, loadConfigurationSummary: async () => ({ settings: {} }) });
    expect(execute).toHaveBeenCalledWith("network:setup", ["--set=runtime.concurrentBrowsers", "--value=2"]);
    expect(output.join("\n")).not.toContain("not-a-secret-value");
  });

  it("AutoVerification 用户名和 API Key 一次原子提交，避免半套凭据", async () => {
    const answers = ["3", "8", "user", "api-secret", "0", "0"];
    const execute = vi.fn(async () => undefined);
    await runChineseCli({ ask: async () => answers.shift() ?? "0", write: () => undefined, execute, loadConfigurationSummary: async () => ({ settings: {} }) });
    expect(execute).toHaveBeenCalledWith("network:setup", [
      "--set=autoVerification.username", "--value=user",
      "--set=autoVerification.apiKey", "--value-env=CITA_SETTINGS_SECRET",
    ], { CITA_SETTINGS_SECRET: "api-secret" });
  });
});
