# AdsPower Profile 复用

每个代理保留一个固定 Profile。正常列表中直接复用；在回收站中先恢复原 ID；只有两处均确认不存在才创建替代 Profile。认证失败、超时或异常响应不会被当成“不存在”。

## 启动

Windows 下正常运行 `npm start`，选择开始任务后，程序会先自动准备 AdsPower 复用通道，再启动批处理。状态查看和配置菜单不会启动 AdsPower。当前所有正式浏览器任务都使用 AdsPower；DIRECT/PROXY 是网络模式，不影响此准备步骤。

也可以在项目目录单独运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-adspower-reuse.ps1
```

此入口给 AdsPower 加上仅本机可连接、动态端口的调试通道。已准备好时直接返回；AdsPower 未运行时启动。若普通启动的 AdsPower 正在运行但没有调试通道，脚本要求先关闭 Profile 并退出客户端（包括托盘），再运行。它不会终止任何进程。

随后正常启动本项目即可。客户端更新或重新用普通快捷方式启动后，如果缺少通道，开始任务前会提示先安全退出客户端再重试；不会强制终止客户端。Ctrl+C 会取消准备步骤，不启动批处理。轻量打包版携带同一启动脚本，不依赖源码目录。

## 登录与接口

Local API 继续处理启动、停止、删除等操作。回收站查询和恢复在 AdsPower 自己的已登录页面中发送，只允许指定的 AdsPower 官方域名。登录凭证不导出、不写入项目配置和日志。退出账号后必须重新登录。

调试端口只用于本机，不能转发到公网。程序每次读取当前端口，不依赖固定的 50325 或其他端口。

## 限制

回收站依赖 AdsPower 的保留期限与内部接口，更新可能改变行为。正常列表的名额包括保护 Profile；程序不会为腾位置删除活跃、被占用、受保护或状态不确定的 Profile。本地最多保留 1000 条映射；达到上限会在驱逐前明确报错，已有绑定仍可复用。

启动脚本准备好通道不等于账号登录有效；实际回收站操作会单独验证登录和响应。Profile 启停验证也不等于预约网站的完整流程验证。

## 单个 Profile 实测

下面命令会实际把选中的项目 Profile 移到回收站，再通过正式复用逻辑恢复、无界面启动并停止；不要对不希望测试的 Profile 运行：

```powershell
node --import tsx scripts/verify-adspower-profile-reuse.ts PROFILE_ID --recycle-and-restore
```

脚本拒绝保护项和活跃项，并在任何接口请求前取得正式程序使用的独占锁，避免碰到其他任务正在使用的 Profile。它使用单独的临时映射，不覆盖正式代理绑定；不允许创建替代 Profile 或修改代理。测试产生的临时元数据路径会输出以便检查，不包含代理明文或 AdsPower 登录凭证。

本次已实测 `k1gt9c24`：回收站恢复后 ID 不变，返回 `REUSED`，启动确认 `ACTIVE`，停止确认 `INACTIVE`。最终正常列表 6 个，保护 Profile `k1578wth` 保留。没有导航预约网站或提交申请。
