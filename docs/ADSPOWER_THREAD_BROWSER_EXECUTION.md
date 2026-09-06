# AdsPower Thread 浏览器生命周期与代理冷却执行文档

## 给执行 Session 的指令

请先阅读仓库根目录的 `AGENTS.md` 和本文件，再检查当前分支与未提交改动。严格按照本文件实施，不要恢复本地 Chromium，不要新增第二套 Thread 配置，不要覆盖或回退用户已有的未提交内容。

这是一次结构性改动。先写失败测试，再实现；每一阶段单独提交并进行代码审查。最后必须使用项目正式的 AdsPower、真实申请资料和真实代理运行，在不可逆最终提交前停止。单元测试不能代替真实流程验证。

## 一句话目标

`runtime.concurrentBrowsers` 设置多少，就同时存在多少个工作位；每个工作位最多持有一个独占的 AdsPower 浏览器槽。槽同时持有 route lease、AdsPower Profile、代理和浏览器进程。只有 `NO_SLOTS` 可以在槽内健康复用；申请人轮转时只结束上一轮的页面和运行级对象，再为下一申请人生成新的 runId/binding。

## 不得改变的基础规则

- 正式环境只使用 AdsPower，不存在本地 Chromium 或 `userDataDir`。
- 一个正在运行的 AdsPower Profile 同时只能给一个工作位使用。
- Profile 按 route 的稳定代理身份复用（代理地址通过 HMAC 生成稳定 identity；真实出口 IP 只用于每次浏览器启动后的校验和观测，不参与重新建 Profile）。
- 继续使用现有代理列表。
- Profile 总量读取 `profiles.maxProfiles`，当前本机值为 15，但其他部署可以不同。
- `profiles.protectedIds` 中的 ID 永不自动停止、删除或淘汰；当前保护 ID 是 `k1578wth`。
- `profiles.browserSystems` 继续控制新建 Profile 的桌面系统；禁止 iOS 和 Android。
- 达到 Profile 上限时继续使用现有的安全 LRU 规则，不得删除保护、活动、被租用或状态不明的 Profile。

## 术语必须统一

### Thread 就是 `concurrentBrowsers`

不要创建 `threads`、`workerCount` 等新的用户配置。

- `runtime.concurrentBrowsers: 1` = 最多一个同时运行的 AdsPower 浏览器。
- `runtime.concurrentBrowsers: 2` = 最多两个同时运行的 AdsPower 浏览器。
- `runtime.concurrentBrowsers: 3` = 最多三个同时运行的 AdsPower 浏览器。

代码内部可以继续称为 worker，但用户配置的唯一来源必须是 `runtime.concurrentBrowsers`。

### `condition_continuos` 是申请人规则，不是时间配置

`condition_continuos` 位于申请人 JSON 中，与15秒、60秒和15分钟路线冷却都无关。

- `condition_continuos: true`：预约成功或权威查询发现已有预约后，不要自动把该申请人的 `enabled` 改成 `false`。
- `condition_continuos: false` 或省略：预约结果已经安全保存后，按现有持久化顺序把该申请人的 `enabled` 改成 `false`。
- 这个字段不能决定代理冷却多久。
- 这个字段不能替代任何全局时间配置。
- 只有预约状态与 PDF 等现有持久化要求完成后，才能修改 `enabled`；不得破坏现有的最终提交防重复保护。

如果当前代码仍把 `appointmentWindow` 是否理想作为强制停用 `condition_continuos: true` 申请人的条件，执行 Session 必须先写测试确认现状，然后把最终行为调整为以上用户规则：显式 `true` 的核心含义是预约后保持 `enabled`，不自动变为 `false`。预约偏好仍可用于选择时段和记录结果，但不得覆盖这个布尔开关的启用状态语义。

## 四种时间：按职责生效，绝不重复叠加

统一放入 `settings.local.json`，同时加入中文“集中设置”界面和配置摘要。

```json
{
  "runtime": {
    "attemptIntervalSeconds": {
      "value": 15,
      "annotation": "新浏览器或 Profile 开始运行的全局间隔；不与常驻槽内的申请人轮转叠加。"
    }
  },
  "network": {
    "noSlotsRetrySeconds": {
      "value": 60,
      "annotation": "运行层固定为60秒；NO_SLOTS申请人精确等待后公平回队列。"
    },
    "routeCooldownSeconds": {
      "value": 900,
      "annotation": "页面拒绝、限流、超时等普通路线问题的冷却秒数。"
    },
    "proxyConnectionCooldownSeconds": {
      "value": 1800,
      "annotation": "兼容旧配置；PROXY_NO_RESPONSE 当前立即永久拉黑，不使用此冷却。"
    }
  }
}
```

准确含义：

1. `runtime.attemptIntervalSeconds`，默认15秒
   - 只控制新浏览器或新 Profile 开始运行时的全局启动间隔。
   - 不用于同一个已打开浏览器的健康重查。

2. `network.noSlotsRetrySeconds`，运行层固定60秒
   - 不决定申请人是否继续占用工作位。
   - `NO_SLOTS` 后暂停的是整个工作位：浏览器、Profile、代理和 route lease 原地保持60秒，期间不处理其他申请人。
   - 60秒结束后，该工作位按全局轮流顺序取得下一申请人；不是固定重试刚才的申请人。
   - 只有暂时没有其他到期申请人时，才等待下一位申请人的允许时间，不忙循环。

3. `network.routeCooldownSeconds`，默认900秒，即15分钟
   - 用于页面拒绝、限流、目标超时、Shadow Ban、普通页面或路线异常。

4. `PROXY_NO_RESPONSE` 是永久代理黑名单
   - 只用于已经有明确浏览器证据的代理连接失败，例如关键 document/script 出现 `ERR_SOCKS_CONNECTION_FAILED` 或 `ERR_EMPTY_RESPONSE`。
   - 该路线立即记录为 `DISABLED`，不进入30分钟冷却，也不自动恢复；不会因为此结果删除 AdsPower Profile。

### 时间不叠加的例子

- 12:00 得到 `NO_SLOTS`：当前工作位连同浏览器原地等待到12:01；期间不处理 B。12:01 后，该工作位按轮流顺序取得下一申请人。
- 12:00 代理连接失败：坏代理立即永久拉黑；如果有其他可用代理，该工作位最早在全局15秒启动门槛允许时换代理。
- 12:00 被拒绝或限流：当前路线到12:15恢复；如果有其他路线，该工作位可以在全局15秒启动门槛允许时换路线。

实现时不要简单把多个 delay 相加。新浏览器启动只看现有的15秒全局门槛；常驻槽内的申请人轮转不重新经过启动门槛；15分钟只决定普通失败路线何时重新进入可用池，`PROXY_NO_RESPONSE` 永久保持 `DISABLED`。

## 每个结果的准确行为

| 结果 | 浏览器 | 路线 | 申请人 |
|---|---|---|---|
| `NO_SLOTS` | 保持同一个 AdsPower 浏览器、Profile、代理并原地暂停60秒；结束上一轮页面和运行级对象 | route lease 继续由当前工作位独占，不进入失败冷却 | 保持启用；60秒后工作位按轮流顺序取得下一申请人 |
| `CONFIRMED` | 先完成现有持久化；是否继续由申请人状态决定 | 不当成路线失败 | `condition_continuos: true` 不自动设为 false；否则安全停用 |
| `EXISTING_APPOINTMENT` | 与确认结果使用同一申请人规则 | 不当成路线失败 | `condition_continuos: true` 不自动设为 false；否则安全停用 |
| `PROXY_NO_RESPONSE` | 关闭当前工作位的浏览器；不删除 Profile | 立即永久标记 `DISABLED`，跨重启保持 | 保持可重试，工作位换其他路线 |
| `PAGE_REJECTED` | 关闭当前工作位的浏览器；只有页面明确证明代理被拒绝时，才在关闭证明和独占租约下删除该代理对应 Profile | 冷却15分钟 | 保持可重试，工作位换其他路线 |
| `RATE_LIMITED` | 关闭当前工作位的浏览器 | 冷却15分钟 | 保持可重试，工作位换其他路线 |
| `TARGET_TIMEOUT` | 关闭当前工作位的浏览器 | 冷却15分钟 | 保持可重试，工作位换其他路线 |
| `SHADOW_BAN` | 关闭当前工作位的浏览器，并通过当前 route 的独占 Profile 租约删除对应 Profile；关闭或删除无法证明时 fail closed | 按默认路线冷却15分钟 | 保留现有安全身份轮换规则；轮换后可用其他路线继续 |
| `OTHER_FAILURE` | 关闭当前工作位的浏览器 | 冷却15分钟 | 保持可重试 |
| `ACTION_REQUIRED` | 保留现有人工检查现场；若不保留则关闭 | 浏览器仍打开时路线保持占用；关闭时冷却15分钟 | 按现有规则暂停，不能自动乱点 |
| `PROFILE_IN_USE` | 不得关闭其他工作位的浏览器 | 不冷却 | 换可用资源或等待 |
| Profile 容量不足 | 执行现有安全清理；无法清理则停止 | 不冷却 | 这不是代理问题 |
| 用户停止或最终提交前检查点 | 按现有安全规则保留或关闭 | 不记为失败，不冷却 | 不改变申请人业务状态 |

### 预约后的浏览器行为

- `condition_continuos: true`：申请人仍启用，但预约成功不是健康复用结果；完成预约状态与 PDF 的现有持久化后安全结束当前 run 和浏览器槽，下一次尝试再按队列取得资源。不要因为预约成功给路线加失败冷却。
- `condition_continuos: false` 或省略：完成现有持久化后安全停用该申请人并关闭当前工作位槽。
- 申请人切换时不得把活页面直接交给另一个申请人。只允许复用浏览器进程/Profile/代理；上一轮页面、binding、listener、monitor、SMS 会话和 dispatcher 必须结束，下一申请人得到新的 runId 和 binding。Profile 的 cookies/localStorage/IndexedDB/Cache Storage/service worker 等持久数据由 AdsPower 保存，不在切换时主动清除；旧页面关闭时其 page 级 `sessionStorage` 自然结束，不对新页面作跨页面保留保证，也不调用主动清理 API。
- AutoFications 如果 blacklist 失败，必须把 activation 写入 `reports/sms/pending-cleanup.json`；下一次尝试先重试该清理，清理仍失败就让本轮以 fatal 结束并禁止健康复用槽位，不能静默吞掉错误或继续申请新的号码。

## 代码现状与必须修正的地方

执行 Session 必须基于代码验证以下现状，不得凭本文盲改：

1. `src/batch/live-batch-coordinator.ts`
   - 已经用 `threads` 启动多个 worker，来源是 `runtime.concurrentBrowsers`。
   - `NO_SLOTS` 时当前 worker 继续持有 route lease，并让整个浏览器槽原地暂停60秒；暂停期间不得轮转申请人。
   - 暂停结束后，同一 worker 在同一浏览器槽内按全局轮流顺序取得下一申请人。
   - 只有需要新浏览器/新路线时才经过全局启动间隔；槽内轮转不重复等待启动间隔。

2. `src/app/applicant-attempt.ts`
   - 每次 attempt 仍然创建新的 runId、binding、dispatcher、monitor 和 SMS 会话。
   - 常驻槽的 `NO_SLOTS` 结束时只重置页面和运行级对象；AdsPower 浏览器、Profile、代理和 route lease 留在 worker 槽中。
   - 其他结果继续走安全终止/关闭路径；不要把人工保留策略误当成健康复用。

3. `src/app/live-browser.ts` 与 `src/browser/adspower/adspower-live-context.ts`
   - 已经负责出口 IP 三次确认、Profile 创建/复用、CDP 连接和关闭证明。
   - 不得绕过这些边界。

4. `src/runtime/run-browser-context.ts`
   - 当前上下文绑定一个 `caseId/runId`，活着时不能随意重新绑定。
   - `NO_SLOTS` 切换申请人时先结束旧 run wrapper，再在同一 AdsPower 浏览器中创建新的、互斥的 run generation。禁止同时存在两个 binding，禁止把活 binding 原地改成另一个申请人。

5. `src/network/live-network-route-pool.ts`
   - 普通路线使用至少15分钟的 `cooldownMs`；`SHADOW_BAN` 使用同一默认路线冷却。
   - `PROXY_NO_RESPONSE` 立即永久写入 `DISABLED`，不使用冷却计时器；错误结果不因时间推进或进程重启恢复。
   - 当前除少数特殊结果外几乎都会使用同一个冷却时间。
   - 已支持 `initialState` 和 `snapshot()`；永久 `DISABLED` 与普通冷却都由生产状态文件恢复。

6. `src/app/live-browser-retention.ts`
   - 已有按 worker 隔离的保留机制，主要用于人工检查。
   - 可以复用其“一个 worker 不得关闭另一个 worker 浏览器”的原则，但不要把健康循环硬塞进会在 `prepareWorker()` 时关闭旧窗口的路径。

## 推荐实现结构

### A. 新建工作位浏览器所有者

新增一个职责单一的模块，例如：

```text
src/app/thread-browser-slot.ts
```

它只负责一个 `workerId` 的：

- route lease
- AdsPower runtime/browser/context
- AdsPower Profile ID
- 当前 applicant/case/run binding
- 当前一轮的 page、collector、monitor 和 final-submit dispatcher
- 幂等关闭和清理

需要提供清晰接口，名字可以按现有风格调整，但职责必须等价：

```ts
interface ThreadBrowserSlot {
  readonly workerId: number;
  readonly routeLease: LiveNetworkRouteLease;
  readonly adsPowerProfileId: string | null;
  run(binding: RunContextBinding, open: OpenFreshSlotRuntime): Promise<OpenedRun>;
  resetForReuse(): Promise<void>;
  close(): Promise<void>;
}
```

一个 slot 不能被两个 worker 使用，一个 AdsPower Profile 也不能出现在两个 slot 中。

### B. 健康循环留在当前工作位

`NO_SLOTS` 的核心流程：

```ts
while (!signal.aborted) {
  const result = await runApplicantAttempt(input, {
    openLiveBrowserRuntime: (binding) => slot.run(binding, openFreshSlotRuntime),
  });
  if (result.outcome !== "NO_SLOTS") {
    await slot.close();
    return result;
  }

  // The coordinator requeues this applicant first. The same slot can then
  // immediately run another applicant whose nextEligibleAt has arrived.
  await coordinator.requeue(input.applicant, result.nextEligibleAt);
  await slot.resetForReuse();
}
```

`NO_SLOTS` 会暂停整个工作位60秒。浏览器进程、Profile、代理和 route lease 都保持不动，工作位在这60秒内不处理任何申请人。暂停结束后，工作位按全局轮流顺序取得下一申请人，不要求继续处理刚才的申请人。成功、已有预约、人工处理、检查点、未知提交结果和浏览器/站点/代理错误都关闭槽（除非现有人工保留策略明确要求保留）。

### E. 申请人与工作位采用轮流分配，允许同一申请人并行

- 申请人数量多于工作位时，各工作位沿同一个全局轮流游标依次取得申请人；一次尝试结束不需要等该申请人预约成功才轮到下一个。
- 工作位数量多于申请人时，轮流游标可以再次分配同一申请人；例如3个申请人、5个工作位可依次分配为 A、B、C、A、B，下一次从 C 继续。
- 只有1个启用申请人时，所有可用工作位都可以通过各自独立的浏览器、Profile 和代理同时搜索该申请人。
- 同一申请人的并行搜索允许同时找到位置、填写表单或进入验证码阶段；最终提交必须继续受申请人级防重复保护，不能产生重复预约。
- 一个工作位在 `NO_SLOTS` 后暂停60秒，不得影响其他工作位继续沿轮流顺序工作。

重置必须：

- 清除上一轮 page listener、collector、monitor 和 run-local 选择状态；
- 关闭意外 popup；
- 先创建一张新的 `about:blank` 停靠页，再关闭上一轮页面；整个交接过程页面数始终至少为1，成功后只留下这张停靠页，再从它重新进入正式入口；
- 新建一轮 final-submit dispatcher，绝不能复用已经 claim 的 dispatcher；
- 保留 AdsPower Profile、代理、浏览器进程和 Profile 中的所有持久数据；
- 不得把上一个申请人的页面或 binding 交给另一个申请人。清理失败就关闭整个槽，不能继续。

进程 abort、fatal 或正常结束时，先关闭每个 worker 的槽，再释放它所持有的 route lease；如果关闭证明失败，route 不得被标记为可用，并沿用 pending cleanup/错误报告重试。

### C. 路线池使用两种失败冷却

不要让 route pool 自己理解所有业务结果。由 batch 层把结果转换成简单原因：

```ts
type RouteReleaseReason =
  | "NO_COOLDOWN"
  | "ROUTE_FAILURE"
  | "PROXY_CONNECTION_FAILURE";
```

```text
PROXY_NO_RESPONSE -> DISABLED（永久代理黑名单）
PAGE_REJECTED/RATE_LIMITED/TARGET_TIMEOUT/SHADOW_BAN/OTHER_FAILURE
  -> ROUTE_FAILURE -> 900秒
PROFILE_IN_USE/容量错误/用户停止/检查点停止
  -> NO_COOLDOWN
```

`NO_SLOTS` 不释放 route；route lease 继续由当前 slot 持有。其他结果在槽关闭后才释放 route。

### D. 冷却必须跨重启保存

推荐路径：

```text
%LOCALAPPDATA%/cita-huellas-assistant/network/route-state.json
```

只允许保存：

- schemaVersion
- route 的不可逆 fingerprint
- `COOLDOWN` 或永久 `DISABLED`
- cooldown reason
- cooldownUntil
- failureCount
- 对仍在占用路线的崩溃恢复记录，可额外保存 worker、lease、进程 ID、`RESERVING`/`BOUND` 阶段和 cleanup-uncertain 标记；这些字段不能包含代理地址、端口、账号、密码或申请人资料。

禁止保存：

- 完整 proxy URL
- host/port
- username/password
- 申请人资料

原子写入。启动时忽略已过期路线和不再存在于当前代理文件中的 fingerprint。永久 `DISABLED` 必须原样恢复，不能因时间推进或重启变成 `AVAILABLE`；进程崩溃前的 `IN_USE` 不能被直接改成 `AVAILABLE`，也不能被永久改成 `DISABLED`：`RESERVING` 且进程已死亡时可以回收；已经 `BOUND` 的 Profile 必须先由 AdsPower 证明 inactive；状态未知就继续保持占用，等待人工或后续权威恢复。

## 分阶段执行计划

### 阶段1：配置

修改：

- `src/config/unified-settings-definitions.ts`
- `src/config/unified-settings.ts`
- `src/network/live-network-settings.ts`
- `src/cli/chinese-entry.ts`
- `settings.local.json`

测试：

- 默认值为15、60、900；旧的1800秒代理冷却字段仅为兼容，不再驱动路线恢复。
- 四项都能通过中文集中设置修改。
- 老的 schema-v2 文件缺少新字段时自动补齐并重写。
- 非整数、负数、过小、过大和 null 明确报错。
- 配置摘要不泄漏秘密。

### 阶段2：路线冷却策略

修改：

- `src/network/live-network-route-pool.ts`
- `src/batch/live-batch-coordinator.ts`

测试：

- 代理连接失败立即永久标记 `DISABLED`，时间推进和重启后仍不可获取。
- 普通路线失败精确冷却900秒。
- `NO_COOLDOWN` 立即恢复。
- `NO_SLOTS` 不释放当前 slot 的路线。
- Profile 占用和容量错误不增加代理失败次数。

### 阶段3：冷却持久化

新增：

- `src/network/live-network-route-state-store.ts`

修改：

- `src/network/index.ts`
- `scripts/run-live-batch.ts`

测试：

- 重启恢复未过期冷却。
- 过期项自动忽略。
- 代理列表删除后，对应冷却项自动忽略。
- 文件中没有代理凭证。
- 损坏文件不能导致使用错误路线状态。

### 阶段4：工作位持有 AdsPower 浏览器

新增：

- `src/app/thread-browser-slot.ts`

修改：

- `src/app/live-browser.ts`
- `src/browser/adspower/adspower-live-context.ts`
- `src/runtime/run-browser-context.ts`
- `src/app/applicant-attempt.ts`

测试：

- `concurrentBrowsers: 2` 最多两个活跃 AdsPower Profile。
- 每个 worker 只有一个 slot。
- 两个 worker 永不共用 Profile。
- 同一 slot 第二轮不再次调用 AdsPower start。
- 一个 run binding 结束前不能创建第二个 binding。
- 关闭过程在 CDP、stop 或 release 部分失败时仍可重试。

### 阶段5：健康槽与申请人公平轮转

修改：

- `src/app/applicant-attempt.ts`
- `src/app/live-target-cycle.ts`
- `scripts/run-live-batch.ts`

测试：

- 连续两次 `NO_SLOTS` 只打开一次 AdsPower 浏览器。
- 使用同一个 Profile ID、route 和 browser connection。
- `NO_SLOTS` 后暂停整个工作位精确60秒；浏览器、Profile、代理和 route lease 保持不变，期间没有其他申请人接手该槽。
- 60秒后同一工作位按全局轮流顺序取得下一申请人；一个申请人不足以填满工作位时允许被多个独立工作位同时搜索。
- 多个申请人和多个工作位的分配必须持续推进全局轮流游标，例如 A、B、C、A、B 后下一次从 C 开始，不能固定偏向队首。
- 等待期间收到停止信号会立即安全退出。
- reset 失败时关闭整个浏览器槽；不得把未证明清理完成的页面交给下一申请人。
- `condition_continuos: true` 的确认结果不会自动把 `enabled` 改为 false，但确认不是健康复用结果，完成持久化后结束当前浏览器槽。
- `condition_continuos: false` 或省略时，完成持久化后安全停用并结束当前申请人的浏览器。

### 阶段6：状态输出与清理

修改：

- `src/app/live-batch-reporter.ts`
- `src/notifications/discord-remote-status.ts`
- `src/app/live-browser-retention.ts`
- `scripts/run-live-batch.ts`

输出安全事件：

- worker number
- route ID
- AdsPower Profile ID
- browser retained/replaced
- cooldown reason
- cooldown expiry

不得输出代理凭证或申请人隐私。

测试 SIGINT、SIGTERM、正常结束、最终提交前检查点、Profile 容量致命错误以及单个 worker 清理失败。一个 worker 的关闭失败不能阻止其他 worker 尝试关闭。

### 阶段7：审查和真实验证

先运行与改动直接相关的测试、typecheck 和 build。然后必须交给代码审查 Agent 检查完整 diff，修复所有 Critical/High 问题。

真实 AdsPower 验证至少包括：

1. 临时把 `runtime.concurrentBrowsers` 设为2，确认只出现两个活跃浏览器。
2. 确认两个工作位使用不同的 AdsPower Profile，且没有交叉占用。
3. 真实出现 `NO_SLOTS` 后确认窗口未关闭、Profile ID 未变、代理未变，并确认该工作位原地暂停约60秒后才按轮流顺序开始下一申请人。
4. 临时准备“1个启用申请人、多个工作位”和“多个申请人、多个工作位”两种数据，确认前者会让多个独立工作位同时搜索同一申请人，后者会持续推进全局轮流游标。
5. 自然出现代理连接失败时，确认只有对应工作位关闭浏览器，该代理立即进入永久 `DISABLED`，工作位在15秒全局启动门槛允许后换其他路线。
6. 自然出现拒绝或限流时，确认路线进入约15分钟冷却。
7. `condition_continuos: true` 的测试申请人预约后保持 `enabled`；false/省略的申请人在状态和 PDF 安全保存后变为 false。
8. 在不可逆最终提交前停止。
9. 清理测试浏览器，确认所有测试 Profile 均为 inactive，保护 ID `k1578wth` 未被停止或删除。
10. 把 `runtime.concurrentBrowsers` 恢复为测试前的值。

如果真实运行中没有自然出现某种失败，必须如实说明，并用确定性的集成测试证明该分支；不得人为破坏生产代理或伪造真实网站结果。

## 完成标准

只有同时满足以下条件才能报告完成：

- 新浏览器启动间隔来自统一 config；NO_SLOTS 固定精确等待60秒，普通路线至少冷却15分钟，明确代理无响应立即永久拉黑。
- 新浏览器启动的15秒门槛与槽内申请人轮转没有相加；`NO_SLOTS` 强制整个工作位原地等待60秒后再按轮流顺序取人。
- 多余工作位可以并行搜索同一申请人；多个申请人之间的全局轮流游标不会固定偏向队首。
- `concurrentBrowsers` 与同时活跃的 AdsPower 浏览器数量一致。
- `NO_SLOTS` 的第二轮确实复用了同一个浏览器/Profile/代理。
- 代理连接失败路线为永久 `DISABLED`，普通路线失败为15分钟。
- 冷却跨重启有效且不保存代理凭证。
- `condition_continuos` 只承担预约后是否保持申请人 enabled 的职责，不承担时间配置职责。
- Profile 上限、出口 IP 身份、保护名单和桌面系统规则没有回归。
- 真实 AdsPower 流程已验证并在不可逆最终提交前停止。
- 所有测试产生的浏览器均已安全关闭，保护 Profile 未被触碰。

## 当前工作区提醒

本分支名为 `browser-profile`。开始执行前先运行 `git status --short`。当前工作区已有与 AdsPower 改造相关的未提交内容；这些内容属于用户，执行 Session 不得使用 reset、checkout 或整文件覆盖来清理它们。必须按文件和 hunk 精确修改、精确暂存。

最近相关提交包括：

```text
461d39e fix(network): scope collector proxy evidence
36ea794 fix(network): bound proxy evidence to critical failures
40c03d5 feat(config): configure AdsPower browser systems
```

执行前需要阅读这些提交和当前未提交 diff，避免重复实现或回退已经完成的 AdsPower、Aceptar 代理错误识别及系统选择配置。
