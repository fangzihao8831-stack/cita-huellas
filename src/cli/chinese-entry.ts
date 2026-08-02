export type ExistingCommand =
  | "start"
  | "status:live"
  | "network:setup"
  | "verification:on"
  | "verification:off"
  | "verification:status"
  | "cancel:execute";

export interface ChineseCliDependencies {
  readonly ask: (question: string) => Promise<string>;
  readonly write: (message: string) => void;
  readonly execute: (
    command: ExistingCommand,
    arguments_?: readonly string[],
    environment?: Readonly<Record<string, string>>,
  ) => Promise<void>;
  readonly loadConfigurationSummary: () => Promise<unknown>;
}

export async function runChineseCli(
  dependencies: ChineseCliDependencies,
): Promise<void> {
  while (true) {
    printMainMenu(dependencies.write);
    const choice = (await dependencies.ask("请选择（0-4）：")).trim();
    if (choice === "0") {
      dependencies.write("已退出。");
      return;
    }
    if (choice === "1") {
      await runStartMenu(dependencies);
    } else if (choice === "2") {
      await runCommand(dependencies, "status:live");
    } else if (choice === "3") {
      await runSettingsMenu(dependencies);
    } else if (choice === "4") {
      await confirmFinalCancellation(dependencies);
    } else {
      dependencies.write("请输入 0 到 4。");
    }
  }
}

function printMainMenu(write: ChineseCliDependencies["write"]): void {
  write("\n=== Cita Huellas 中文入口 ===");
  write("1. 开始运行");
  write("2. 查看状态");
  write("3. 集中设置");
  write("4. 取消预约");
  write("0. 退出");
}

async function runStartMenu(
  dependencies: ChineseCliDependencies,
): Promise<void> {
  const checkpoints = [
    ["2", "OPTIONS", "资料已填、准备申请"],
    ["3", "SLOT", "发现可选时间"],
    ["4", "VERIFICATION", "验证码前"],
    ["5", "REVIEW", "最终提交前"],
  ] as const;
  dependencies.write("\n=== 运行到哪一步 ===");
  dependencies.write("1. 完成整个流程");
  for (const [key, , label] of checkpoints) {
    dependencies.write(`${key}. ${label}`);
  }
  dependencies.write("0. 返回");
  while (true) {
    const choice = (await dependencies.ask("请选择（0-5）：")).trim();
    if (choice === "0") return;
    if (choice === "1") {
      await runStartScopeMenu(dependencies, {
        CITA_RUN_UNTIL: "",
      });
      return;
    }
    const selected = checkpoints.find(([key]) => key === choice);
    if (selected !== undefined) {
      await runStartScopeMenu(dependencies, {
        CITA_RUN_UNTIL: selected[1],
      });
      return;
    }
    dependencies.write("请输入 0 到 5。");
  }
}

async function runStartScopeMenu(
  dependencies: ChineseCliDependencies,
  environment: Readonly<Record<string, string>>,
): Promise<void> {
  dependencies.write("\n=== 本次处理数量 ===");
  dependencies.write("1. 全部已启用申请人");
  dependencies.write("2. 只处理 1 个");
  dependencies.write("3. 处理前 N 个");
  dependencies.write("0. 返回");
  while (true) {
    const choice = (await dependencies.ask("请选择（0-3）：")).trim();
    if (choice === "0") return;
    if (choice === "1") {
      await executeStart(dependencies, {
        ...environment,
        CITA_CASE_LIMIT: "",
      });
      return;
    }
    if (choice === "2") {
      await executeStart(dependencies, {
        ...environment,
        CITA_CASE_LIMIT: "1",
      });
      return;
    }
    if (choice === "3") {
      const amount = (await dependencies.ask(
        "请输入本次要处理的申请人数（1-100）：",
      )).trim();
      if (!/^\d+$/.test(amount) || Number(amount) < 1 || Number(amount) > 100) {
        dependencies.write("请输入 1 到 100 的整数。");
        continue;
      }
      await executeStart(dependencies, {
        ...environment,
        CITA_CASE_LIMIT: amount,
      });
      return;
    }
    dependencies.write("请输入 0 到 3。");
  }
}

async function executeStart(
  dependencies: ChineseCliDependencies,
  environment: Readonly<Record<string, string>>,
): Promise<void> {
  await runCommand(dependencies, "start", undefined, environment);
}

async function runSettingsMenu(
  dependencies: ChineseCliDependencies,
): Promise<void> {
  while (true) {
    dependencies.write("\n=== 集中设置 ===");
    renderSafeConfigurationSummary(
      await dependencies.loadConfigurationSummary(),
      dependencies.write,
    );
    dependencies.write("1. 设置网络方式");
    dependencies.write("2. 开启验证码临时保存");
    dependencies.write("3. 关闭验证码临时保存");
    dependencies.write("4. 查看验证码保存状态");
    dependencies.write("5. 返回主菜单");

    const choice = (await dependencies.ask("请选择（1-5）：")).trim();
    if (choice === "5") return;
    if (choice === "1") {
      await runNetworkSettingsMenu(dependencies);
    } else if (choice === "2") {
      await runCommand(dependencies, "verification:on");
    } else if (choice === "3") {
      await runCommand(dependencies, "verification:off");
    } else if (choice === "4") {
      await runCommand(dependencies, "verification:status");
    } else {
      dependencies.write("请输入 1 到 5。");
    }
  }
}

async function runNetworkSettingsMenu(
  dependencies: ChineseCliDependencies,
): Promise<void> {
  const modes = [
    ["1", "smart-auto", "智能自动（推荐）"],
    ["2", "smart-proxy", "智能只用代理"],
    ["3", "direct-only", "只用本机网络"],
    ["4", "direct-then-proxy", "普通顺序模式"],
    ["5", "proxy-only", "普通只用代理"],
  ] as const;
  dependencies.write("\n=== 网络方式 ===");
  for (const [key, , label] of modes) dependencies.write(`${key}. ${label}`);
  dependencies.write("0. 返回");
  while (true) {
    const choice = (await dependencies.ask("请选择（0-5）：")).trim();
    if (choice === "0") return;
    const selected = modes.find(([key]) => key === choice);
    if (selected !== undefined) {
      const arguments_ = [`--mode=${selected[1]}`];
      if (selected[1] !== "direct-only") {
        dependencies.write("\n=== 代理类型 ===");
        dependencies.write("1. HTTP/HTTPS");
        dependencies.write("2. SOCKS5");
        while (true) {
          const proxyChoice = (await dependencies.ask("请选择（1-2）：")).trim();
          if (proxyChoice === "1" || proxyChoice === "2") {
            arguments_.push(`--proxy-type=${proxyChoice === "2" ? "socks5" : "http"}`);
            break;
          }
          dependencies.write("请输入 1 或 2。");
        }
      }
      await runCommand(
        dependencies,
        "network:setup",
        arguments_,
      );
      return;
    }
    dependencies.write("请输入 0 到 5。");
  }
}

async function confirmFinalCancellation(
  dependencies: ChineseCliDependencies,
): Promise<void> {
  const appointmentLocator = (await dependencies.ask(
    "请输入要取消的预约号：",
  )).trim();
  if (!/^[A-Za-z0-9-]{4,64}$/.test(appointmentLocator)) {
    dependencies.write("预约号格式不正确，已返回主菜单。");
    return;
  }
  const applicantId = (await dependencies.ask(
    "如果配置了多个申请人，请输入申请人 ID；只有一个申请人时直接回车：",
  )).trim();
  if (applicantId !== "" && !/^[A-Za-z0-9._-]{1,128}$/.test(applicantId)) {
    dependencies.write("申请人 ID 格式不正确，已返回主菜单。");
    return;
  }
  const confirmation = (await dependencies.ask(
    "此操作会取消这个预约。输入“确认取消”继续：",
  )).trim();
  if (confirmation !== "确认取消") {
    dependencies.write("未确认，已返回主菜单。");
    return;
  }
  await runCommand(dependencies, "cancel:execute", undefined, {
    CITA_CANCELLATION_LOCATOR: appointmentLocator,
    ...(applicantId === "" ? {} : { CITA_CANCELLATION_APPLICANT_ID: applicantId }),
  });
}

async function runCommand(
  dependencies: ChineseCliDependencies,
  command: ExistingCommand,
  arguments_?: readonly string[],
  environment?: Readonly<Record<string, string>>,
): Promise<boolean> {
  try {
    if (arguments_ === undefined && environment === undefined) {
      await dependencies.execute(command);
    } else if (environment === undefined) {
      await dependencies.execute(command, arguments_);
    } else {
      await dependencies.execute(command, arguments_, environment);
    }
    return true;
  } catch {
    dependencies.write("命令执行失败，请检查配置后重试。");
    return false;
  }
}

function renderSafeConfigurationSummary(
  value: unknown,
  write: ChineseCliDependencies["write"],
): void {
  const summary = isRecord(value) ? value : {};
  write("当前配置摘要：");
  write(`- 网络模式：${safeNetworkMode(summary.networkMode)}`);
  write(`- 代理：${booleanStatus(summary.proxyConfigured, "已配置", "未配置")}`);
  write(
    `- 验证码临时保存：${booleanStatus(
      summary.verificationStorageEnabled,
      "开启",
      "关闭",
    )}`,
  );
}

function safeNetworkMode(value: unknown): string {
  if (typeof value !== "string") return "未配置";
  return [
    "DIRECT_ONLY",
    "DIRECT_THEN_PROXY",
    "PROXY_ONLY",
    "SMART_AUTO",
    "SMART_PROXY",
  ].includes(value)
    ? value
    : "未配置";
}

function booleanStatus(
  value: unknown,
  enabled: string,
  disabled: string,
): string {
  if (value === true) return enabled;
  if (value === false) return disabled;
  return "未知";
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
