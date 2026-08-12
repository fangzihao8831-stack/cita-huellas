# 开发和维护说明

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
| `scripts/configure-network-mode.ts` | 修改直连/代理模式、代理类型、并发和等待设置。 |
| `scripts/configure-verification-storage.ts` | 控制是否临时保存验证码图片，方便调试 OCR。 |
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
6. 启动 Playwright 下载的 Chromium，为每次尝试创建全新的空 BrowserContext。
7. 进入公开网站并先查询已有预约。
8. 选择省份、手续、Oficina 和最早符合条件的时间。
9. 自动识别并填写验证码。
10. 在确认页核对摘要，当前尝试最多点击一次最终提交。
11. 网页明确确认后，尝试取得并验证 PDF，再发送可选 Discord 通知。
12. 将已确认申请人的 `enabled` 原子改为 `false`，避免再次预约。

## 并发和网络路线

路线按配置顺序循环：

```text
DIRECT -> PROXY_1 -> PROXY_2 -> ... -> DIRECT
```

不包含直连的模式从 `PROXY_1` 开始。程序会跳过：

- `IN_USE`：正在被另一个浏览器使用；
- `COOLDOWN`：限流、拒绝或目标超时后的暂时冷却；
- `DISABLED`：本次进程中已判定无响应的代理。

没有可用路线时，批次等待 `cycleDelaySeconds` 后重新检查。路线占用和冷却只在当前进程内保存；程序重启后重新开始。

`proxies.local.txt` 按行读取。没有协议时使用 `network.local.json` 的 `proxyType`；完整 URL 必须与该类型一致。带认证的 HTTP/HTTPS 和 SOCKS5 会先建立本机无认证桥接，Chrome 只看到回环地址，不会在启动参数中携带代理密码。

## 浏览器身份和隔离

相关文件：

- `src/app/interactive-chromium.ts`：直接启动 Playwright 下载的 Chromium，不查找系统 Google Chrome。
- `src/browser/stealth-chromium.ts`：唯一的生产启动入口；合并默认 profile，并统一供预约、侦察和 PDF 渲染使用。
- `src/browser/stable-live-profile.ts`：固定 `es-ES`、`Europe/Madrid` 和 `viewport: null`，忽略 Playwright 的 `--enable-automation` 默认参数。
- `src/browser/native-live-context.ts`：创建 Context，并拒绝覆盖身份字段。
- `src/runtime/run-browser-context.ts`：绑定 run/case，拒绝导入 `storageState`。

每次尝试都会得到新的 Context、Cookie、LocalStorage、IndexedDB 和会话。当前实现不随机伪造指纹，而是使用当前电脑真实的：

- 操作系统；
- Playwright Chromium 版本；
- 屏幕和 DPR；
- GPU；
- 字体；
- 插件。

生产 Context 禁止覆盖 UA、Client Hints、屏幕、DPR、移动设备和触摸字段。同一 applicant 只通过 ID 的哈希稳定选择明暗主题；代理切换不会改变其余本机身份。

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

当前 `publishApplicantConfirmationBestEffort` 会记录但吞掉确认后的 PDF/Discord 错误。网页预约已经确认时，程序仍返回 `CONFIRMED` 并停用 applicant，以免重新预约。没有自动 PDF/Discord 恢复队列；看到 `PDF_OR_DISCORD_FAILED` 时必须人工核对网页、`output/pdf` 和 Discord。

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

正式流程会把不含输入值的 DOM 结构变化写到：

```text
reports/page-changes/
```

网页出错时应实际查看：

- 主文档请求的 HTTP 状态；
- 当前 URL 路径；
- 页面识别状态；
- DOM 中新增和消失的控件；
- 是否出现省份特有的 checkbox、按钮或额外确认页。

未知页面只记录诊断并停止当前尝试，不猜测按钮，也不点击最终提交。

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
