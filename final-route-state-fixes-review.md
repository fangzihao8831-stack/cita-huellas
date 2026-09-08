# Route state atomic fixes final review

## Findings

未发现 Critical、High 或 Medium 问题。

## Previous findings resolution

- Fresh reservation 异常释放已修复：`src/batch/live-batch-coordinator.ts:320-350` 分别包住 start-gate 与 `ATTEMPT_STARTED`；fresh lease 出错时统一进入 `#releaseFreshRouteAfterStartFailure`（`:565-584`）。该 helper 即使 `beforeRouteRelease` 或持久 release 失败也保留原始异常，并把 cleanup failure 作为次要 `cleanupCause`；release 失败仍保持 fail-closed。clock、sleep、event 三条测试覆盖正常 release、原始错误 identity 及 secondary cleanup（`tests/batch/live-batch-coordinator.test.ts:362-438`）。
- Paused-restore child 竞争证据已修复：两个 child 都在 `save()` 紧前写 `child.started`，父进程等待该 marker 后确认 `child.done` 不存在，才解除 verification gate（`tests/network/live-network-route-state-store.test.ts:442-482`、`:521-566`）。两例均在 `finally` 解除 gate，并通过有界 `terminateAndWait` kill/wait child（`:486-490`、`:573-577`、`:657-683`），未见子进程泄漏窗口。

## Verified properties

- Fresh route 的 `IN_USE + RESERVING owner` 仍在 start gate 前以同一次持久事务提交；新异常清理没有重新引入 ownerless 窗口。
- gate/event 原始错误不会被 cleanup 错误替换；cleanup 无法证明时 route 保持 cleanup-uncertain 或 disabled，不会重新出租。
- OS `FileLease` 继续覆盖 restore 的 read/async verify/merge/write 全事务，内部只调用 unlocked helper，不递归获取同一 endpoint。
- paused restore 期间的 blacklist 与 replacement owner writer 现在确实到达 pre-save barrier 并被 lease 阻塞；restore 释放后其更新不会被旧 verification 结果覆盖。
- `DISABLED`、replacement owner、cleanup uncertainty 的单调保存逻辑，以及 Shadow Ban cooldown、proxy permanent blacklist 和 resident cleanup 语义未见回归。

## Verification

```text
npx vitest run tests/batch/batch-run-lock.test.ts tests/network/live-network-route-state-store.test.ts tests/network/live-network-route-pool.test.ts tests/batch/live-batch-coordinator.test.ts tests/scripts/run-live-batch.test.ts --reporter=dot
```

Result: 5 suites passed, 127 tests passed.

```text
npx tsc --noEmit --pretty false
```

Result: passed with no diagnostics.

未启动 production batch；除覆盖本审查报告外，未修改源码或测试。

## Review Summary

| Severity | Count | Status |
|----------|-------|--------|
| CRITICAL | 0 | pass |
| HIGH | 0 | pass |
| MEDIUM | 0 | pass |
| LOW | 0 | pass |

Verdict: APPROVE — 上一轮两个 Medium 均已修复，未发现阻止合并的问题。
