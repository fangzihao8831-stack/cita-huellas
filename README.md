# Cita Huellas Assistant

这是一个使用 TypeScript、Playwright 和 Google Chrome 运行西班牙预约流程的项目。

## 普通用户唯一入口

首次安装依赖：

```powershell
npm install
```

以后普通使用只运行：

```powershell
npm start
```

中文菜单提供：

1. 开始运行
2. 查看状态
3. 集中设置
4. 取消预约

选择“开始运行”后，再选择运行到哪一步：

- 完成整个流程
- 资料已填、准备申请
- 发现可选时间
- 验证码前
- 最终提交前

然后选择本次处理范围：全部已启用申请人、只处理 1 个，或按当前顺序处理前 N 个。默认选择全部；限制数量不会让同一申请人重复提交。

选择中途停止时，程序使用同一个 `start` 流程，到达终点就停住并保留当前浏览器，供人工查看。关闭浏览器或按 `Ctrl+C` 后程序会正常结束。选择“最终提交前”或更早终点时不会发送最终提交，也不会把申请人标记为已确认。

在菜单中选择即可，不需要记其他 npm 指令，也不需要输入 `--` 参数。`npm start` 是唯一普通用户入口；它是终端文字菜单，不是图形界面。

选择“取消预约”后，必须精确输入“确认取消”。程序会自动读取最新一条已确认预约，从公开入口重新进入，填写对应资料并执行最终取消；网页确认成功后，本地状态会保存为已取消，下一次不会重复选择它。

## 本地设置

正常设置来自项目根目录的本地文件：

- `applicant.local.json`：申请人资料和是否启用。
- `network.local.json`：网络模式、代理类型、并发数和等待时间。
- `verification.local.json`：verification 图片临时保存开关。
- `proxies.local.txt`：需要代理时使用的代理列表。

在菜单中选择 HTTP 或 SOCKS5。`proxies.local.txt` 每行只需写 `用户名:密码@地址:端口`，程序会按所选类型使用。

用菜单的“集中设置”可以查看或修改常用设置。修改申请人资料时，直接编辑 `applicant.local.json`，然后重新运行 `npm start`。

这些本地文件和运行状态不应提交到 Git。正式运行会读取当前 JSON，并为启用的申请人建立队列；同一申请人不会同时进入两个浏览器。确认预约并保存有效 PDF 后，对应申请人会自动改为 `enabled: false`。

## 运行前准备

建议环境：

- Windows
- Node.js 24
- npm
- 已安装 Google Chrome

申请人配置的基本结构：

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
      "phone": "<电话>",
      "nationality": "<国籍>",
      "province": "Asturias",
      "procedure": "toma_huellas"
    }
  ]
}
```

把尖括号内容换成真实资料。多个申请人可以同时设为 `enabled: true`，实际并发数由 `network.local.json` 的 `threads` 决定。

## 轻量发布包（开发者）

在源项目根目录运行：

```powershell
npm run package:lite
```

产物位于：

- `output/cita-huellas-assistant-lite`
- `output/cita-huellas-assistant-lite.zip`

发布目录中的普通用户仍只运行 `npm start`。轻量包要求 Node.js 24 和系统已安装的
Google Chrome；验证码运行时已随包附带。发布包不包含开发测试工具，也不附带浏览器。

## 指令说明

`package.json` 中的脚本名只是调用程序的标签，不代表工作流层级。`test:` 等名字也不表示存在另一套普通用户流程。

普通设置应写入本地 JSON，并通过 `npm start` 使用。命令行参数覆盖只供开发和调试，不作为日常使用方式。

开发、调试、检查、参数、网络模式、报告位置和底层流程的完整参考见 [开发者指令与详细参考](docs/DEVELOPER_COMMANDS.md)。

验证码识别的正式 Python 运行环境位于 `tools/captcha-model/`；该目录只保留虚拟环境、
依赖清单和重建说明。验证测试图片位于 `tests/fixtures/verification/`。
