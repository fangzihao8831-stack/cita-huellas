export const SETTINGS_FILE_NAME = "settings.local.json";

export const UNIFIED_SETTINGS_CONSTRAINTS = Object.freeze({
  concurrentBrowsers: Object.freeze({ minimum: 1, maximum: 10 }),
  caseLimit: Object.freeze({ minimum: 1, maximum: 100 }),
  attemptIntervalSeconds: Object.freeze({ minimum: 0, maximum: 86_400 }),
  routeCooldownSeconds: Object.freeze({ minimum: 60, maximum: 86_400 }),
  maxProfiles: Object.freeze({ minimum: 1, maximum: 1_000 }),
  networkModes: Object.freeze(["direct-only", "direct-then-proxy", "proxy-only", "smart-auto", "smart-proxy"] as const),
  proxyTypes: Object.freeze(["http", "socks5"] as const),
});

export const UNIFIED_SETTINGS_ANNOTATIONS = Object.freeze({
  runtime: Object.freeze({
    concurrentBrowsers: "最多同时运行多少个浏览器。",
    caseLimit: "每次最多启动多少个新的预约申请；null 表示全部。安全恢复任务不受限制。",
    attemptIntervalSeconds: "相邻浏览器的启动时间至少间隔多少秒；已启动的浏览器可以继续并行运行。",
  }),
  network: Object.freeze({
    mode: "直连和代理的使用顺序。",
    proxyType: "代理列表使用 HTTP 还是 SOCKS5。",
    routeCooldownSeconds: "一条路线再次允许使用前的冷却秒数。",
  }),
  profiles: Object.freeze({
    enabled: "是否按 Cloudflare 检测到的真实公网出口 IP 复用 Cookie 和缓存。",
    maxProfiles: "最多保留多少个 Profile；达到上限后按 LRU 清理最久未使用且未锁定的 Profile。",
  }),
  autoVerification: Object.freeze({
    username: "AutoVerification 用户名；与 API Key 都留空表示关闭。",
    apiKey: "AutoVerification API Key；摘要和日志中不得显示完整值。",
  }),
  discordWebhook: "Discord Webhook；留空表示关闭，摘要和日志中不得显示完整值。",
  debug: "开启后保存 HAR、Timeline、页面截图、浏览器错误和验证码样本。",
});

export const UNIFIED_SETTINGS_DEFAULTS = Object.freeze({
  runtime: Object.freeze({ concurrentBrowsers: 1, caseLimit: null as number | null, attemptIntervalSeconds: 15 }),
  network: Object.freeze({ mode: "direct-then-proxy" as const, proxyType: "http" as const, routeCooldownSeconds: 300 }),
  profiles: Object.freeze({ enabled: true, maxProfiles: 25 }),
  autoVerification: Object.freeze({ username: "", apiKey: "" }),
  discordWebhook: "",
  debug: false,
});

export type UnifiedSettingsFieldKind = "integer" | "nullable-integer" | "enum" | "boolean" | "string" | "secret";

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
  { path: "network.proxyType", category: "网络", label: "代理类型", annotation: UNIFIED_SETTINGS_ANNOTATIONS.network.proxyType, kind: "enum", defaultValue: UNIFIED_SETTINGS_DEFAULTS.network.proxyType, choices: UNIFIED_SETTINGS_CONSTRAINTS.proxyTypes },
  { path: "network.routeCooldownSeconds", category: "网络", label: "路线冷却（秒）", annotation: UNIFIED_SETTINGS_ANNOTATIONS.network.routeCooldownSeconds, kind: "integer", defaultValue: UNIFIED_SETTINGS_DEFAULTS.network.routeCooldownSeconds, ...UNIFIED_SETTINGS_CONSTRAINTS.routeCooldownSeconds },
  { path: "profiles.enabled", category: "Profile", label: "复用 Profile", annotation: UNIFIED_SETTINGS_ANNOTATIONS.profiles.enabled, kind: "boolean", defaultValue: UNIFIED_SETTINGS_DEFAULTS.profiles.enabled },
  { path: "profiles.maxProfiles", category: "Profile", label: "Profile 保留上限", annotation: UNIFIED_SETTINGS_ANNOTATIONS.profiles.maxProfiles, kind: "integer", defaultValue: UNIFIED_SETTINGS_DEFAULTS.profiles.maxProfiles, ...UNIFIED_SETTINGS_CONSTRAINTS.maxProfiles },
  { path: "autoVerification.username", category: "AutoVerification", label: "用户名", annotation: UNIFIED_SETTINGS_ANNOTATIONS.autoVerification.username, kind: "string", defaultValue: UNIFIED_SETTINGS_DEFAULTS.autoVerification.username },
  { path: "autoVerification.apiKey", category: "AutoVerification", label: "API Key", annotation: UNIFIED_SETTINGS_ANNOTATIONS.autoVerification.apiKey, kind: "secret", defaultValue: UNIFIED_SETTINGS_DEFAULTS.autoVerification.apiKey },
  { path: "discordWebhook", category: "Discord", label: "Webhook", annotation: UNIFIED_SETTINGS_ANNOTATIONS.discordWebhook, kind: "secret", defaultValue: UNIFIED_SETTINGS_DEFAULTS.discordWebhook },
  { path: "debug", category: "Debug", label: "调试资料", annotation: UNIFIED_SETTINGS_ANNOTATIONS.debug, kind: "boolean", defaultValue: UNIFIED_SETTINGS_DEFAULTS.debug },
]);
