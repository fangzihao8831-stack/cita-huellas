export const SETTINGS_FILE_NAME = "settings.local.json";

export const UNIFIED_SETTINGS_CONSTRAINTS = Object.freeze({
  concurrentBrowsers: Object.freeze({ minimum: 1, maximum: 10 }),
  caseLimit: Object.freeze({ minimum: 1, maximum: 100 }),
  attemptIntervalSeconds: Object.freeze({ minimum: 0, maximum: 86_400 }),
  noSlotsRetrySeconds: Object.freeze({ minimum: 1, maximum: 86_400 }),
  routeCooldownSeconds: Object.freeze({ minimum: 60, maximum: 86_400 }),
  // 15 is the local deployment default, not an AdsPower plan limit. The
  // actual per-account allowance is supplied by the deployment configuration.
  maxProfiles: Object.freeze({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  networkModes: Object.freeze(["direct-only", "direct-then-proxy", "proxy-only", "smart-auto", "smart-proxy"] as const),
  browserSystems: Object.freeze(["windows", "macos", "linux"] as const),
});

export const UNIFIED_SETTINGS_ANNOTATIONS = Object.freeze({
  runtime: Object.freeze({
    concurrentBrowsers: "最多同时运行多少个浏览器。",
    noSlotsRetrySeconds: "没有可预约时段时，此浏览器等待多少秒再继续。",
    caseLimit: "每次最多启动多少个新的预约申请；null 表示全部。安全恢复任务不受限制。",
    attemptIntervalSeconds: "相邻浏览器的启动时间至少间隔多少秒；已启动的浏览器可以继续并行运行。",
  }),
  network: Object.freeze({
    mode: "直连和代理的使用顺序。",
    routeCooldownSeconds: "一条路线再次允许使用前的冷却秒数。",
  }),
  profiles: Object.freeze({
    headless: "是否隐藏浏览器窗口；true 为无头模式，false 显示窗口。修改后下次启动浏览器生效。",
    maxProfiles: "本部署允许保留多少个 Profile；默认 15，请按 AdsPower 账号实际额度填写；达到上限后按 LRU 清理最久未使用且未锁定的 Profile。",
    protectedIds: "永不自动停止或删除的 AdsPower Profile ID 列表。",
    browserSystems: "新建 AdsPower Profile 允许使用的桌面系统；可多选，手机系统不会使用。",
  }),
  autoVerification: Object.freeze({
    username: "AutoVerification 用户名；与 API Key 都留空表示关闭。",
    apiKey: "AutoVerification API Key；摘要和日志中不得显示完整值。",
  }),
  discordWebhook: "Discord Webhook；留空表示关闭，摘要和日志中不得显示完整值。",
  debug: "开启后保存 Timeline、页面截图、浏览器错误和验证码样本；AdsPower CDP 不提供 HAR。",
});

export const UNIFIED_SETTINGS_DEFAULTS = Object.freeze({
  runtime: Object.freeze({ concurrentBrowsers: 1, caseLimit: null as number | null, attemptIntervalSeconds: 15, noSlotsRetrySeconds: 30 }),
  network: Object.freeze({ mode: "direct-then-proxy" as const, routeCooldownSeconds: 300 }),
  profiles: Object.freeze({
    headless: false,
    maxProfiles: 15,
    protectedIds: Object.freeze(["k1578wth"]),
    browserSystems: Object.freeze(["windows"] as const),
  }),
  autoVerification: Object.freeze({ username: "", apiKey: "" }),
  discordWebhook: "",
  debug: false,
});

export type UnifiedSettingsFieldKind = "integer" | "nullable-integer" | "enum" | "enum-list" | "boolean" | "string" | "secret";

export interface UnifiedSettingsFieldDefinition {
  readonly path: string;
  readonly category: string;
  readonly label: string;
  readonly annotation: string;
  readonly kind: UnifiedSettingsFieldKind;
  readonly defaultValue: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly choices?: readonly string[];
}

/** 单一 UI/序列化字段目录；菜单不得另行复制字段说明。 */
export const UNIFIED_SETTINGS_DEFINITIONS: readonly UnifiedSettingsFieldDefinition[] = Object.freeze([
  { path: "runtime.concurrentBrowsers", category: "运行", label: "同时运行的浏览器", annotation: UNIFIED_SETTINGS_ANNOTATIONS.runtime.concurrentBrowsers, kind: "integer", defaultValue: UNIFIED_SETTINGS_DEFAULTS.runtime.concurrentBrowsers, ...UNIFIED_SETTINGS_CONSTRAINTS.concurrentBrowsers },
  { path: "runtime.caseLimit", category: "运行", label: "新预约数量上限", annotation: UNIFIED_SETTINGS_ANNOTATIONS.runtime.caseLimit, kind: "nullable-integer", defaultValue: UNIFIED_SETTINGS_DEFAULTS.runtime.caseLimit, ...UNIFIED_SETTINGS_CONSTRAINTS.caseLimit },
  { path: "runtime.attemptIntervalSeconds", category: "运行", label: "浏览器启动间隔（秒）", annotation: UNIFIED_SETTINGS_ANNOTATIONS.runtime.attemptIntervalSeconds, kind: "integer", defaultValue: UNIFIED_SETTINGS_DEFAULTS.runtime.attemptIntervalSeconds, ...UNIFIED_SETTINGS_CONSTRAINTS.attemptIntervalSeconds },
  { path: "network.mode", category: "网络", label: "路线模式", annotation: UNIFIED_SETTINGS_ANNOTATIONS.network.mode, kind: "enum", defaultValue: UNIFIED_SETTINGS_DEFAULTS.network.mode, choices: UNIFIED_SETTINGS_CONSTRAINTS.networkModes },
  { path: "network.routeCooldownSeconds", category: "网络", label: "路线冷却（秒）", annotation: UNIFIED_SETTINGS_ANNOTATIONS.network.routeCooldownSeconds, kind: "integer", defaultValue: UNIFIED_SETTINGS_DEFAULTS.network.routeCooldownSeconds, ...UNIFIED_SETTINGS_CONSTRAINTS.routeCooldownSeconds },
  { path: "profiles.maxProfiles", category: "Profile", label: "Profile 保留上限", annotation: UNIFIED_SETTINGS_ANNOTATIONS.profiles.maxProfiles, kind: "integer", defaultValue: UNIFIED_SETTINGS_DEFAULTS.profiles.maxProfiles, ...UNIFIED_SETTINGS_CONSTRAINTS.maxProfiles },
  { path: "profiles.browserSystems", category: "Profile", label: "新建 Profile 的桌面系统", annotation: UNIFIED_SETTINGS_ANNOTATIONS.profiles.browserSystems, kind: "enum-list", defaultValue: UNIFIED_SETTINGS_DEFAULTS.profiles.browserSystems, choices: UNIFIED_SETTINGS_CONSTRAINTS.browserSystems },
  { path: "autoVerification.username", category: "AutoVerification", label: "用户名", annotation: UNIFIED_SETTINGS_ANNOTATIONS.autoVerification.username, kind: "string", defaultValue: UNIFIED_SETTINGS_DEFAULTS.autoVerification.username },
  { path: "autoVerification.apiKey", category: "AutoVerification", label: "API Key", annotation: UNIFIED_SETTINGS_ANNOTATIONS.autoVerification.apiKey, kind: "secret", defaultValue: UNIFIED_SETTINGS_DEFAULTS.autoVerification.apiKey },
  { path: "discordWebhook", category: "Discord", label: "Webhook", annotation: UNIFIED_SETTINGS_ANNOTATIONS.discordWebhook, kind: "secret", defaultValue: UNIFIED_SETTINGS_DEFAULTS.discordWebhook },
  { path: "debug", category: "Debug", label: "调试资料", annotation: UNIFIED_SETTINGS_ANNOTATIONS.debug, kind: "boolean", defaultValue: UNIFIED_SETTINGS_DEFAULTS.debug },
  { path: "profiles.headless", category: "Profile", label: "无头模式（隐藏浏览器）", annotation: UNIFIED_SETTINGS_ANNOTATIONS.profiles.headless, kind: "boolean", defaultValue: UNIFIED_SETTINGS_DEFAULTS.profiles.headless },
  { path: "runtime.noSlotsRetrySeconds", category: "运行", label: "无可用时段重试间隔（秒）", annotation: UNIFIED_SETTINGS_ANNOTATIONS.runtime.noSlotsRetrySeconds, kind: "integer", defaultValue: UNIFIED_SETTINGS_DEFAULTS.runtime.noSlotsRetrySeconds, ...UNIFIED_SETTINGS_CONSTRAINTS.noSlotsRetrySeconds },
]);
