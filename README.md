# Cita Huellas Assistant

这是一个使用 TypeScript、Playwright 和 Google Chrome 运行西班牙预约流程的项目。

这份 README 同时是给第一次接触项目的人和 Agent 使用的操作手册。先看“常用入口”，再根据需要查看完整指令和参数。

## 唯一标准页面流程

用户只运行这一条：

```powershell
npm start
```

每次都固定使用同一条完整链路：读取已准备任务、创建新的隔离浏览器上下文、
生成并注入新的 fingerprint、打开真实页面、填写资料、选择最早时间、进入
verification、继续后续页面并记录结果。官方运行命令后面不附加任何参数。

名称带 `test:` 或 `watch:` 的指令只是开发检查工具，不是另一种页面流程，也不作为
用户运行入口。

## Debugging 参数

只有明确进行 debugging 时，开发检查工具才可以使用额外参数。它们不会改变
`npm start` 这个唯一官方入口。

旧式调试参数的写法是：

```powershell
npm run 调试指令 -- 调试参数
```

中间单独的 `--` 只负责把后面的调试参数交给调试程序。

| 调试参数 | 用途 |
|---|---|
| `--to-captcha` | 调试运行到 verification 页面。 |
| `--any-office` | 调试时不限定办公室。 |
| `--provinces=Asturias` | 只调试指定省份。 |
| `--count=3` | 调试指定数量的省份。 |

规则：

- 用户只说“跑”时，只执行 `npm start`。
- 只有用户明确说“debugging”或“调试”时，才使用调试指令和参数。
- 调试参数不能附加在 `npm start` 后面。

## 我现在应该运行哪一个指令

| 你想做什么 | 使用的指令 |
|---|---|
| 第一次安装依赖 | `npm install` |
| 只查看公开页面结构，不使用申请人资料 | `npm run test:live-structure -- --headed` |
| 用一个随机省份安全检查真实流程 | `npm run test:live-random-5 -- --count=1` |
| 指定省份安全检查真实流程 | `npm run test:live-random-5 -- --provinces=Asturias` |
| 配置使用本机网络还是代理 | `npm run network:setup` |
| 开启 verification 图片临时保存 | `npm run verification:on` |
| 关闭 verification 图片临时保存 | `npm run verification:off` |
| 持续自动检查已启用申请人的省份 | `npm run watch:live-auto` |
| 准备申请人资料 | `npm run prepare:private-data` |
| 准备一次正式任务 | `npm run prepare:live-case` |
| 运行标准页面流程 | `npm start` |
| 查看正式任务状态 | `npm run status:live` |
| 准备取消当前已确认预约，停在最终取消前 | `npm run cancel:prepare` |
| 执行当前已确认预约的最终取消 | `npm run cancel:execute` |
| 检查代码是否正常 | `npm run test:offline` |

## 第一次使用

### 1. 准备运行环境

推荐使用本项目已经验证过的环境：

- Windows
- Node.js 24
- npm
- 已安装 Google Chrome

安装项目依赖：

```powershell
npm install
```

正式流程使用本机安装的 Google Chrome。只有运行 Playwright 端到端测试时，如果终端提示缺少 Playwright 浏览器，再执行：

```powershell
npx playwright install chromium
```

### 2. 填写申请人资料

申请人资料放在项目根目录的 `applicant.local.json`。这个文件已经被 Git 忽略，不会作为普通代码文件提交。

结构如下，尖括号里的文字必须换成实际内容：

```json
{
  "applicants": [
    {
      "id": "<内部编号>",
      "enabled": true,
      "fullName": "<姓名>",
      "documentType": "NIE",
      "documentNumber": "<证件号码>",
      "email": "<邮箱>",
      "phone": "<电话号码>",
      "nationality": "<国籍>",
      "province": "Asturias",
      "procedure": "toma_huellas"
    }
  ]
}
```

每个字段的意思：

| 字段 | 意思 |
|---|---|
| `id` | 项目内部识别申请人的稳定编号。不同申请人不能重复。 |
| `enabled` | `true` 表示本次启用，`false` 表示暂时不使用。 |
| `fullName` | 申请人的完整姓名。 |
| `documentType` | 证件类型，例如 `NIE`。 |
| `documentNumber` | 证件号码。 |
| `email` | 接收预约信息的邮箱。 |
| `phone` | 联系电话。 |
| `nationality` | 国籍。 |
| `province` | 目标省份。当前正式任务准备程序要求是 `Asturias`。 |
| `procedure` | 要办理的事项，建议使用下表里的简短代码。 |

可以同时把多个申请人的 `enabled` 设为 `true`。程序会按照
`network.local.json` 中的 `threads` 数量并发运行，其余申请人公平排队。
同一个申请人不会同时出现在两个浏览器里。

- 3 个启用申请人、`threads: 1`：按队列逐个运行，走完 A、B、C 后再回到 A。
- 3 个启用申请人、`threads: 2`：先同时运行两个，任一 worker 空闲后立即接手第三个。
- 1 个启用申请人、`threads: 2`：只会打开一个浏览器，不会重复运行同一个人。

取得真实预约代码并确认命名 PDF 已经写入 `output/pdf/` 后，程序会自动把对应申请人的 `enabled` 改成 `false`，
其他仍为 `true` 的申请人继续运行。全部变成 `false` 后程序自动结束。

每次正式运行会创建新的隔离浏览器上下文和新的随机指纹，不会沿用上一个申请人的 Cookie。

支持的 `procedure` 简短代码：

| 办理事项 | `procedure` |
|---|---|
| 按指纹及制卡 | `toma_huellas` |
| 领取外国人身份证（TIE） | `recogida_tie` |
| 庇护申请 | `solicitud_asilo` |
| 庇护申请人证件签发或续期 | `documentos_asilo` |
| 领取红卡（国际保护） | `recogida_tarjeta_roja` |
| NIE 证明及号码分配 | `certificados_nie` |
| 姓名一致证明 | `certificados_concordancia` |
| 邀请函 | `carta_invitacion` |
| 旅行证件 | `titulos_viaje` |
| 警察局手续咨询 | `informacion_comisaria` |
| 登记证 | `cedula_inscripcion` |
| 无国籍身份申请 | `solicitud_apatrida` |
| 无国籍申请证件签发或续期 | `documentos_apatrida` |
| 乌克兰临时保护申请 | `proteccion_temporal_ucrania` |
| 乌克兰冲突流离失所者卡 | `tarjeta_conflicto_ucrania` |

如果网站以后出现表格里没有的新手续，也可以把网站下拉框里的完整文字填入 `procedure`。

### 3. 加密并准备资料

先把 `applicant.local.json` 转成项目运行时使用的加密资料：

```powershell
npm run prepare:private-data
```

再准备一次正式任务所需的加密任务、密钥和本地状态：

```powershell
npm run prepare:live-case
```

正常情况下，修改申请人资料以后需要重新执行这两条指令。如果已经用同一个 `id` 建立过持久化正式任务，再修改该申请人的身份字段，程序会拒绝把新资料覆盖到旧任务上；这种情况应使用新的申请人 `id`。
准备结果会保存申请人资料指纹；`npm start` 会在打开浏览器前重新核对，防止同一个 `id`
修改资料后误跑旧任务。显式重新执行 `prepare:live-case` 时，也会为仍启用且仅授权已过期的旧任务续期。

### 4. 先做不提交的检查

建议先用一个随机省份运行：

```powershell
npm run test:live-random-5 -- --count=1
```

它会打开真实 Chrome 和真实网页，但最终提交被强制禁止。

### 5. 运行标准页面流程

```powershell
npm start
```

这是唯一的用户页面流程入口。它会持续处理所有启用的申请人，直到全部预约成功、
线路全部失效或你按 `Ctrl+C` 停止。流程满足条件时，它可能为每个启用申请人分别提交一次申请。
同一时间只允许一个 `npm start` 批次；重复启动会直接显示 `BATCH_ALREADY_RUNNING`，
不会突破 `threads` 限制。

运行以后查看状态：

```powershell
npm run status:live
```

### Discord 双频道通知

项目根目录的 `.env` 控制两个互不混用的 Discord 频道：

- `DISCORD_LIVE_WEBHOOK_URL`：只发浏览器的真实运行情况，例如当前进入哪个页面、没有名额、被网站拒绝、线路超时、网站异常、卡住和恢复。这里不发申请人的姓名、证件号、联系方式或 PDF。
- `DISCORD_BOOKED_WEBHOOK_URL`：只发本次程序真正新建成功的预约。预约必须已经持久化，公开回执必须是可解析、包含对应预约号的 PDF，之后才会发送预约详情和该 PDF 附件。

把 `.env.example` 里的 Discord 配置复制到本机 `.env`，填写两个 Webhook 后开启：

```dotenv
DISCORD_NOTIFICATIONS_ENABLED=1
DISCORD_LIVE_WEBHOOK_URL=https://discord.com/api/webhooks/填写第一个频道
DISCORD_BOOKED_WEBHOOK_URL=https://discord.com/api/webhooks/填写第二个频道
DISCORD_BROWSER_STUCK_SECONDS=30
DISCORD_BROWSER_REPEAT_SECONDS=300
DISCORD_WEBHOOK_TIMEOUT_MS=10000
DISCORD_WEBHOOK_MAX_RETRIES=5
DISCORD_WEBHOOK_RETRY_BASE_MS=1000
```

| 配置 | 作用 |
|---|---|
| `DISCORD_NOTIFICATIONS_ENABLED` | `1` 开启两个频道，`0` 全部关闭。开启时两个 Webhook 都必须存在。 |
| `DISCORD_BROWSER_STUCK_SECONDS` | 同一页面多久没有变化才报告“卡住”；默认 30 秒。 |
| `DISCORD_BROWSER_REPEAT_SECONDS` | 同类故障在多久内不重复刷屏；默认 300 秒，设为 `0` 表示不抑制。 |
| `DISCORD_WEBHOOK_TIMEOUT_MS` | 每次 Discord 请求的最长等待时间；默认 10000 毫秒。 |
| `DISCORD_WEBHOOK_MAX_RETRIES` | 实时状态消息遇到超时、限流或 Discord 服务器错误时最多重试几次；默认 5 次。预约成功消息每次只请求一次，失败后由持久化待发队列按时间重新发送，避免发送租约被长时间请求占用。 |
| `DISCORD_WEBHOOK_RETRY_BASE_MS` | 重试等待的起始时间；默认 1000 毫秒，之后逐次增加。 |

第二频道不会因为进入确认页就提前发送，也不会为恢复出来的旧预约、没有最终提交的任务、失败或损坏的 PDF 发送成功通知。待发通知会加密保存在现有 SQLite 状态库中；Discord 临时不可用、程序重启或没有启用申请人时，`npm start` 仍会继续补发。相同回执任务在本地只建立一条待发记录。Discord Webhook 本身不提供幂等键；如果 Discord 已收到消息但网络响应丢失，极少数情况下远端可能看到重复消息，本地状态库不会主动为同一回执建立第二条通知。

### 6. 准备取消已确认的预约

```powershell
npm run cancel:prepare
```

这个指令只处理当前加密状态中已经确认的预约。它会：

1. 创建新的隔离浏览器上下文并从公开入口重新开始；
2. 使用当前申请人的资料走到预约操作页面；
3. 只点击唯一的 `Anular Cita`；
4. 在前面的身份页面填写当前申请人的 NIE，再从已保存的确认结果读取预约号并填写取消查询页；
5. 立即读取预约号输入框，再稍等后重新读取，确认网页没有自动清空；
6. 点击 `Consultar` 找到对应预约，保留浏览器并停在最终取消操作之前。

它不会点击最终的取消或确认按钮，也不会把任务状态改成 `CANCELLED`。浏览器保留期间可以人工检查；关闭该 Chrome 窗口或在终端按 `Ctrl+C` 后，临时浏览器上下文会被清理。

自动检查时可以临时设置 `CANCEL_KEEP_BROWSER_OPEN=0`，这样核对完取消准备结果后会自动关闭浏览器；普通运行默认保留浏览器。

成功时会输出 `CANCELLATION_PREPARED`，并明确显示
`finalCancellationClicked: false`。失败时会区分没有进入操作页、没有找到
`Anular Cita`、没有找到预约号或 NIE 输入框、填写失败、填写后被网页清空。

### 7. 最终取消已确认预约

```powershell
npm run cancel:execute
```

此指令会重复上面的检查，然后点击最终 `Aceptar`。只有页面离开最终确认页并显示
预约已取消的结果时，才输出 `CANCELLATION_CONFIRMED` 和
`finalCancellationClicked: true`。

## 预约回执文件名

成功保存的预约回执是真正可以打开的 PDF，位置是 `output/pdf/`，命名格式为：

```text
cita-姓名-预约代码.pdf
```

例如：`output/pdf/cita-zihao-fang-x76df4es.pdf`。
程序仍会在操作系统应用数据目录保留一份加密内部归档，用于 PDF 丢失后的恢复；
用户看到的 `output/pdf/*.pdf` 不是 JSON。
如果网站给出的回执是完整 HTML 页面，程序会在禁用脚本和外部网络请求的本地打印页面中把它转换成真正的 PDF；
只有最终文件能被 PDF 解析器完整打开、至少有一页、正文包含对应预约代码和预约确认内容，
而且不是登录失效、拒绝访问或下载失败页面时，申请人才会被停用。
不同预约即使清理后的姓名和代码碰巧形成同一个文件名，也会自动加短哈希后缀，互不覆盖。
即使申请人已经是 `enabled: false`，`npm start` 也会先检查其已确认预约；公开 PDF 被删除时，
会从项目外的加密归档重新生成，不会再次预约。

## 指令为什么有 `test`

例如：

```powershell
npm run test:live-random-5
```

这里的 `test` 表示“检查流程”，不是说它使用假的浏览器。这个指令仍然会打开真实 Chrome、访问真实网页，但它有硬性保护，不允许最终提交。

这些检查指令不属于标准页面流程。标准页面流程始终使用 `npm start`。

## 完整指令表

### 正式运行相关

| 指令 | 用途 | 会不会最终提交 |
|---|---|---|
| `npm run prepare:private-data` | 将本地申请人 JSON 转成加密资料。 | 不会 |
| `npm run prepare:live-case` | 为所有启用的申请人分别准备正式任务、密钥和状态。 | 不会 |
| `npm start` | 使用已经准备好的配置运行唯一标准页面流程。 | **可能会** |
| `npm run status:live` | 查看正式任务状态、下次运行时间、提交次数和排队数量。 | 不会 |
| `npm run complete:interaction` | 为最新的等待中 verification 检查点写入“已经完成”事件。 | 本指令本身不会 |
| `npm run cancel:prepare` | 从公开入口进入 `Anular Cita`，填写已确认预约号和 NIE，并停在最终取消前。 | **不会取消** |
| `npm run cancel:execute` | 完整进入 `Anular Cita`，点击最终确认，并检查网页显示预约已取消。 | **会取消** |

### 真实网页安全检查

| 指令 | 用途 | 是否显示浏览器 | 会不会最终提交 |
|---|---|---|---|
| `npm run test:live-structure` | 检查 Asturias 公开页面结构，不填写申请人资料。 | 默认不显示 | 不会 |
| `npm run test:live-flow` | 使用已准备资料检查 Asturias 流程，通常走到选项页或 `NO_SLOTS`。 | 显示 | 不会 |
| `npm run test:live-any-office` | 选择 `Cualquier oficina`，继续检查后续流程。 | 显示 | 不会 |
| `npm run test:live-random-office` | 旧名称；当前行为与 `test:live-any-office` 相同，并不随机选择办公室。 | 显示 | 不会 |
| `npm run test:live-to-captcha` | 在有可用时间时继续到 verification 入口。 | 显示 | 不会 |
| `npm run test:live-random-5` | 随机或指定 1 至 5 个省份，检查真实流程。 | 显示 | 不会 |

### 网络和持续监控

| 指令 | 用途 |
|---|---|
| `npm run network:setup` | 交互式选择网络模式并保存到 `network.local.json`。 |
| `npm run verification:on` | 开启 verification 图片临时保存，默认目录是 `reports/verification-samples`。 |
| `npm run verification:off` | 立即停止保存新的 verification 图片；已有文件保留。 |
| `npm run verification:status` | 查看当前开关和保存目录。 |
| `npm run watch:live-recheck` | 使用 `network.local.json` 持续检查。 |
| `npm run watch:live-direct` | 强制只使用本机网络持续检查。 |
| `npm run watch:live-auto` | 预先检查本机和代理，自动使用可用线路，本机优先。 |
| `npm run watch:live-proxy` | 只预先检查代理并使用可用代理。 |
| `npm run watch:barcelona` | 每两分钟检查一次 Barcelona，发现可用时间后停止。 |
| `npm run scout:provinces` | 串行查看公开省份和手续支持情况，不填写身份资料。 |

所有 `watch:` 指令都可以按 `Ctrl+C` 正常停止。

临时保存到自定义目录：

```powershell
npm run verification:on -- --directory=reports/my-verification-samples
```

开关状态保存在被 Git 忽略的 `verification.local.json`。程序每次取得
verification 图片时都会重新读取这个文件，所以正在运行的持续流程也会在下一次
取得图片时使用最新状态。关闭开关后，图片仍然只在内存中使用，用完立即清零。

### 开发和质量检查

| 指令 | 用途 |
|---|---|
| `npm run typecheck` | 只检查 TypeScript 类型，不生成文件。 |
| `npm test` | 运行 Vitest 单元测试一次。 |
| `npm run test:coverage` | 运行单元测试并生成覆盖率。 |
| `npm run test:watch` | 监视代码变化并自动重复运行相关单元测试。 |
| `npm run test:e2e` | 运行 Playwright 端到端测试。 |
| `npm run test:offline` | 依次运行类型检查、单元测试和端到端测试。 |
| `npm run build` | 将 TypeScript 编译到 `dist/`。 |
| `npm run scan:sensitive` | 检查代码和报告中是否误写入本地申请人敏感信息。 |

## 参数怎么写

### npm 的参数分隔符

下面这条指令：

```powershell
npm run test:live-random-5 -- --count=3
```

分成三部分：

| 部分 | 意思 |
|---|---|
| `npm run test:live-random-5` | 选择要启动的项目指令。 |
| 中间单独的 `--` | 告诉 npm 不要处理后面的内容。 |
| `--count=3` | 交给实际程序的参数。 |

没有参数时，不需要中间的 `--`：

```powershell
npm run test:live-random-5
```

如果参数值包含空格，用引号包住：

```powershell
npm run test:live-random-5 -- --provinces="Las Palmas,Asturias"
```

## 各指令的项目参数

本节列出项目自己定义的参数。Vitest 和 Playwright 自带的通用参数不属于本项目参数，可以分别使用 `npx vitest --help` 和 `npx playwright test --help` 查看。

### `test:live-structure`

基本运行：

```powershell
npm run test:live-structure
```

支持：

| 参数 | 意思 | 默认值 |
|---|---|---|
| `--headed` | 显示 Chrome 窗口。没有这个参数时在后台运行。 | 后台运行 |

例子：

```powershell
npm run test:live-structure -- --headed
```

### `test:live-flow`

基本运行：

```powershell
npm run test:live-flow
```

支持：

| 参数 | 意思 |
|---|---|
| `--any-office` | 忽略特定办公室限制，选择 `Cualquier oficina` 并继续检查。 |
| `--random-office` | 旧参数名；当前效果与 `--any-office` 相同，不会随机选择办公室。 |
| `--to-captcha` | 继续运行到 verification 入口；仍然禁止最终提交。 |

下面三组写法是对应的快捷指令：

```powershell
npm run test:live-flow -- --any-office
npm run test:live-any-office
npm run test:live-random-office
```

前两条行为相同；第三条也是保留的旧名称。

继续到 verification 入口：

```powershell
npm run test:live-to-captcha
```

页面保留参数：

| 环境参数 | 意思 | 允许值 |
|---|---|---|
| `CITA_LIVE_INSPECTION_HOLD_MS` | 流程结束后让浏览器额外保持多少毫秒再关闭。 | `1000` 至 `600000` |
| `CITA_LIVE_KEEP_BROWSER_OPEN` | 设为 `1` 后一直保持浏览器打开，直到按 `Ctrl+C`。 | `1` 或不设置 |

PowerShell 例子：

```powershell
$env:CITA_LIVE_INSPECTION_HOLD_MS="30000"
npm run test:live-flow
Remove-Item Env:CITA_LIVE_INSPECTION_HOLD_MS
```

### `test:live-random-5`

不带参数时，目标是完成 5 个随机兼容省份：

```powershell
npm run test:live-random-5
```

支持：

| 参数 | 意思 | 规则 |
|---|---|---|
| `--count=N` | 随机检查多少个兼容省份。 | `N` 只能是 `1` 至 `5`。 |
| `--provinces=A,B` | 只检查明确写出的省份。 | 1 至 5 个，使用英文逗号分开，不能重复。 |

`--count` 和 `--provinces` 不能同时使用。

例子：

```powershell
npm run test:live-random-5 -- --count=3
npm run test:live-random-5 -- --provinces=Asturias
npm run test:live-random-5 -- --provinces="Asturias,Barcelona,Las Palmas"
```

高级环境参数：

| 环境参数 | 意思 | 默认值和范围 |
|---|---|---|
| `CITA_NAVIGATION_ATTEMPTS` | 页面导航失败时最多尝试几次。 | 默认 `2`；只能是 `1` 或 `2`。 |
| `CITA_RETRY_DELAY_MS` | 两次导航尝试之间等待多少毫秒。 | 默认 `60000`；范围 `1000` 至 `300000`。 |
| `CITA_STOP_ON_AVAILABILITY` | 设为 `1` 后，发现可用时间立即停止，不继续进入后续表单。 | 默认不设置。 |

### `network:setup`

交互式运行：

```powershell
npm run network:setup
```

程序会显示五个选项。直接按回车选择推荐的 `smart-auto`。

也可以直接传参数：

```powershell
npm run network:setup -- --mode=smart-auto
```

支持：

| 参数 | 意思 |
|---|---|
| `--mode=direct-only` | 只使用本机网络。 |
| `--mode=direct-then-proxy` | 正式运行时把本机和代理都放入随机线路池。 |
| `--mode=proxy-only` | 正式运行时只建立代理线路池。 |
| `--mode=smart-auto` | 正式运行时把本机和代理都放入随机线路池；不会先发预检请求。 |
| `--mode=smart-proxy` | 正式运行时只建立代理线路池；不会先发预检请求。 |
| `--config=PATH` | 指定要读取和写入的网络配置文件。路径必须在项目目录内。 |

例子：

```powershell
npm run network:setup -- --mode=direct-only
npm run network:setup -- --mode=smart-proxy --config=network.local.json
```

### `watch:` 持续监控指令

通用格式：

```powershell
npm run watch:live-recheck -- --provinces=Asturias --network-mode=smart-auto
```

支持：

| 参数 | 意思 | 默认值 |
|---|---|---|
| `--provinces=A,B` | 要检查的省份，1 至 5 个。 | 从 `applicant.local.json` 中所有已启用申请人读取。 |
| `--proxy-file=PATH` | 代理列表文件。 | 读取网络配置中的 `proxyFile`。 |
| `--config=PATH` | 网络配置文件。 | `network.local.json` |
| `--network-mode=MODE` | 临时覆盖网络模式。 | 读取网络配置。 |
| `--proxy-only` | `--network-mode=proxy-only` 的简写。 | 不启用 |
| `--direct-first` | `--network-mode=direct-then-proxy` 的简写。 | 不启用 |
| `--monitor-availability` | 只允许一个省份；每两分钟检查一次，发现可用时间后停止。 | 不启用 |

`MODE` 可以是：

- `direct-only`
- `direct-then-proxy`
- `proxy-only`
- `smart-auto`
- `smart-proxy`

快捷指令只是预先填好了 `--network-mode`：

```powershell
npm run watch:live-direct
npm run watch:live-auto
npm run watch:live-proxy
```

指定一个省份持续检查：

```powershell
npm run watch:live-auto -- --provinces=Asturias
```

只监控一个省份是否出现可用时间：

```powershell
npm run watch:live-auto -- --provinces=Asturias --monitor-availability
```

监控状态和日志位于：

```text
reports/live-recheck/status.json
reports/live-recheck/watch.log
```

### `scout:provinces`

基本运行：

```powershell
npm run scout:provinces
```

支持：

| 参数 | 意思 | 默认值或限制 |
|---|---|---|
| `--headed` | 显示浏览器窗口。 | 默认后台运行。 |
| `--url=URL` | 指定公开入口或本地测试页面。 | 默认使用项目的公开入口。 |
| `--output-dir=PATH` | 报告保存目录。 | `reports/provinces` |
| `--delay-ms=N` | 两个省份之间至少等待多少毫秒。 | 默认 `5000`；公开网站不能低于 `5000`。 |
| `--timeout-ms=N` | 每个主要等待动作的超时时间。 | 默认 `30000`；最小 `1000`。 |
| `--max-provinces=N` | 本次最多检查多少个省份。 | `1` 至 `52`。 |
| `--resume-from=REPORT_JSON` | 从以前的 JSON 报告继续，跳过已经完成的省份。 | 默认不续跑。 |
| `--proxy-file=PATH` | 代理文件。 | 默认不使用。 |
| `--proxy-index=N` | 从代理文件中选择第几个代理；从 `0` 开始。 | 默认 `0`。 |
| `--start-with-proxy` | 一开始就使用指定代理，不先走本机网络。 | 默认不启用。 |
| `--rotate-proxy-on-rate-limit` | 遇到限流后切换代理。 | 只允许本地测试页面，并且必须提供代理文件。 |

例子：

```powershell
npm run scout:provinces -- --headed --max-provinces=3
npm run scout:provinces -- --resume-from="reports/provinces/以前的报告.json"
npm run scout:provinces -- --proxy-file=proxies.local.txt --proxy-index=0 --start-with-proxy
```

## 本地网络配置文件

### `network.local.json`

这个文件保存并发数量、联网方式、冷却时间和代理文件位置：

```json
{
  "_说明": "threads 控制同时运行的浏览器数量；代理每行一个写在 proxies.local.txt。",
  "networkMode": "smart-auto",
  "proxyFile": "proxies.local.txt",
  "threads": 2,
  "routeCooldownSeconds": 300,
  "cycleDelaySeconds": 300
}
```

| 字段 | 意思 |
|---|---|
| `networkMode` | 使用哪一种网络模式。值与前面的五种模式相同。 |
| `proxyFile` | 代理列表文件的项目内相对路径。填 `null` 表示不读取代理。 |
| `threads` | 最多同时运行的浏览器数量，范围 1 至 10。实际数量不会超过启用申请人数和可用线路数。 |
| `routeCooldownSeconds` | 页面拒绝、请求过多或目标超时时的线路冷却时间，默认 300 秒。 |
| `cycleDelaySeconds` | 普通失败后候选人再次进入队列前的等待时间，默认 300 秒。 |
| `_说明` | 只给人看的说明文字，不影响程序。 |

对正式入口 `npm start` 来说，`direct-only` 只建立本机线路；
`direct-then-proxy` 和 `smart-auto` 都建立“本机 + 代理”线路池；
`proxy-only` 和 `smart-proxy` 都只建立代理线路池。worker 从当前可用线路中随机选择，不会先发送额外的预检请求。

每条线路同时只分配给一个浏览器。无法连接、认证失败或连接后一直没有响应的代理会标记为
`DISABLED` 并加密保存，重启后仍会跳过；403、429、页面拒绝和目标超时会进入
`COOLDOWN`，默认等待 5 分钟后自动恢复。
发生含糊的浏览器超时时，程序只在失败后询问代理本身是否会响应，不会重新请求预约网站；
代理能响应就按目标超时冷却，只有代理也完全不响应才停用。
`NO_SLOTS` 是正常“没有预约”结果，不会把代理判定为失效。

### `proxies.local.txt`

每行一个代理，空行和以 `#` 开头的说明行会被忽略。支持 HTTP 和 HTTPS 代理：

```text
host:port
username:password@host:port
http://username:password@host:port
```

不要把 `applicant.local.json`、`network.local.json`、`proxies.local.txt`、密钥或运行状态提交到 Git。

## 标准入口 `npm start`

`npm start` 会读取 `prepare:live-case` 准备好的多申请人配置和 `network.local.json`，
建立工作池、候选人队列和线路池。队列顺序、下一次可运行时间、失效代理及线路冷却状态都会加密保存，
重启后继续。
确认后停用申请人时，会先写可恢复事务记录，再依次更新加密资料和
`applicant.local.json`；进程在中间退出时，下次启动会自动完成剩余更新。
正式批次遇到页面拒绝、限流或网络超时后会关闭当前浏览器、归还或冷却线路并继续轮换，
不会停在失败页面等待人工关闭。
用户不需要手工拼接下列环境参数：

| 环境参数 | 意思 |
|---|---|
| `LIVE_ACCEPTANCE` | 必须是 `YES`，表示允许进入正式输入检查。 |
| `BOOKING_CASE_URI` | 项目目录外的加密任务文件 `file:` URI。 |
| `BOOKING_CASE_KEY_REF` | 解密任务文件的密钥引用，例如 `env:BOOKING_CASE_KEY` 或 `file:` URI。 |
| `BOOKING_CASE_ID` | 本次要运行的任务编号。 |
| `INTERACTION_PROVIDER_KIND` | 正式运行必须是 `PRODUCTION`。 |
| `INTERACTION_PROVIDER_URI` | 项目目录外的 verification 事件文件 `file:` URI。 |
| `BOOKING_CASE_KEY` | 当 `BOOKING_CASE_KEY_REF=env:BOOKING_CASE_KEY` 时使用的 32 字节主密钥；可使用 Base64 或 64 位十六进制文本。 |

准备配置缺少或无效时，程序会在创建浏览器之前停止。

## 浏览器、随机指纹和数据隔离

- 正式浏览器默认是可见的 Google Chrome。
- 新建的运行用 `BrowserContext` 会调用一次 `getFingerprint()`，生成 Chrome、桌面、当前操作系统和西班牙语约束下的新指纹。
- 同一个 `BrowserContext` 里的多个页面共享同一套指纹、Cookie 和本地存储。
- 下一个新的 `BrowserContext` 会再次调用 `getFingerprint()`，并使用独立的 Cookie 和本地存储。
- 新页面创建以后，程序会通过 Chrome 控制接口把窗口设为最大化。这里是“最大化窗口”，不是 F11 隐藏浏览器工具栏的全屏模式。
- 关闭 `BrowserContext` 后，本次上下文中的页面、Cookie 和本地存储会一起销毁。
- 批量正式运行时，每个活动 worker 使用自己独立的 Chrome 和网络线路。

`test:live-random-5` 使用一个可见 Chrome 进程，为每个被检查省份建立新的隔离上下文，并禁止最终提交。

## 输出结果怎么看

常见退出状态：

| 状态 | 意思 |
|---|---|
| 退出码 `0` | 指令完成，或者到达了该检查指令允许的预期终点。 |
| 退出码 `1` | 发现异常结果、页面变化、线路问题或需要进一步检查的情况。报告通常仍然会生成。 |
| `scout:provinces` 退出码 `2` | 扫描提前停止，例如遇到限流或无法识别的入口。 |

主要报告位置：

| 目录或文件 | 内容 |
|---|---|
| `reports/random-province-checks/` | 随机或指定省份检查结果。 |
| `reports/page-changes/` | 不包含输入值的页面结构变化记录。 |
| `reports/live-recheck/status.json` | 持续监控当前状态。 |
| `reports/live-recheck/watch.log` | 持续监控日志。 |
| `reports/provinces/` | 公开省份扫描报告。 |

正式任务数据库、加密资料、密钥和敏感证据保存在操作系统应用数据目录中，不放在项目仓库里。

省份报告里的常见结果：

| 结果 | 意思 |
|---|---|
| `SUPPORTED` | 识别到目标手续。 |
| `PROCEDURE_UNAVAILABLE` | 页面正常，但这个省份没有目标手续。 |
| `NO_SLOTS` | 当前没有可用预约。 |
| `INTERACTION_REQUIRED` | 到达 verification 入口。 |
| `PAGE_CHANGED` | 网站结构与程序认识的结构不同。 |
| `AMBIGUOUS_PAGE` | 页面同时符合多个判断，程序没有冒险继续。 |
| `BLOCKED` | 访问被阻止。 |
| `RATE_LIMITED` | 请求受到限流。 |
| `ORIGIN_ERROR` | 网站来源或跳转不符合预期。 |
| `PROXY_TRANSPORT_ERROR` | 代理连接失败。 |
| `NETWORK_ERROR` | 一般网络错误。 |

## 技术设计说明

### 正式运行的关键约束

- 每次运行只绑定一个 `BookingCase`、一个 `BrowserContext` 和一份有效租约。
- 当前申请人资料必须与准备任务里的加密指纹完全匹配。
- 每次状态写入都由 `runId + leaseVersion` 保护。
- 恢复已有预约的流程不会发送新的最终提交。
- 新建预约必须先确认没有已有预约，并且最多只发送一次最终提交。
- 最终提交后的不确定错误会进入结果核对，不会直接重复提交。
- 确认结果先持久化，之后的回执重试不会重新打开预约流程。
- 只有包含对应预约代码的可解析命名 PDF 存在后，申请人才会原子停用；公开 PDF 丢失可由加密归档恢复。
- 正式输入和回执数据在项目目录外加密保存。
- 报告和页面指纹不保存申请人字段、Cookie 或会话值。
- 程序会记录 verification 检查点并等待完成事件。
- 取消预约准备使用独立流程，不复用新建预约的最终提交协调器，也不会修改已确认预约状态。
- 取消预约准备只输出布尔验证结果和错误类别，不在日志中输出 NIE 或预约号。

### 页面识别流程

```text
CapabilityExtractor(page)
  -> PageCapabilities
  -> PageRecognizer
  -> PageState
  -> HandlerRegistry.resolve(PageState, PageCapabilities, procedure)
  -> 执行动作
  -> 验证动作后的页面状态
  -> 保存检查点
```

### 正式运行顺序

1. 检查正式输入是否齐全有效。
2. 生成本次 `runId` 和独立的 `workerId`。
3. 获取任务租约并建立持久化运行记录。
4. 创建新的空白 `BrowserContext`。
5. 核对已有预约基线和恢复定位信息。
6. 根据任务状态恢复已有预约，或者在允许时最多提交一次新预约。
7. 对提交后的结果进行核对。
8. 先保存确认结果，再处理回执恢复。
9. 无论成功或失败，都在清理阶段关闭上下文并释放租约。

`npm start` 会持续轮换所有仍启用的申请人；没有预约时按持久化时间等待，直到全部完成、
线路全部失效，或你按 `Ctrl+C` 停止。重启后会从加密保存的队列和冷却状态继续。

### 取消预约准备顺序

1. 从项目目录外的加密状态读取当前已确认预约。
2. 创建新的空白 `BrowserContext`，从公开入口重新进入。
3. 到达预约操作页后，精确点击 `Anular Cita`，不会误点申请或查询按钮。
4. 身份页面填写当前申请人的 NIE，取消查询页填写确认结果中的预约号。
5. 两次读取并核对预约号，再点击 `Consultar` 找到对应预约。
6. 停在最终取消按钮之前，保持 `finalCancellationClicked: false`。

### 浏览器动作和清理

- 正式运行通过输入检查以后才会创建浏览器，不会在输入无效时提前打开 Chrome。
- 同一页面内的选择、点击、键盘输入和单选操作成功后，会自然停顿 `1000–1500` 毫秒；失败动作不会假装已经完成而多停一次。
- 如果点击或导航打开了新页面，旧动作的停顿不会落在新页面上；新页面只在第一次操作前观察 `1000–1500` 毫秒。
- 下拉框和文本字段通过 Chrome 的指针或键盘输入，不直接修改网页内部变量；文本按照每个字符约 `50–130` 毫秒的不等节奏逐字输入。
- 如果目标控件需要下滑才能看到，滚动完成后会先停 `300–700` 毫秒，再执行点击。
- 正式运行禁止导入旧的 `storageState`。
- 即使流程失败，程序仍会尝试关闭浏览器上下文、数据库连接并释放任务租约。

### 公开省份扫描的限制

`scout:provinces` 只读取公开页面，不填写身份字段，也不会访问最终预约提交入口。扫描器会限制未知来源、未知路径、WebSocket、Service Worker 和不符合预期的跳转。续跑报告必须与原报告使用相同入口和目标手续。

### 持久化状态

正式状态保存在操作系统应用数据目录中的 SQLite 数据库。数据库记录任务租约、正式任务、运行记录、流程检查点、verification 检查点、排队任务和回执任务。重新启动以后，以数据库中的已确认状态为准，不会因为旧的外部 `READY` 文件而重新提交。

## Fixtures

`fixtures/` 保存由本地证据整理出的合成 HTML 结构。原始 HAR 或视频只在原位置读取，不会复制或重放。证据哈希和来源记录在 `fixtures/manifest.json`。
