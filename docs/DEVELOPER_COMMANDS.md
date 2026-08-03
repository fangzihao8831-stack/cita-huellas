# 开发和维护说明

## 普通用户只用这个入口

```powershell
npm start
```

它会打开中文菜单。菜单负责开始预约、查看状态、修改网络设置和取消预约。

## 每个脚本是干什么的

| 文件 | 人话说明 |
|---|---|
| `scripts/cita.ts` | 中文菜单。它只负责问用户要做什么，再启动对应功能。 |
| `scripts/run-live-batch.ts` | 正式预约入口。读取申请人，分配代理，打开浏览器并执行完整预约。 |
| `scripts/execute-cancellation.ts` | 取消预约。接收预约号，使用申请人的资料进入网页取消。 |
| `scripts/inspect-live-status.ts` | 查看 `applicant.local.json` 中有多少申请人启用或停用。 |
| `scripts/configure-network-mode.ts` | 修改直连、代理类型和并发浏览器数量。 |
| `scripts/configure-verification-storage.ts` | 控制是否临时保存验证码图片，方便调试 OCR。 |
| `scripts/recognize-verification.py` | 本地验证码模型入口，由 TypeScript 自动调用。 |
| `scripts/package-lite.mjs` | 打包可运行副本，不参与预约。 |

项目没有人工验证码脚本。验证码截图、识别、填写和刷新都在正式流程里自动完成。

## 正式预约实际做什么

1. 直接读取 `applicant.local.json`。
2. 只把 `enabled: true` 的申请人放进队列。
3. `threads` 只控制不同申请人之间的并发；同一个申请人永远不会同时运行两个浏览器。
4. 每次尝试占用一条代理。失败代理只在当前程序运行期间冷却。
5. 每次尝试创建全新的浏览器 Context、Cookie 和 LocalStorage；操作系统、Chrome 版本、屏幕、GPU、字体和插件使用当前电脑的真实值。
6. 进入公开网站，先查询该申请人是否已经有预约。
7. 按配置选择省份、手续和 Oficina。
8. 选择最早时间，自动识别并填写验证码。
9. 在确认页核对资料后，当前尝试最多点击一次最终提交。
10. 成功后从网页打开的回执页面取得真实 PDF 数据并验证。
11. PDF 验证完成后立即发送 Discord 成功通知。
12. 全部成功后，原子修改 `applicant.local.json`，把该申请人的 `enabled` 改成 `false`。

没有 `state.sqlite`、任务 lease、fencing token、Discord outbox 或 PDF 恢复队列。
程序重启后重新读取申请人文件和网站现状。代理冷却也会重新开始。

## 什么时候会再次尝试申请人

申请人仍为 `enabled: true`，并且发生以下情况之一时，会在等待后再次尝试：

- 暂时没有时间；
- 代理无响应；
- 网站返回限流或拒绝；
- 网站超时；
- 当前页面无法安全识别。

网站查到已经存在预约时，不会创建第二个预约，而是把该申请人停用。
成功预约并完成 PDF、Discord 后，也会把该申请人停用。

## 申请人和 Oficina 配置

旧配置继续有效：

```json
{
  "province": "Soria",
  "procedure": "toma_huellas"
}
```

这表示接受 Soria 的任意 Oficina。

多省份或指定 Oficina 使用 `targets`：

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

- 按 `targets` 顺序串行尝试；
- 空数组或 `ANY` 表示接受该省任意 Oficina；
- 写了具体 Oficina 时，只接受列表中的 Oficina；
- 目前没有完整 Oficina 目录数据，所以先允许配置，实际名称必须以网页显示为准。

## PDF

网站的“下载”有时不是浏览器下载事件，而是先打开新页面。
正式流程会：

1. 从确认页点击回执/打印入口；
2. 等待新页面；
3. 如果新页面有唯一的 PDF 下载按钮，读取浏览器实际收到的 PDF；
4. 如果新页面本身就是打印回执，则直接从这个已经加载好样式的页面生成 PDF，不再把 HTML 放进另一个浏览器重画；
5. 校验 PDF 格式、预约号和文件哈希；
6. 保存到 `output/pdf`。

程序不会用截图代替 PDF。网站只提供打印页面时，程序会从同一个实时回执页面生成与打印预览一致的 PDF。

## 取消预约

菜单会要求输入预约号，然后调用 `scripts/execute-cancellation.ts`。
取消程序不读取数据库。它只使用：

- 用户输入的预约号；
- `applicant.local.json` 中的申请人资料；
- 申请人的第一个目标省份和手续。

即使申请人已经因为预约成功而变成 `enabled: false`，仍然可以取消。
如果配置了多个申请人，需要通过 `CITA_CANCELLATION_APPLICANT_ID` 指定申请人。

正式预约成功后不会自动取消。只有用户明确运行取消功能时才会取消。

## 调试网页变化

正式流程会把不含输入值的 DOM 结构变化写到：

```text
reports/page-changes/
```

网页出错时，应实际查看：

- 主文档请求的 HTTP 状态；
- 当前 URL 路径；
- 页面识别状态；
- DOM 中新增和消失的控件；
- 是否出现省份特有的 checkbox、按钮或额外确认页。

未知页面只记录诊断并停止当前尝试，不猜测按钮，也不点击最终提交。

## 测试命令

```powershell
npm run typecheck
npm test
npm run test:e2e
npm run build:lite
```

`npm test` 检查代码逻辑和本地浏览器 fixture。
`npm run test:e2e` 会真正启动 Playwright 浏览器并操作 DOM。
这些仍不能代替真实网站测试；修改网页流程、验证码、最终提交、取消或 PDF 后，还必须实际运行网站，并在失败时检查请求和 DOM 诊断。

真实测试如果创建了预约，测试结束后应明确运行取消功能清理；正式运行不会自动取消。
