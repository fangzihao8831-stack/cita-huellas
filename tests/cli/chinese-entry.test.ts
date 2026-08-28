import { describe, expect, it, vi } from "vitest";

import {
  runChineseCli,
  type ChineseCliDependencies,
} from "../../src/cli/chinese-entry.js";

function cliFixture(answers: readonly string[], summary: unknown = {}) {
  const pending = [...answers];
  const output: string[] = [];
  const execute = vi.fn<ChineseCliDependencies["execute"]>(
    async () => undefined,
  );
  const dependencies: ChineseCliDependencies = {
    ask: vi.fn(async () => pending.shift() ?? "0"),
    write: (message) => output.push(message),
    execute,
    loadConfigurationSummary: vi.fn(async () => summary),
  };
  return { dependencies, execute, output };
}

describe("中文统一入口", () => {
  it("shows one cancellation entry and no preparation entry", async () => {
    const fixture = cliFixture(["0"]);

    await runChineseCli(fixture.dependencies);

    const rendered = fixture.output.join("\n");
    expect(rendered).toContain("4. 取消预约");
    expect(rendered).not.toContain(["准备", "取消"].join(""));
    expect(rendered).not.toContain("5. 最终取消");
  });

  it.each([
    ["2", "status:live"],
  ])("把主菜单选项 %s 路由到现有命令 %s", async (choice, command) => {
    const fixture = cliFixture([choice, "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(command);
  });

  it("开始运行可选择完成整个流程，保持普通 start 不变", async () => {
    const fixture = cliFixture(["1", "1", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(
      "start",
      undefined,
      {
        CITA_RUN_UNTIL: "",
      },
    );
  });

  it.each([
    ["2", "OPTIONS"],
    ["3", "SLOT"],
    ["4", "VERIFICATION"],
    ["5", "VERIFICATION_FILLED"],
    ["6", "REVIEW"],
  ] as const)(
    "运行到中文选项 %s 时启动同一个 start，并选择停止点 %s",
    async (choice, checkpoint) => {
      const fixture = cliFixture(["1", choice, "0"]);

      await runChineseCli(fixture.dependencies);

      expect(fixture.execute).toHaveBeenCalledWith(
        "start",
        undefined,
        {
          CITA_RUN_UNTIL: checkpoint,
        },
      );
      expect(
        fixture.execute.mock.calls.flatMap(([, arguments_]) => arguments_ ?? []),
      ).not.toContain(expect.stringContaining("--"));
    },
  );

  it("开始菜单不再临时询问 caseLimit，使用集中设置中的持久值", async () => {
    const fixture = cliFixture(["1", "1", "0"]);
    await runChineseCli(fixture.dependencies);
    expect(fixture.output.join("\n")).not.toContain("本次处理数量");
    expect(fixture.execute).toHaveBeenCalledWith("start", undefined, { CITA_RUN_UNTIL: "" });
  });

  it("运行终点不接受菜单外的值", async () => {
    const fixture = cliFixture(["1", "9", "0", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).not.toHaveBeenCalled();
    expect(fixture.output.join("\n")).toContain("请输入 0 到 6");
  });

  it("退出时不执行任何现有命令", async () => {
    const fixture = cliFixture(["0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).not.toHaveBeenCalled();
    expect(fixture.output.join("\n")).toContain("已退出");
  });

  it("集中设置不再暴露旧的验证码独立开关", async () => {
    const fixture = cliFixture(["3", "0", "0"]);
    await runChineseCli(fixture.dependencies);
    const rendered = fixture.output.join("\n");
    expect(rendered).toContain("=== Debug ===");
    expect(rendered).not.toContain("开启验证码临时保存");
  });

  it("取消预约必须输入精确确认短语后直接执行", async () => {
    const rejected = cliFixture(["4", "TEST-LOCATOR", "", "取消", "0"]);
    await runChineseCli(rejected.dependencies);
    expect(rejected.execute).not.toHaveBeenCalledWith("cancel:execute");

    const confirmed = cliFixture(["4", "TEST-LOCATOR", "applicant-a", "确认取消", "0"]);
    await runChineseCli(confirmed.dependencies);
    expect(confirmed.execute).toHaveBeenCalledWith(
      "cancel:execute",
      undefined,
      {
        CITA_CANCELLATION_LOCATOR: "TEST-LOCATOR",
        CITA_CANCELLATION_APPLICANT_ID: "applicant-a",
      },
    );
  });

  it("取消执行失败后仍可从同一入口重新明确确认", async () => {
    const fixture = cliFixture([
      "4", "TEST-LOCATOR", "", "确认取消",
      "4", "TEST-LOCATOR", "", "确认取消",
      "0",
    ]);
    let attempts = 0;
    fixture.execute.mockImplementation(async (command) => {
      if (command === "cancel:execute" && attempts++ === 0) {
        throw new Error("cancellation execution failed");
      }
    });

    await runChineseCli(fixture.dependencies);

    expect(
      fixture.execute.mock.calls.filter(([command]) =>
        command === "cancel:execute"
      ),
    ).toHaveLength(2);
  });

  it("设置摘要只显示安全字段并隐藏敏感值", async () => {
    const fixture = cliFixture(["3", "0", "0"], {
      proxyConfigured: true,
      settings: {
        network: { mode: "smart-auto" }, profiles: { enabled: true, maxProfiles: 25 },
        autoVerification: { username: "", apiKey: "********" }, discordWebhook: "********", debug: false,
      },
      applicantDocument: "X1234567Z",
      applicantContact: "+34 600 123 456",
      webhookUrl: "https://discord.example/api/webhooks/123/secret",
    });

    await runChineseCli(fixture.dependencies);

    const rendered = fixture.output.join("\n");
    expect(rendered).toContain("smart-auto");
    expect(rendered).toContain("当前：25");
    expect(rendered).not.toContain("X1234567Z");
    expect(rendered).not.toContain("+34 600 123 456");
    expect(rendered).not.toContain("secret");
    expect(rendered).not.toContain("webhook");
  });

  it("现有命令报错时不回显可能包含敏感信息的错误内容", async () => {
    const fixture = cliFixture(["2", "0"]);
    fixture.execute.mockRejectedValueOnce(
      new Error("X1234567Z +34 600 123 456 https://example.test/private-token"),
    );

    await runChineseCli(fixture.dependencies);

    const rendered = fixture.output.join("\n");
    expect(rendered).toContain("命令执行失败");
    expect(rendered).not.toContain("X1234567Z");
    expect(rendered).not.toContain("+34 600 123 456");
    expect(rendered).not.toContain("private-token");
  });
});
