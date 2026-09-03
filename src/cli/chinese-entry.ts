import {
  UNIFIED_SETTINGS_DEFINITIONS,
  type UnifiedSettingsFieldDefinition,
} from "../config/unified-settings-definitions.js";

export type ExistingCommand =
  | "start"
  | "status:live"
  | "network:setup"
  | "debug:on"
  | "debug:off"
  | "debug:status"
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
    ["5", "VERIFICATION_FILLED", "验证码已填，等待手动操作"],
    ["6", "REVIEW", "最终提交前"],
  ] as const;
  dependencies.write("\n=== 运行到哪一步 ===");
  dependencies.write("1. 完成整个流程");
  for (const [key, , label] of checkpoints) {
    dependencies.write(`${key}. ${label}`);
  }
  dependencies.write("0. 返回");
  while (true) {
    const choice = (await dependencies.ask("请选择（0-6）：")).trim();
    if (choice === "0") return;
    if (choice === "1") {
      await executeStart(dependencies, { CITA_RUN_UNTIL: "" });
      return;
    }
    const selected = checkpoints.find(([key]) => key === choice);
    if (selected !== undefined) {
      await executeStart(dependencies, { CITA_RUN_UNTIL: selected[1] });
      return;
    }
    dependencies.write("请输入 0 到 6。");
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
    const summary = await dependencies.loadConfigurationSummary();
    renderUnifiedSettings(summary, dependencies.write);
    dependencies.write("0. 返回主菜单");
    const choice = (await dependencies.ask(`请选择要修改的设置（0-${UNIFIED_SETTINGS_DEFINITIONS.length}）：`)).trim();
    if (choice === "0") return;
    if (!/^\d+$/.test(choice) || Number(choice) < 1 || Number(choice) > UNIFIED_SETTINGS_DEFINITIONS.length) {
      dependencies.write(`请输入 0 到 ${UNIFIED_SETTINGS_DEFINITIONS.length}。`);
      continue;
    }
    const definition = UNIFIED_SETTINGS_DEFINITIONS[Number(choice) - 1]!;
    if (definition.path.startsWith("autoVerification.")) {
      const username = (await dependencies.ask("请输入 AutoVerification 用户名；用户名和 API Key 都留空表示关闭：")).trim();
      const apiKey = (await dependencies.ask("请输入 AutoVerification API Key（不会显示在摘要中）：")).trim();
      await runCommand(dependencies, "network:setup", [
        "--set=autoVerification.username", `--value=${username}`,
        "--set=autoVerification.apiKey", "--value-env=CITA_SETTINGS_SECRET",
      ], { CITA_SETTINGS_SECRET: apiKey });
      continue;
    }
    while (true) {
      const answer = (await dependencies.ask(valuePrompt(definition))).trim();
      if (answer === "取消") break;
      if (!isValidMenuValue(definition, answer)) {
        dependencies.write("输入不符合这个设置的要求，请重新输入。");
        continue;
      }
      const saved = definition.kind === "secret"
        ? await runCommand(dependencies, "network:setup", [`--set=${definition.path}`, "--value-env=CITA_SETTINGS_SECRET"], { CITA_SETTINGS_SECRET: answer })
        : await runCommand(dependencies, "network:setup", [`--set=${definition.path}`, `--value=${answer}`]);
      if (saved) break;
    }
  }
}

function renderUnifiedSettings(value: unknown, write: ChineseCliDependencies["write"]): void {
  const root = isRecord(value) && isRecord(value.settings) ? value.settings : {};
  let category = "";
  UNIFIED_SETTINGS_DEFINITIONS.forEach((field, index) => {
    if (field.category !== category) {
      category = field.category;
      write(`\n=== ${category} ===`);
    }
    const current = readPath(root, field.path);
    write(`${index + 1}. ${field.label}（当前：${formatSettingValue(current, field)}；默认：${formatSettingValue(field.defaultValue, field)}）`);
    write(`   ${field.annotation}`);
  });
}

function readPath(root: Readonly<Record<string, unknown>>, path: string): unknown {
  let value: unknown = root;
  for (const part of path.split(".")) {
    if (!isRecord(value)) return undefined;
    value = value[part];
  }
  return value;
}

function formatSettingValue(value: unknown, field: UnifiedSettingsFieldDefinition): string {
  if (field.kind === "secret") return typeof value === "string" && value !== "" ? "********" : "未设置";
  if (value === null) return "全部（null）";
  if (value === undefined || value === "") return "未设置";
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (Array.isArray(value)) return value.length === 0 ? "未设置" : value.join(", ");
  return typeof value === "string" || typeof value === "number" ? String(value) : "未知";
}

function valuePrompt(field: UnifiedSettingsFieldDefinition): string {
  if (field.kind === "nullable-integer") return `请输入 ${field.minimum}-${field.maximum} 的整数，或输入 null 表示全部（输入“取消”返回）：`;
  if (field.kind === "integer") return `请输入 ${field.minimum}-${field.maximum} 的整数：`;
  if (field.kind === "enum") return `请输入 ${field.choices!.join(" / ")}：`;
  if (field.kind === "enum-list") return `请输入一个或多个系统（${field.choices!.join("、")}，用逗号分隔）：`;
  if (field.kind === "boolean") return "请输入 true（开启）或 false（关闭）：";
  return field.kind === "secret" ? "请输入新值；直接回车表示关闭（输入内容不会显示在摘要中）：" : "请输入新值；直接回车表示关闭：";
}

function isValidMenuValue(field: UnifiedSettingsFieldDefinition, value: string): boolean {
  if (field.kind === "string" || field.kind === "secret") return !/[\0\r\n]/.test(value);
  if (field.kind === "boolean") return value === "true" || value === "false";
  if (field.kind === "enum") return field.choices!.includes(value);
  if (field.kind === "enum-list") {
    const values = value.split(",").map((item) => item.trim());
    return values.length > 0 && values.every((item) => field.choices!.includes(item)) &&
      new Set(values).size === values.length;
  }
  if (field.kind === "nullable-integer" && value === "null") return true;
  if (!/^\d+$/.test(value)) return false;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= field.minimum! && number <= field.maximum!;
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

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
