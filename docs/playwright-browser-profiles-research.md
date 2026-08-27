# Playwright 浏览器身份与档案方案调研

更新日期：2026-08-03

## 结论

Playwright 本身没有一个 `undetected` 开关。实际问题要拆成两层：

1. **浏览器档案与指纹一致性**：UA、浏览器版本、操作系统、屏幕、DPR、语言、时区、地理位置、字体、WebGL、Canvas、Audio、WebRTC 等是否互相吻合。
2. **自动化控制痕迹**：网页能否从 Playwright/CDP 的运行方式、启动参数或注入脚本看出自动化。

对当前 TypeScript 项目，建议按以下顺序选择：

1. **当前生产方案：Playwright 下载的 Chromium + 每次全新空 Context**。Chromium 版本跟随 Playwright lockfile；保留本机 OS、屏幕、DPR、GPU、字体和插件身份，只固定业务需要的语言、时区和同一 applicant 的稳定偏好。
2. **需要 AdsPower 的完整档案能力时：AdsPower Local API + Playwright `connectOverCDP()`**。Playwright 只负责操作，指纹、代理和持久档案由 AdsPower 管理。
3. **只想减少 Chromium 自动化控制痕迹时：Patchright**。它是 Node.js 的 Playwright 替代包，但并不是 AdsPower 式指纹档案管理器。
4. **需要浏览器引擎层的 Firefox 指纹生成时：Camoufox**。能力较完整，但 2026 年版本仍标为实验性，官方接口以 Python 为主；TypeScript 接入要经过实验性的远程服务器。
5. **需要纯 Node.js 的指纹生成/注入时：Apify fingerprint-suite**。接入简单且仍在更新，但主要通过脚本注入覆盖浏览器 API，和浏览器引擎层修改不是同一强度。

不存在长期保证“不可检测”的方案。随机值越多也不代表越自然；互相矛盾的随机值通常更显眼。

## 原生 Playwright 能配置什么

Playwright 官方支持按 BrowserContext 设置或模拟：

- `userAgent`
- `viewport`、`screen`、`deviceScaleFactor`
- `isMobile`、`hasTouch`
- `locale`、`timezoneId`
- `geolocation`、`permissions`
- `colorScheme`
- `proxy`
- 独立的 Cookie、缓存和存储空间

官方设备注册表还能一次带入一组相互关联的 UA、视口、屏幕和触摸配置。来源：[Playwright Emulation](https://playwright.dev/docs/emulation)、[Browser.newContext](https://playwright.dev/docs/api/class-browser#browser-new-context)。

原生 Playwright 的这些参数主要用于测试环境模拟。官方 API 没有提供一组等价于 AdsPower 的 Canvas、Audio、字体、WebGL、WebGPU、WebRTC、硬件和 TLS 指纹管理参数。因此，只改 UA、视口和语言，不等于完整的浏览器指纹档案。

Playwright 的非持久 BrowserContext 天然互相隔离，而且不会把浏览数据写入磁盘；`launchPersistentContext(userDataDir)` 则使用磁盘档案保存 Cookie 和本地存储。同一个 `userDataDir` 不应同时启动多个实例。来源：[BrowserContext](https://playwright.dev/docs/api/class-browsercontext)、[BrowserType.launchPersistentContext](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)。

## 可选方案对比

| 方案 | 解决重点 | Node/TypeScript 接入 | 主要限制 | 本项目判断 |
|---|---|---:|---|---|
| 原生 Playwright | 隔离 Context、设备/地区模拟 | 原生 | 没有完整硬件/图形/网络指纹管理 | 首选基础方案 |
| AdsPower Local API | 持久档案、代理、指纹参数、CDP 连接 | 容易 | 商业依赖；CDP 连接功能低于 Playwright 原生协议 | 最像用户描述的产品 |
| Patchright | 修补 Chromium/Playwright 的控制痕迹 | 很容易，替换 import | 只支持 Chromium；不是随机指纹管理器；部分 Playwright 行为有差异 | 可做独立实验分支 |
| Camoufox | Firefox 引擎层指纹和自动生成 | TypeScript 要走远程服务器 | 官方称 2026 新版本实验性；远程服务器也标为实验性 | 暂不作为主生产路径 |
| Apify fingerprint-suite | 生成相关联的 HTTP/JS 指纹并注入 Context | 容易 | 注入层仍可能出现覆盖痕迹或 Worker/Service Worker 差异 | 适合测试矩阵 |
| rebrowser-patches | 修补 Playwright/Puppeteer 控制痕迹 | 中等 | 修改 `node_modules`；安装后可能被覆盖；官方 README 最新完整测试的 Playwright 为 1.52.0 | 与本项目当前锁定的 1.61.1 有版本风险 |
| playwright-extra + stealth | 注入多组传统 stealth 补丁 | 容易 | npm 主包和 stealth 插件已经约 3 年未发布新版本 | 不作为新项目首选 |

### AdsPower

AdsPower Local API 可以创建/更新档案、启动/关闭浏览器，并返回 Chromium 调试 WebSocket。官方 Playwright 示例就是把返回的 `data.ws.puppeteer` 交给 `chromium.connectOverCDP()`，然后使用 `browser.contexts()[0]`。来源：[Open Browser V2](https://localapi-doc-en.adspower.com/docs/Open-Browser-V2)、[官方代码示例](https://localapi-doc-en.adspower.com/docs/K4IsTq)。

AdsPower 的 `fingerprint_config` 覆盖时区、语言、UA、屏幕、字体、Canvas、WebGL、Audio、CPU 核数、内存、媒体设备、Client Rects 等；还支持基于 IP 自动选择时区和语言。来源：[fingerprint_config](https://localapi-doc-en.adspower.com/docs/Awy6Dg)。

AdsPower UI 的“Random fingerprint”会在浏览器启动时随机生成 UA、WebGL、CPU、RAM 等值。另一方面，它对 Canvas 等“noise”的说明是：对同一档案加入随机但持续一致的噪声。两者不应混为一谈。来源：[创建档案与 Random fingerprint](https://help.adspower.com/docs/creating_browser_profiles)、[浏览器指纹说明](https://help.adspower.com/docs/browser_fingerprint)。

### Patchright

Patchright 是 Playwright 的 Chromium 衍生版本，Node 包可通过 `npm i patchright` 安装，并以 `import { chromium } from "patchright"` 替换 Playwright 导入。它主要处理 `Runtime.enable`、`Console.enable` 和默认启动参数等控制痕迹。来源：[Patchright Node.js](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs)。

Patchright 自己的最佳实践反而是：使用真实 Chrome、headed、`viewport: null`，并且不要自定义 UA 或浏览器请求头。这说明它更适合“尽量保留真实 Chrome”，而不是和任意随机指纹注入叠加使用。Patchright 只支持 Chromium，而且官方也说明部分 Playwright 测试和 Console 能力会受影响。来源：[Patchright Node.js README](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs)、[Patchright driver README](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright)。

### Camoufox

Camoufox 是 Firefox 衍生浏览器，在浏览器实现层处理 navigator、屏幕、WebGL、字体、Audio、WebRTC、地区和语言等属性，并使用 BrowserForge 生成相关联的随机指纹。来源：[Camoufox 官方仓库](https://github.com/daijro/camoufox)、[Python interface](https://camoufox.com/python/)。

官方站点明确提醒：2026 年预览版处于活跃开发阶段，存在破坏性变更，不适合稳定生产。它的主要 API 是 Python；其他语言可通过 `python -m camoufox server` 后用 Playwright `connect()`，但该远程服务器也标为实验性，而且一个服务器实例内的指纹不会按会话轮换。来源：[Camoufox introduction](https://camoufox.com/)、[Remote Server](https://camoufox.com/python/remote-server/)。

### Apify fingerprint-suite

Apify 的套件包括 header generator、fingerprint generator 和 Playwright/Puppeteer injector。它可以生成相关联的请求头与 JS 可见属性，并用 `newInjectedContext()` 创建 Playwright Context。官方 GitHub 在 2026-05 仍有发布。来源：[apify/fingerprint-suite](https://github.com/apify/fingerprint-suite)、[Apify 文档](https://docs.apify.com/academy/anti-scraping/mitigation/generating-fingerprints)。

该方案主要靠 Context 初始化脚本覆盖浏览器 API；它比只随机 UA 更一致，但仍然不是 AdsPower/Camoufox 那种浏览器实现层方案。

### 旧式 stealth 方案

`playwright-extra` 与 `puppeteer-extra-plugin-stealth` 仍可安装，也声明兼容 Chromium Playwright；不过 npm 页面显示两者最新版本约 3 年前发布。把它们当作长期维护的主方案风险较高。来源：[playwright-extra npm](https://www.npmjs.com/package/playwright-extra)、[puppeteer-extra-plugin-stealth npm](https://www.npmjs.com/package/puppeteer-extra-plugin-stealth)。

`rebrowser-patches` 仍提供 Playwright 的 `Runtime.enable` 等补丁，但它会直接修改安装包，重新执行 `npm install` 后可能要再次打补丁；官方 README 标出的最新完整测试版本是 Playwright 1.52.0。来源：[rebrowser-patches](https://github.com/rebrowser/rebrowser-patches)。本仓库 `package.json` 的版本范围从 `^1.58.2` 开始，当前 lockfile 锁定为 1.61.1，因此接入前需要单独做兼容性测试。

## 历史候选设计：随机档案

本节保留早期方案，供以后做独立实验时参考。当前生产路径没有采用这些预设；`createNativeLiveBrowserContext()` 会拒绝覆盖 UA、Client Hints、viewport、screen、DPR、mobile 和 touch 等身份字段。

### 1. 按档案随机一次，而不是每个页面随机

生成：

```text
profile_id -> 有种子的选择器 -> 一个完整 ProfileSpec -> 持久保存
```

同一个 `profile_id` 的 UA、屏幕、语言、时区、DPR、触摸能力等保持不变。需要升级浏览器大版本时，整体迁移档案，不只修改 UA 字符串。

### 2. 使用相关联的预设，不逐字段乱选

一个档案至少应同时约束：

```ts
type ProfileSpec = Readonly<{
  id: string;
  engine: "chromium" | "firefox";
  browserMajor: number;
  os: "windows" | "macos" | "linux";
  locale: string;
  timezoneId: string;
  viewport: { width: number; height: number };
  screen: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  proxyBinding?: string;
}>;
```

一致性规则：

- 实际浏览器大版本与 UA 大版本一致。
- OS 与可见字体、WebGL/GPU 组合一致；普通 Playwright 环境下优先保持宿主 OS，不随意伪装另一套 OS。
- `viewport <= screen`，DPR、移动设备、触摸能力相互吻合。
- IP 所在地区、时区、语言、地理位置相互吻合。
- `Accept-Language` 与 `navigator.language(s)` 保持一致。
- 同一档案在刷新、弹窗、iframe 和重新连接后保持一致。

### 3. 未采用的桌面预设示例

下面是早期讨论过的屏幕预设。它适合隔离的兼容性测试，不应进入当前生产 Context：

```ts
import type { BrowserContextOptions } from "playwright";

const DESKTOP_PRESETS = [
  { viewport: { width: 1366, height: 768 }, screen: { width: 1366, height: 768 } },
  { viewport: { width: 1440, height: 900 }, screen: { width: 1440, height: 900 } },
  { viewport: { width: 1536, height: 864 }, screen: { width: 1536, height: 864 } },
] as const;

export function contextOptionsForProfile(index: number): BrowserContextOptions {
  const preset = DESKTOP_PRESETS[index % DESKTOP_PRESETS.length]!;
  return {
    ...preset,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    locale: "es-ES",
    timezoneId: "Europe/Madrid",
    colorScheme: "light",
  };
}
```

这个示例虽然不设置 `userAgent`、`Sec-CH-UA`、WebGL、Canvas 或字体，但仍会覆盖屏幕、DPR 和移动/触摸字段，因此不符合当前“完全使用宿主机原生身份”的生产决定。

## 本仓库的具体影响

当前生产实现只有一条身份策略：

- [`src/browser/profile/interactive-chromium.ts`](../src/browser/profile/interactive-chromium.ts) 直接启动 Playwright 下载的 Chromium，不再查找或启动系统 Google Chrome。
- [`src/browser/profile/stable-live-profile.ts`](../src/browser/profile/stable-live-profile.ts) 固定 `es-ES`、`Europe/Madrid` 和 `viewport: null`。
- [`src/browser/profile/native-live-context.ts`](../src/browser/profile/native-live-context.ts) 创建 Context，并拒绝 UA、Client Hints、screen、viewport、DPR、mobile 和 touch 覆盖。
- [`src/runtime/run-browser-context.ts`](../src/runtime/run-browser-context.ts) 每次调用 `browser.newContext()`，拒绝导入 `storageState`，并按 applicant ID 稳定选择明暗主题。

每次的新 Context 只负责 Cookie、LocalStorage、IndexedDB 和会话隔离。浏览器、宿主 OS、屏幕、DPR、字体、GPU 和插件保持当前电脑的真实值；项目不再把这种隔离称为“随机指纹”。

### AdsPower 接入时的关键差异

AdsPower 官方示例连接后使用：

```ts
const browser = await chromium.connectOverCDP(wsEndpoint);
const context = browser.contexts()[0];
```

而本项目当前流程会再次执行 `browser.newContext()`。新建 Context 不等于 AdsPower 已配置的默认持久档案，也可能丢失它的部分档案语义。因此，不应只把 `launchInteractiveChromium()` 换成 AdsPower 的 WebSocket。

推荐增加一个明确的接口：

```ts
interface BrowserProfileLease {
  readonly profileId: string;
  readonly context: import("playwright").BrowserContext;
  close(): Promise<void>;
}

interface BrowserProfileProvider {
  acquire(runId: string): Promise<BrowserProfileLease>;
}
```

实现分成：

- `NativeContextProfileProvider`：继续创建全新 BrowserContext，并应用固定 ProfileSpec。
- `AdsPowerProfileProvider`：调用 Local API 启动档案、连接 WebSocket、取得默认 Context，关闭时调用 `/api/v2/browser-profile/stop`。关闭接口来源：[Close Browser V2](https://localapi-doc-en.adspower.com/docs/Close-Browser-V2)。

AdsPower 默认 Context 是持久档案，而本项目要求每个预约运行都从空状态开始。接入前必须明确选择并验证一种隔离方式：专用一次性档案，或对该默认 Context 的 Cookie、LocalStorage、IndexedDB、Cache 和页面做完整清空与空状态证明。单独清 Cookie 不足以满足现有约束。

Playwright 官方还说明，`connectOverCDP()` 只支持 Chromium，并且连接功能完整度低于 Playwright 自己的 `connect()` 协议。来源：[BrowserType.connectOverCDP](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp)。

## 当前已落地的决定

1. 生产路径使用与 Playwright lockfile 对应的 Chromium，不使用系统 Google Chrome。
2. 每个 run 创建全新空 BrowserContext，并拒绝 `storageState`。
3. 使用 Playwright Chromium 的 UA 和浏览器版本，并保留本机 OS、screen、DPR、GPU、字体和插件。
4. 固定 `es-ES` 和 `Europe/Madrid`；同一 applicant 只稳定选择明暗主题。
5. 代理路线轮换不改变浏览器身份策略。
6. Patchright、Camoufox、AdsPower 和 fingerprint-suite 只允许放在独立实验中，经过相同 fixture、清理和真实流程验证后才能重新评估。

## 最终建议

对这个仓库，当前方案是固定使用 Playwright 对应版本的 Chromium，同时保留真实机器的操作系统、屏幕和硬件环境，并把每次预约的浏览数据隔离开。

如果以后确实要接入 AdsPower 式持久档案，应新增独立 Provider，并先证明默认 Context 的 Cookie、LocalStorage、IndexedDB、Cache 和页面能够完整隔离；不能直接替换当前启动函数后继续假定 `browser.newContext()` 等价于 AdsPower 的持久档案。
