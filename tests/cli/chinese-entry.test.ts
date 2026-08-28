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
    const fixture = cliFixture(["1", "1", "1", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(
      "start",
      undefined,
      {
        CITA_RUN_UNTIL: "",
        CITA_CASE_LIMIT: "",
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
      const fixture = cliFixture(["1", choice, "1", "0"]);

      await runChineseCli(fixture.dependencies);

      expect(fixture.execute).toHaveBeenCalledWith(
        "start",
        undefined,
        {
          CITA_RUN_UNTIL: checkpoint,
          CITA_CASE_LIMIT: "",
        },
      );
      expect(
        fixture.execute.mock.calls.flatMap(([, arguments_]) => arguments_ ?? []),
      ).not.toContain(expect.stringContaining("--"));
    },
  );

  it("开始运行可选择只执行一个任务，且不暴露命令行参数", async () => {
    const fixture = cliFixture(["1", "1", "2", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(
      "start",
      undefined,
      {
        CITA_RUN_UNTIL: "",
        CITA_CASE_LIMIT: "1",
      },
    );
  });

  it("开始运行可输入本次任务上限", async () => {
    const fixture = cliFixture(["1", "1", "3", "7", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(
      "start",
      undefined,
      {
        CITA_RUN_UNTIL: "",
        CITA_CASE_LIMIT: "7",
      },
    );
  });

  it("sets both start controls for a checkpoint plus a case limit", async () => {
    const fixture = cliFixture(["1", "5", "3", "7", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(
      "start",
      undefined,
      {
        CITA_RUN_UNTIL: "VERIFICATION_FILLED",
        CITA_CASE_LIMIT: "7",
      },
    );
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

  it.each([
    ["2", "debug:on"],
    ["3", "debug:off"],
    ["4", "debug:status"],
  ])("从集中设置选项 %s 路由到 %s", async (choice, command) => {
    const fixture = cliFixture(["3", choice, "5", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(command);
  });

  it("集中设置只说明统一 Debug 模式，不再声称可单独保存验证码", async () => {
    const fixture = cliFixture(["3", "5", "0"]);

    await runChineseCli(fixture.dependencies);

    const rendered = fixture.output.join("\n");
    expect(rendered).toContain("开启 Debug 模式");
    expect(rendered).toContain("查看 Debug 模式状态");
    expect(rendered).not.toContain("开启验证码临时保存");
    expect(rendered).not.toContain("关闭验证码临时保存");
  });

  it("用中文网络菜单保存网络与持久档案策略，不启动子命令交互", async () => {
    const fixture = cliFixture(["3", "1", "1", "2", "1", "25", "1", "5", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(
      "network:setup",
      [
        "--mode=smart-auto",
        "--proxy-type=socks5",
        "--persistent-profiles=true",
        "--max-persistent-profiles=25",
        "--on-exit-ip-change=switch-profile",
      ],
    );
  });

  it("中文网络菜单可关闭持久档案并在出口 IP 变化时停止", async () => {
    const fixture = cliFixture(["3", "1", "3", "2", "1", "2", "5", "0"]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.execute).toHaveBeenCalledWith(
      "network:setup",
      [
        "--mode=direct-only",
        "--persistent-profiles=false",
        "--max-persistent-profiles=1",
        "--on-exit-ip-change=stop",
      ],
    );
    expect(fixture.output.join("\n")).toContain(
      "开启（按已验证的真实出口 IP 复用网站状态与 HTTP 缓存）",
    );
  });

  it("持久档案上限拒绝无效输入，直到输入 1 到 1000 的整数", async () => {
    const fixture = cliFixture([
      "3", "1", "3", "1", "0", "1001", "1.5", "invalid", "10", "1", "5", "0",
    ]);

    await runChineseCli(fixture.dependencies);

    expect(fixture.output.filter((message) =>
      message === "请输入 1 到 1000 的整数。"
    )).toHaveLength(4);
    expect(fixture.execute).toHaveBeenCalledWith(
      "network:setup",
      [
        "--mode=direct-only",
        "--persistent-profiles=true",
        "--max-persistent-profiles=10",
        "--on-exit-ip-change=switch-profile",
      ],
    );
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
    const fixture = cliFixture(["3", "5", "0"], {
      networkMode: "SMART_AUTO",
      proxyConfigured: true,
      persistentProfiles: true,
      maxPersistentProfiles: 25,
      onExitIpChange: "switch-profile",
      verificationStorageEnabled: false,
      applicantDocument: "X1234567Z",
      applicantContact: "+34 600 123 456",
      webhookUrl: "https://discord.example/api/webhooks/123/secret",
    });

    await runChineseCli(fixture.dependencies);

    const rendered = fixture.output.join("\n");
    expect(rendered).toContain("SMART_AUTO");
    expect(rendered).toContain("已配置");
    expect(rendered).toContain("持久档案：开启");
    expect(rendered).toContain("档案上限：25");
    expect(rendered).toContain("出口 IP 变化：切换档案");
    expect(rendered).toContain("验证码临时保存：关闭");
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
