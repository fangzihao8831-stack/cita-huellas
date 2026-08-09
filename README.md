# Cita Huellas Assistant

这是一个在单机上运行的西班牙预约程序。它使用 TypeScript、Playwright、系统安装的 Google Chrome、统一的 stealth 浏览器层和本地 OCR，自动处理申请人队列、网页填写、验证码、最终提交、PDF 回执和 Discord 通知。

## 运行环境

- Windows
- Node.js 24
- npm
- 系统已安装 Google Chrome

### 使用轻量发布包

解压 `cita-huellas-assistant-lite.zip` 后，依赖和验证码运行环境已经包含在包里。不要再次运行 `npm install`，准备好本地配置后直接运行：

```powershell
npm start
```

### 从源码运行

首次运行源码时：

```powershell
npm install
```

然后按照 [`tools/captcha-model/README.md`](tools/captcha-model/README.md) 使用 Python 3.11 建立本地 `.venv`。以后只需运行：

```powershell
npm start
```

## 本地配置

程序从项目根目录读取：

- `applicant.local.json`：申请人资料和是否启用。
- `network.local.json`：网络模式、代理类型、并发数、冷却和循环等待时间。
- `proxies.local.txt`：代理列表。
- `verification.local.json`：是否临时保存验证码图片。
- `.env`：Discord Webhook 等本机设置。

这些文件包含本地资料，不会进入 Git 或轻量发布包。

### 申请人

最小配置：

```json
{
  "applicants": [
    {
      "id": "client-001",
      "enabled": true,
      "fullName": "<姓名>",
      "documentType": "NIE",
      "documentNumber": "<证件号码>",
      "email": "<邮箱>",
      "phone": "<电话>",
      "nationality": "China",
      "province": "Soria",
      "procedure": "toma_huellas"
    }
  ]
}
```

没有 `targets` 时，程序使用 `province`，并接受该省任意 Oficina。需要多个省份或指定 Oficina 时可以写：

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

同一申请人的目标始终按数组顺序串行尝试。空 `offices` 或 `ANY` 表示接受该省任意 Oficina。目前仓库没有完整 Oficina 目录，具体名称以网页实际显示为准。

### 网络和代理

可以把 `network.example.json` 复制为 `network.local.json`，也可以在 `npm start` 的“集中设置”中选择网络模式和代理类型。

`proxies.local.txt` 每行一个代理，按文件顺序轮转。支持：

```text
地址:端口
用户名:密码@地址:端口
http://用户名:密码@地址:端口
socks5://用户名:密码@地址:端口
```

完整 URL 必须与 `network.local.json` 选择的代理类型一致。带认证的 HTTP/HTTPS 和 SOCKS5 会先经过本机桥接，再交给 Chrome；代理密码不会放进 Chrome 启动参数。

包含直连的模式会先使用直连，再按代理文件顺序轮转。正在使用、冷却或已禁用的路线会被跳过；没有可用路线时，程序等待 `cycleDelaySeconds` 后再检查。

## 日常使用

运行：

```powershell
npm start
```

中文菜单提供：

1. 开始运行
2. 查看状态
3. 集中设置
4. 取消预约

选择“开始运行”后，再选择：

- 完成整个流程；
- 资料已填、准备申请；
- 发现可选时间；
- 验证码前；
- 最终提交前。

然后选择处理全部已启用申请人、只处理 1 个或处理前 N 个。`threads` 只允许不同申请人并发；同一申请人不会同时进入两个浏览器。

选择中途停止时，程序仍使用同一个正式流程；到达指定页面后停止本批次并自动关闭当前浏览器。“最终提交前”或更早的停止点不会点击最终提交，也不会把申请人设为 `enabled: false`。

## 正式预约会做什么

1. 读取所有 `enabled: true` 的申请人。
2. 为本次尝试分配直连或代理路线。
3. 启动系统 Chrome，并创建全新的空 BrowserContext；Cookie、LocalStorage 和会话互相隔离。
4. 所有运行时 Chromium 入口统一启用 stealth，并保持固定的西班牙语浏览器身份；不会为每次尝试随机生成 UA 或伪造屏幕尺寸。
5. 查询网站是否已经存在预约，避免创建第二个预约。
6. 选择省份、手续、Oficina 和最早符合条件的时间。
7. 自动截图、识别、填写验证码，识别失败时按现有规则刷新并重试。
8. 在最终确认页核对资料，并且最多点击一次最终提交。
9. 网页确认后，尝试取得、验证并保存 PDF，再发送可选 Discord 通知。
10. 将已确认申请人的 `enabled` 原子改为 `false`，防止再次预约。

PDF 和 Discord 属于确认后的处理。当前版本没有数据库、Discord outbox 或 PDF 恢复队列；如果这一步失败，程序会记录 `PDF_OR_DISCORD_FAILED`，但仍会保持 `enabled: false`，避免重复预约。此时应人工检查网页预约、`output/pdf` 和 Discord，不能把申请人直接重新启用后再次提交。

PDF 保存到：

```text
output/pdf/
```

网站有时会先打开打印/回执新页面，而不是触发普通下载。程序会读取新页面收到的真实 PDF；如果该页面本身就是可打印回执，则从同一个已加载页面生成 PDF。它不会用截图冒充 PDF。

## 取消预约

运行 `npm start`，选择：

```text
4. 取消预约
```

然后：

1. 手动输入预约号；
2. 配置多个申请人时输入 `applicant.local.json` 中的申请人 ID，只有一个申请人时直接回车；
3. 精确输入 `确认取消`。

取消程序不读取数据库，也不会自动选择“最新预约”。它使用该申请人的资料及第一个目标省份/手续进入网站。申请人即使已经是 `enabled: false` 也可以取消。网页没有明确确认时，程序不会把结果当作取消成功；取消成功后当前版本也不会写入本地取消历史。

正式预约成功后不会自动取消。只有用户明确选择取消功能时才会取消。当前取消流程不会在多条网络路线之间自动轮换；如果网站拒绝当前连接，应停止并稍后重试，不能假定预约已经取消。

## 重启和持久状态

当前轻量版本没有 `state.sqlite`。程序重启后重新读取 `applicant.local.json`、网络配置和网站现状。申请人启用状态会保存在 JSON 中；代理占用、冷却和失败状态只存在于当前进程，重启后重新开始。

## Discord 和隐私

把 `.env.example` 复制为 `.env`，配置 Discord Webhook，并把 `DISCORD_NOTIFICATIONS_ENABLED` 设为 `1`。当前正式流程只会在预约确认后使用 `DISCORD_BOOKED_WEBHOOK_URL`，消息包含姓名、预约号和经过验证的 PDF。`DISCORD_LIVE_WEBHOOK_URL` 目前只会被读取和校验，还没有接入运行状态发送流程。

本地配置、代理密码、PDF、运行报告和临时文件都被 Git 忽略。不要把 `.env`、`applicant.local.json`、`proxies.local.txt` 或 `output/pdf` 提交或分享。

## 测试和打包

```powershell
npm run typecheck
npm test
npm run test:e2e
npm run build
npm run build:lite
npm run package:lite
```

`npm run test:e2e` 会实际启动浏览器并操作本地 fixture DOM，但不会代替真实网站测试。修改网页步骤、验证码、最终提交、取消或 PDF 后，仍需实际运行网站并检查请求和 DOM。真实测试如果创建了预约，测试结束后必须明确取消；正式运行不会自动取消。

轻量发布产物：

```text
output/cita-huellas-assistant-lite/
output/cita-huellas-assistant-lite.zip
output/cita-huellas-assistant-lite.report.json
```

发布 ZIP 面向 Windows，要求 Node.js 24 和系统 Google Chrome。Node 依赖及验证码运行时已经随包附带，解压后不要再次安装依赖。

更详细的维护说明见 [`docs/DEVELOPER_COMMANDS.md`](docs/DEVELOPER_COMMANDS.md)。浏览器身份方案的背景见 [`docs/playwright-browser-profiles-research.md`](docs/playwright-browser-profiles-research.md)。
