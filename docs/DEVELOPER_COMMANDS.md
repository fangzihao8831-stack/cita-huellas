# 开发和维护说明

> 安全规则：同一申请人只能保留一个有效预约。切换省份不代表允许再次预约。程序必须先查询官网；发现已有预约后应记录并停止，不得进入最终提交。官网拒绝重复预约只是额外保护，不能作为程序的主要防线。

## 普通用户入口

轻量发布包已经包含 Node 依赖和验证码运行环境，解压并准备本地配置后直接运行：

```powershell
npm start
```

从源码运行时，首次需要 `npm install`；安装结束时会自动下载 Playwright Chromium。再按照 [`../tools/captcha-model/README.md`](../tools/captcha-model/README.md) 使用 Python 3.11 建立验证码 `.venv`。以后同样只运行 `npm start`。

菜单负责开始预约、查看状态、修改网络设置和取消预约。普通用户不需要直接运行底层脚本。

## 每个脚本是干什么的

| 文件 | 人话说明 |
|---|---|
| `scripts/cita.ts` | 中文菜单。询问用户要做什么，再启动对应功能。 |
| `scripts/run-live-batch.ts` | 正式预约入口。读取申请人，分配按顺序轮转的网络路线，打开浏览器并执行预约。 |
| `scripts/execute-cancellation.ts` | 接收预约号和申请人 ID，使用申请人资料进入网页取消。 |
| `scripts/inspect-live-status.ts` | 查看 `applicant.local.json` 中有多少申请人启用或停用。 |
| `scripts/configure-network-mode.ts` | 集中设置的非交互写入器：普通字段用 `--set=<字段路径> --value=<值>`；secret 字段只接受 `--value-env=<环境变量名>`，原子写入 `settings.local.json`。 |
| `scripts/configure-debug-mode.ts` | 开启、关闭或查看统一 Debug 模式。 |
| `scripts/configure-verification-storage.ts` | 旧命令兼容入口；现在与统一 Debug 模式使用同一个开关。 |
| `scripts/recognize-verification.py` | 本地验证码模型入口，由 TypeScript 自动调用。 |
| `scripts/package-lite.mjs` | 构建并验证 Windows 轻量发布包，不参与预约。 |

项目没有人工验证码脚本。验证码截图、识别、填写、刷新和最多四次尝试都在正式流程中自动完成。

## 正式预约调用链

```text
npm start
  -> scripts/cita.ts
  -> scripts/run-live-batch.ts
  -> LiveBatchCoordinator
  -> runApplicantAttempt(applicant, target, route)
  -> LiveAppointmentNavigator + TomaDeHuellasAdapter
  -> OCR / final submit / receipt / Discord
```

实际行为：

1. 直接读取 `applicant.local.json`。
2. 只把 `enabled: true` 的申请人放进队列。
3. `threads` 只控制不同申请人之间的并发；同一申请人由内存活动标记保证不并发。
4. 同一申请人的 `targets` 按配置顺序串行处理。
5. 为每次尝试占用一条直连或代理路线，尝试结束后释放、冷却或禁用。
6. 启动 Playwright 下载的 Chromium：关闭持久档案时每次创建全新 BrowserContext；开启时使用已验证真实出口 IP 对应、串行锁定的档案。
7. 进入公开网站并先查询已有预约。
8. 选择省份、手续、Oficina 和最早符合条件的时间。
9. 自动识别并填写验证码。
10. 在确认页核对摘要，当前尝试最多点击一次最终提交。
11. 网页明确确认后，先把该申请人的同一条 Discord 状态消息改为成功，再取得并验证 PDF，通过 PATCH 把 PDF 附加到原消息。
12. 将已确认申请人的 `enabled` 原子改为 `false`，避免再次预约。

每个已识别的可交互页面最多等待 **15 秒**，并且仍受整次 attempt 的总 deadline 限制；继续前需要控件可见、可用，文本/下拉输入还必须可编辑。Normal 自动运行中，超时会记录具体页面的 `*_CONTROLS_TIMEOUT`、关闭浏览器并把该路线按失败处理，随后轮换下一条路线。只有明确的 `CITA_RUN_UNTIL` 手动检查点（或显式 keep-browser 设置）才保留浏览器供人工查看。

## 并发和网络路线

统一设置中的 `concurrentBrowsers` 是活动浏览器上限；`caseLimit` 默认 `null`（全部），只限制新预约，恢复已有/未知结果、PDF 修复等安全工作始终绕过它。`attemptIntervalSeconds` 是相邻浏览器的**启动间隔**：默认 15 秒时按 0、15、30、45 秒启动，前面的浏览器不必结束，仍可并行。

路线按配置顺序循环：

```text
DIRECT -> PROXY_1 -> PROXY_2 -> ... -> DIRECT
```

不包含直连的模式从 `PROXY_1` 开始。程序会跳过：

- `IN_USE`：正在被另一个浏览器使用；
- `COOLDOWN`：限流、拒绝或目标超时后的暂时冷却；
- `DISABLED`：本次进程中已判定无响应的代理。

没有可用路线时，批次等待 `cycleDelaySeconds` 后重新检查。路线占用和冷却只在当前进程内保存；程序重启后重新开始。

`proxies.local.txt` 按行读取。没有协议时使用 `settings.local.json` 的 `network.proxyType`；完整 URL 必须与该类型一致。带认证的 HTTP/HTTPS 和 SOCKS5 会先建立本机无认证桥接，Chrome 只看到回环地址，不会在启动参数中携带代理密码。

## 浏览器身份和隔离

相关文件：

- `src/browser/profile/interactive-chromium.ts`：直接启动 Playwright 下载的 Chromium，不查找系统 Google Chrome。
- `src/browser/profile/stealth-chromium.ts`：唯一的生产启动入口；合并默认 profile，并统一供预约、侦察和 PDF 渲染使用。
- `src/browser/profile/stable-live-profile.ts`：固定 `es-ES`、`Europe/Madrid` 和 `viewport: null`，忽略 Playwright 的 `--enable-automation` 默认参数。
- `src/browser/profile/native-live-context.ts`：创建 Context，并拒绝覆盖身份字段。
- `src/runtime/run-browser-context.ts`：创建运行 Context；持久档案启用时交给真实出口 IP 的档案注册表与独占锁管理。

当前实现不随机伪造指纹，而是使用当前电脑真实的：

- 操作系统；
- Playwright Chromium 版本；
- 屏幕和 DPR；
- GPU；
- 字体；
- 插件。

生产 Context 禁止覆盖 UA、Client Hints、屏幕、DPR、移动设备和触摸字段；代理切换不会改变其余本机身份。

### 持久档案规则

统一设置默认值：`profiles.enabled: true`、`profiles.maxProfiles: 25`。出口 IP 变化时按实际出口 IP 自动切换或创建对应 Profile。

- 档案只按**已验证的真实出口 IP**匹配，不按申请人、代理端口或路线匹配；相同 IP 复用同一份 Cookie、网站存储和 HTTP 磁盘缓存。
- 真实出口 IP 是程序通过当前路线请求 Cloudflare `https://www.cloudflare.com/cdn-cgi/trace` 得到的 `ip`；不是代理文本中的主机，也不是目标网站跳转后的地址。
- 启动时只经上述 Cloudflare trace 查询验证出口 IP，因此会增加少量网络流量。验证到新 IP 时会切换到该 IP 原有档案或创建新档案。
- 同一物理档案同一时间只能被一个浏览器打开；正常结束必须 `context.close()`，关闭重开后仍可复用磁盘缓存。进程异常时操作系统释放独占锁。
- `profiles.maxProfiles` 是全局可用档案槽位数。超过时只清理最久未使用且未锁定的档案。
- LRU 表示先清理“最久没有使用”的档案；已锁定（正在使用）的档案绝不删除。如果代理频繁换出口 IP，会更快轮换掉旧档案。
- `profiles.enabled: false` 时每次都是 fresh Context，不保留 Cookie 或 HTTP 缓存。

持久档案仅用于状态连续和减少重复静态资源下载；它不绕过验证码、限流、访问控制或网站的检测规则。

浏览器由 Playwright 直接管理，正常关闭时同时结束对应的 Chromium 进程。

启动时会显式传入 `--lang=es-ES`。`navigator.webdriver` stealth 模块会在启动前加入 `--disable-blink-features=AutomationControlled`，不会重复写入该参数。
任何 `channel` 或 `executablePath` 覆盖都会被拒绝，因此缺少 Playwright Chromium 时会直接报告安装问题，不会悄悄启动系统 Chrome。

## 什么时候会再次尝试申请人

只要申请人仍为 `enabled: true`，下列情况会在等待后重试：

- 暂时没有时间；
- 代理无响应；
- 网站返回限流或拒绝；
- 网站超时；
- 当前页面无法安全识别。

网站发现已有预约或本次预约得到明确确认时，都会停用申请人，避免再次提交。确认后的 PDF/Discord 处理失败不会重新启用申请人。

当前轻量版没有 `state.sqlite` 或其他持久数据库，也没有持久化任务/路线租约、fencing token、Discord outbox 或 PDF 恢复队列。批次锁位于 `%LOCALAPPDATA%\cita-huellas-assistant\live\batch-run.lock`；队列、路线占用和冷却只在内存中。

## 申请人和 Oficina

旧配置继续有效：

首次没有 `settings.local.json` 时，程序会从旧 `network.local.json`、`debug.local.json` 和受支持的 `.env` 键迁移一次。迁移后统一文件具有最高优先级，旧文件保留但不再覆盖。申请人文件和代理列表仍独立保存。集中菜单的中文说明、默认值、范围、秘密掩码和 JSON annotation 都来自同一个字段目录。

```json
{
  "province": "Soria",
  "procedure": "toma_huellas"
}
```

这表示接受 Soria 的任意 Oficina。

多省份或指定 Oficina 使用：

```json
{
  "targets": [
    {
      "province": "Soria",
      "offices": ["OFICINA 1", "OFICINA 2"]
    },
    {
      "province": "Burgos",
      "offices": ["ANY"]
    }
  ]
}
```

规则：

- `targets` 按数组顺序串行尝试；
- 空数组或 `ANY` 表示接受该省任意 Oficina；
- 具体 Oficina 配置只接受列表中的名称；
- 当前没有完整 Oficina 目录，名称必须以网页实际显示为准。

## 最终提交

最终按钮由一次性内存 dispatcher 控制，一个 attempt 只能领取一次点击资格。网页返回确认页时解析预约号；结果不明确时返回 `UNKNOWN_COMMIT_RESULT`，不能在同一个 attempt 再次点击。

当前轻量版没有跨进程提交数据库。重启后依靠网页的“查询已有预约”步骤防止重复；因此不能跳过已有预约查询，也不能在无法识别的页面猜测操作。

## PDF 和 Discord

网站的“下载”有时会打开新页面。正式流程会：

1. 从确认页点击回执/打印入口；
2. 等待新页面或下载响应；
3. 新页面有唯一下载按钮时读取实际收到的 PDF；
4. 新页面本身是打印回执时，从同一个已加载页面生成 PDF；
5. 校验 PDF 结构、预约号、业务文字和哈希；
6. 保存到 `output/pdf`；
7. 启用 Discord 时发送姓名、预约号和经过验证的 PDF。

程序不会使用截图代替 PDF。

已验证 PDF 无论 Normal 还是 Debug 都保存，并且不属于诊断清理对象。Debug 总开关只统一控制 HAR、Timeline、页面截图、Console/PageError 与验证码样本。

Discord 严格只使用 `DISCORD_WEBHOOK_URL`；旧的 `DISCORD_LIVE_WEBHOOK_URL` / `DISCORD_BOOKED_WEBHOOK_URL` 不再作为运行时回退，旧 `.env` 必须显式迁移到新键。每个申请人固定一条消息，运行状态、发现时段和网站确认都 PATCH 原消息；PDF 生成后以 multipart PATCH 附加到同一条消息。PDF 附加任务会持久保存并在重启后重试；失败时状态卡不会误报“PDF 已附加”。

## 取消预约

菜单流程：

1. 手动输入预约号；
2. 多个申请人时输入 `applicant.local.json` 中的申请人 ID，只有一个时可留空；
3. 精确输入 `确认取消`；
4. 通过 `CITA_CANCELLATION_LOCATOR` 和可选的 `CITA_CANCELLATION_APPLICANT_ID` 调用 `scripts/execute-cancellation.ts`。

取消脚本不读取数据库或历史确认记录，也不写本地取消状态。它只使用预约号、申请人资料及该申请人的第一个目标省份/手续。`enabled: false` 的申请人仍可取消。

网页结果不明确时不会报告成功。正式预约不会自动取消；真实测试创建预约后，测试人员必须明确运行取消功能清理。

当前取消脚本只运行一次连接，不会像批次预约那样在多条路线之间自动轮换。

## 网页变化诊断

程序现在使用统一的 Normal / Debug 模式：

- **Normal（默认）**：不保存 HAR、Run Timeline、页面诊断截图、Console/PageError 原文或验证码图片，减少运行和磁盘开销；
- **Debug**：一次开启上述全部本地诊断材料。

使用命令：

```powershell
npm run debug:on
npm run debug:off
npm run debug:status
```

旧的 `npm run verification:on`、`verification:off` 和 `verification:status` 仍可使用，但只是上述 Debug 命令的兼容别名，不再单独控制验证码图片。Normal 模式下不会出现“验证码保存已开启但实际不保存”的状态。

命令把设置写入项目根目录的 `debug.local.json`。该文件已被 Git 忽略。每次 attempt 开始时读取一次设置；运行中修改模式不会改变已经启动的 attempt，需要重新开始一次运行。

Debug 模式保存：

| 目录 | 内容 |
|---|---|
| `reports/network-har/` | 完整 HAR，包括嵌入的请求和响应内容 |
| `reports/run-timelines/` | 每个 attempt 的 `.jsonl` 时间线 |
| `reports/run-timelines/*-screens/` | 允许截图的页面状态对应的全页截图 |
| `reports/verification-samples/` | 验证码识别时使用的图片 |

Run Timeline 包括：

- 页面识别状态、当前路径和最终结果；
- DOM 控件结构的哈希，以及新增和消失的控件；
- 请求方法、资源类型、目标路径、状态码和响应类型等元数据；
- 请求正文的长度和哈希，不在 Timeline 中保存正文原文；
- Console warning/error 的可读原文、内容哈希和来源位置；
- PageError 的错误名称、可读消息和可读堆栈；
- 每个观察到的页面状态对应的全页截图。

Console 和 PageError 原文会过滤控制字符，并限制为最多约 4,000 个字符。Debug 截图会保存每一个观察到的页面状态，包括屏幕上可见的输入字段和内容；时间线不会因 `SENSITIVE_STATE` 跳过截图。Run Timeline 不是完整 DOM 副本；需要查看请求或响应正文时使用对应 HAR。

网页出错时，按同一个 attempt 对照 Timeline、截图和 HAR，重点查看页面状态、当前路径、最后的提交响应、Console/PageError，以及页面是否多出 checkbox、按钮或确认步骤。未知页面只记录诊断并停止当前尝试，不猜测按钮，也不点击最终提交。

**隐私提醒：** `reports/` 只能作为本机调试资料。HAR 可能包含 Cookie、会话、申请资料和完整响应；Timeline、Console/PageError、截图和验证码图片也可能暴露身份或验证信息。截图遮盖输入框不代表整个文件已经脱敏。分享前必须逐项检查并删除或遮盖敏感值。

## 测试和发布

```powershell
npm run typecheck
npm test
npm run test:e2e
npm run build
npm run build:lite
npm run package:lite
```

`npm test` 检查代码逻辑和本地浏览器 fixture。`npm run test:e2e` 会真正启动 Playwright 浏览器并操作本地 DOM，但不会访问真实预约网站。

修改网页步骤、验证码、最终提交、取消或 PDF 后，还必须实际运行真实网站，并在失败时检查请求和 DOM。真实测试如果创建了预约，结束后必须明确取消。

轻量包：

```text
output/cita-huellas-assistant-lite/
output/cita-huellas-assistant-lite.zip
output/cita-huellas-assistant-lite.report.json
```

打包过程会编译运行代码、安装仅生产依赖、构建最小 Python OCR 环境、验证模型与标注样本、验证菜单、检查不应进入发布包的文件，并生成 SHA-256 报告。

## 可删除的生成文件

确认没有 Cita 进程运行后，以下内容可以重新生成：

- `tmp/`
- `reports/`
- `dist/`
- `coverage/`
- `playwright-report/`
- `test-results/`
- `.playwright-mcp/`
- `.mypy_cache/`
- `.ruff_cache/`
- `output/cita-huellas-assistant-lite/` 解包目录
- `%TEMP%\cita-*`
- 本项目测试产生的 `%TEMP%\province-matrix-*` 等固定前缀目录

不要把这些与正式产物混在一起删除。应保留：

- `output/pdf/` 及其中的 `.receipt-owners`；
- `output/cita-huellas-assistant-lite.zip`；
- `output/cita-huellas-assistant-lite.report.json`；
- `node_modules/`，除非准备重新执行 `npm install`；
- `tools/captcha-model/.venv/`，除非准备重新构建 OCR 环境。
