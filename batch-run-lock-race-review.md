# Batch run lock stale-race review

## Findings

未发现 Critical、High 或 Medium 问题。

上一轮 HIGH 已修复：跨进程 stale-replacement 测试现在把每个 child 的真实 `process.pid` 写入锁记录（`tests/batch/batch-run-lock.test.ts:247`、`:280-284`），只对父进程先用真实探测确认退出的 seed PID 设置 barrier（`:219-232`、`:262-270`）；其他 PID 均执行与生产一致的 `process.kill(pid, 0)` / `EPERM` 判断（`:271-276`）。测试还核对锁文件 PID 等于 A child 的真实 PID（`:119-121`）。

## Verified implementation properties

- `withBatchLockClaim()` 没有递归获取同一 endpoint；创建、stale compare/remove、release 都是短临界区，旧的无自死锁结论没有回归。
- stale 删除仍在 claim 内重读，并绑定完整 `pid + token + startedAt`；记录改变或新 owner 存活时不会 rename。
- release 仍在 claim 内精确匹配 owner，并先 rename 到唯一 quarantine 路径再删除；Windows 上不存在协作 contender 可利用的 delete 空窗。
- malformed 内容仍 fail closed；底层 `FileLease` 仍由 Windows named pipe / Linux abstract socket 提供 OS ownership。
- 新 crash 测试让真实 child 持有同一 batch claim endpoint，`SIGKILL` 后等待 `close`，再由第二个 child 获取并释放（`:141-190`、`:304-330`），实际覆盖内核回收。
- 两个测试的 `finally` 都会强制终止仍存活 child，并以 5 秒 timeout 等待 `close`（`:129-137`、`:177-189`、`:359-383`）；本机 Windows 循环后未发现残留 batch-test Node 进程。

## Verification run

- `npm test -- tests/batch/batch-run-lock.test.ts`: 1 file, 5/5 passed.
- focused five-test loop: 20/20 passed.
- `npm test -- tests/browser/persistence/persistent-profile-registry.test.ts tests/browser/persistence/persistent-profile-registry-lifecycle.test.ts`: 2 files, 60/60 passed.
- `npm run typecheck`: passed with no diagnostics.
- post-loop process check: `remaining_batch_test_node_processes=0`.
- 未启动生产 batch；除覆盖本审查报告外未修改源码或测试。

## Review Summary

| Severity | Count | Status |
|----------|-------|--------|
| CRITICAL | 0 | pass |
| HIGH | 0 | pass |
| MEDIUM | 0 | pass |
| LOW | 0 | pass |

Verdict: APPROVE — 测试证据修复满足真实 PID、真实存活探测、crash recovery、Windows 有界退出与无子进程泄漏要求；实现结论无回归。
