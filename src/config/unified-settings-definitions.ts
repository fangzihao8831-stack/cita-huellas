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
