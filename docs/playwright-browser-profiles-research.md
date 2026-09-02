# AdsPower 浏览器方案说明

更新日期：2026-09-03

## 结论

本项目的生产浏览器已经统一为 AdsPower。Playwright 不再负责启动浏览器，它只作为客户端连接 AdsPower 的 CDP 地址并操作页面。

因此，生产运行不需要本地 Chromium，也不需要 `userDataDir`。浏览器 Cookie、LocalStorage、IndexedDB、Cache、代理和指纹设置都由 AdsPower Profile 保存。

## 运行前提

1. 安装并启动 AdsPower。
2. 在 AdsPower 中启用 Local API。
3. 让程序从 `%APPDATA%/adspower_global/cwd_global/source/local_api` 动态读取 API 地址。代码不写死端口。
4. 启动程序前确认 AdsPower 仍在运行。

程序不会因为缺少本地浏览器二进制文件而切换到其他浏览器。AdsPower 不可用时，本次运行直接报告错误。

## 一次运行怎么打开浏览器

每个 worker 的流程只有一条：

```text
选择网络路线
  -> 通过 Node 预检查真实出口 IP
  -> 按出口 IP 查找或创建 AdsPower Profile
  -> 独占租用该 Profile
  -> 让 AdsPower 启动 Profile
  -> chromium.connectOverCDP(ws.puppeteer)
  -> 使用 AdsPower 默认持久 Context
  -> 结束时断开 CDP、停止 Profile、释放租约
```

连接后使用 AdsPower 已经存在的默认 Context。程序不能再调用 `browser.newContext()` 来替代它，因为那会变成另一个、不属于 AdsPower Profile 的 Context。

同一时间一个 AdsPower Profile 只属于一个 worker。多个 worker 可以并行，但必须拿到不同的 Profile；拿不到时等待、轮换路线，或在没有可清理 Profile 时终止整批。

## Profile 和账号配置上限

Profile 的逻辑身份是 Cloudflare `/cdn-cgi/trace` 返回的真实出口 IP。代理文本中的主机、端口、申请人 ID 和目标省份都不会单独生成身份。

AdsPower 中的所有 Profile 都计算在 `maxProfiles` 上限内，包括用户手动创建的 Profile。这台机器配置为 15；其他账号应填写自己的真实额度。Local API 没有套餐额度接口，`total_count` 只是当前数量，不能当作账号上限。

需要新 Profile 时，只有同时满足以下条件的 Profile 才能按 LRU 顺序删除：

- 不在 `protectedIds` 保护名单中；
- 当前不是 active；
- 当前没有被任何 worker 租用。

保护名单直接写在 `settings.local.json`，例如 `k1578wth`。保护 ID 永远不会被停止或删除。达到配置上限且没有 Profile 可以清理时，程序先释放自己已经拿到的资源，然后终止整批。

正常结束只停止 AdsPower Profile，Profile 内的数据保留。下一次同一个真实出口 IP 可以继续使用原 Profile。

## 代理路线

`proxies.local.txt` 每行都必须写完整协议：

```text
http://username:password@host:port
https://username:password@host:port
socks5://username:password@host:port
```

程序把原始协议、主机、端口、用户名和密码交给 AdsPower。带认证代理需要的临时 Node bridge 只用于真实出口 IP 预检查；bridge 地址不会交给 AdsPower。

直连路线也使用 AdsPower Profile，代理字段设置为 `no_proxy`。所以 DIRECT 和代理路线都经过同一套 Profile 租约与清理流程。

## AdsPower API 的边界

程序只通过 Local API 完成这些动作：列出、创建、更新、启动、查看状态、停止和删除 Profile。所有接口响应都要经过校验；HTTP 200 不代表业务成功，AdsPower 返回的非零 code 仍然是失败。

启动成功后只接受带有效 CDP 地址的响应。停止或删除遇到不确定结果时，程序不能立即把 Profile 交给另一个 worker，必须先确认它已经 inactive。

API 地址和响应细节属于 AdsPower 的本地运行环境，不应在配置文件里复制一份固定端口或手写状态。

## Playwright CDP 的限制

CDP 连接和 Playwright 自己启动的浏览器不是同一种模式：

- 不能通过 Playwright 的 `launch()`、`launchPersistentContext()` 或 `newContext()` 创建生产浏览器；
- Profile 的语言、时区、UA、屏幕、Canvas、WebGL、Audio、字体等设置由 AdsPower 管理；
- CDP 默认 Context 不支持启动时的所有 Playwright Context 选项；
- 生产调试保留 Timeline、截图、Console/PageError 和验证码样本；AdsPower CDP 不提供当前实现需要的 HAR，因此程序记录 HAR 不可用，不伪造 HAR 文件。

预约、取消、省份侦察和回执 PDF 都使用同一个 AdsPower runtime 边界。PDF 只在当前 worker 的 AdsPower Context 临时页面中生成，不另起本地浏览器。

## 测试和发布

生产安装只执行验证码环境准备：

```text
npm install
  -> npm run captcha:setup
```

发布包不会下载或携带浏览器。Playwright 作为生产依赖保留，因为它提供 CDP 客户端；`proxy-chain` 作为出口 IP 预检查所需的 Node 依赖保留。

本地 fixture E2E 如果确实需要 Playwright 自己启动测试浏览器，由开发者明确执行：

```powershell
npx playwright install chromium
npm run test:e2e
```

这只是测试准备，不会进入 `postinstall`，也不会让生产路径重新依赖本地 Chromium。发布包检查会拒绝 `.local-browsers`、`ms-playwright`、`chromium-*` 和 `chrome-headless-shell-*` 浏览器产物，同时确认 Playwright 库仍存在。

## 相关代码入口

- `src/browser/adspower/`：AdsPower Local API 和 CDP runtime。
- `src/browser/persistence/`：按真实出口 IP 保存逻辑映射、租约和恢复信息；不保存本地浏览器路径。
- `src/network/`：路线选择、原始代理描述和 Node 预检查 bridge。
- `src/app/live-browser.ts`：预约运行使用的统一浏览器入口。
- `scripts/execute-cancellation.ts`：取消预约入口，复用 AdsPower runtime。
- `src/scout/province-scout.ts`：省份侦察，复用当前 AdsPower 页面。
- `src/receipt/verified-pdf-exporter.ts`：回执 PDF，复用当前 AdsPower Context。

任何新生产功能如果需要浏览器，都必须接入这个 AdsPower runtime，不能重新引入本地启动器、`userDataDir` 或独立的 Playwright Context。
