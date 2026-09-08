# Batch run lock stale-replacement race report

## Root cause

Two contenders could both read the same dead/stale record. Contender A then
renamed the old lock and created a replacement. Contender B still used its old
observation and renamed A's replacement away, so both acquire calls fulfilled.

## Regression test

`tests/batch/batch-run-lock.test.ts` now runs two real child processes with a
filesystem barrier. B pauses immediately after reading the stale record; A
replaces the record and keeps the replacement held; only then is B released to
continue. The lock records use each child’s real `process.pid`. The injected
`processAlive` barrier only special-cases the parent-confirmed exited seed PID;
all other PIDs use the production-equivalent `process.kill(pid, 0)` /
`EPERM` check. The pre-fix implementation reproduced the bug: both children
fulfilled. The fixed expectation is exactly one fulfillment, one
`BATCH_ALREADY_RUNNING` rejection, and A's replacement record remaining intact.

The same test file also starts a real child holding the exact batch claim
endpoint, terminates it with `SIGKILL`, waits for the child `close` event, then
starts a second child that acquires and releases that same claim. This verifies
kernel-backed crash recovery and bounds Windows process cleanup with an exit
timeout.

## Fix

- Reused the existing OS-owned `FileLease` implementation as an operation-level
  claim keyed to each batch-lock path. It is not a process-global lock and the
  operating system releases it if a contender crashes.
- Lock creation/write, stale compare-and-remove, and owner release are all
  serialized by that claim.
- Stale cleanup rereads the lock while holding the claim and compares the full
  observed record (`pid`, `token`, and `startedAt`) before atomically renaming
  the expected file to a unique quarantine path. A changed or active record is
  never removed.
- Release uses the same claim and exact owner-record comparison, then renames
  to a unique path before removal so Windows cannot expose a target-removal
  window.
- Malformed lock content fails closed as `BATCH_ALREADY_RUNNING`.

## Verification

- RED: `npm test -- tests/batch/batch-run-lock.test.ts` — the new test failed
  before the implementation; B fulfilled instead of rejecting.
- GREEN: focused batch-lock test — 5/5 passed, including claim crash recovery.
- Cross-process batch-lock loop — 20 consecutive runs, each 5/5 passed.
- FileLease suites — 2 files, 60/60 tests passed.
- `npm run typecheck` — passed with no diagnostics.
- Related review suites — 14 files, 253/253 tests passed.
- Earlier full suite baseline — 93 files, 1,215/1,215 tests passed before the
  review-only addition of the fifth batch-lock test.

No production batch was started and no commit was created.
