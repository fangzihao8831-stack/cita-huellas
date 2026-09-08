# Shadow Ban / 代理永久黑名单真实 lease ownership 最终复审

## Findings

无 Critical、High 或 Medium finding。

## Verified behavior

- release 已 in-flight、late discard 第一次 delete 失败时，generic close 不会报告成功，cleanup proof 保持 false；旧 OS lease 若已完成释放，retry 会先在 registry lock 内重新竞争同一 IPC endpoint。
- 使用真实 `FileLease` 的竞争测试确认：竞争者已占用 endpoint 时，retry 以 `PERSISTENT_PROFILE_IN_USE` 失败，不调用第二次 delete，也不产生 cleanup proof。
- 无竞争者时，retry 取得新的真实 OS lease 后才执行第二次 delete；传入 destructive boundary 的 lease 两次均为实际持有状态。delete 成功后新 lease 被释放，随后同一 resource key 可由竞争者重新取得。
- `discardPersistedProfile` 在远端 delete 紧前再次检查当前 lease 的 `isActuallyHeld`。当前 lease 在 registry lock 内完成替换，generic release 只持有旧 handle，未见可让旧 release 关闭新 handle 的 TOCTOU 路径。
- reacquire 获取失败不会遗失新 handle；delete 后的 lease close 失败会保留当前 handle并清除失败 promise，后续调用可继续 release。`deletionComplete` 与共享 release promise 避免重复 delete/release。
- 持续失败路径可重复调用且未见 deadlock。generic 完全 release 后才到达的 late discard明确拒绝 `ADSPOWER_PROFILE_DISCARD_LEASE_RELEASED`。
- 其余 14 个 review suites 未见新的 Critical/High 回归。

## Independent reproduction

使用真实 `acquireFileLease`、`createPublicLease` 和 release gate 独立复现无竞争 retry：

```text
first=DELETE_FAILED
generic=DELETE_FAILED
retry=fulfilled
deletes=2
deleteOwnership=[true,true]
leaseHeldAfter=false
sameKeyCompetitorAfter=true
```

这确认第二次 delete 并非依赖逻辑 boolean：执行时持有新的 OS endpoint，完成后 endpoint 已释放。

## Verification

```text
npm test -- --run tests/browser/adspower/adspower-live-context.test.ts tests/browser/persistence/persistent-profile-registry-lifecycle.test.ts tests/browser/persistence/persistent-profile-registry.test.ts
```

Result: 3 files passed, 82 tests passed（当前分支比任务描述的 81 多 1 个测试）。

```text
npm test -- --run tests/network/live-network-route.test.ts tests/network/live-network-route-pool.test.ts tests/network/live-network-route-state-store.test.ts tests/network/prepared-live-route-transport.test.ts tests/batch/live-batch-coordinator.test.ts tests/scripts/run-live-batch.test.ts tests/app/live-batch-reporter.test.ts tests/applicant-attempt.test.ts tests/app/thread-browser-slot.test.ts tests/app/live-browser.test.ts tests/app/live-browser-retention.test.ts tests/app/browser-exit-identity.test.ts tests/browser/adspower/adspower-live-context.test.ts tests/browser/persistence/persistent-profile-registry-lifecycle.test.ts
```

Result: 14 files passed, 285 tests passed.

```text
npm run typecheck
```

Result: passed without TypeScript diagnostics.

## Review Summary

| Severity | Count | Status |
|----------|-------|--------|
| CRITICAL | 0 | pass |
| HIGH | 0 | pass |
| MEDIUM | 0 | pass |
| LOW | 0 | pass |

Verdict: APPROVE — 未发现需要阻止合并的 finding。
