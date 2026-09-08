# Task 2 report — locator-keyed appointment history

## RED

Command:

```text
npm test -- tests/booking/appointment-status-store.test.ts
```

Before the implementation, the focused file ran 19 tests and failed 3 as expected:

- schema-v1 data still returned `schemaVersion: 1` instead of a migrated v2 record;
- a second locator still raised `APPOINTMENT_LOCATOR_CONFLICT`;
- contradictory facts for a repeated locator did not fail closed.

## GREEN

Focused command:

```text
npm test -- tests/booking/appointment-status-store.test.ts
```

Result: exit code 0; 1 test file passed and 19 tests passed.

Typecheck command:

```text
npm run typecheck
```

Result: exit code 0; TypeScript completed without diagnostics.

## Changes

- Upgraded newly-created status records to schema v2 with ordered `appointments[]` history entries.
- Added lossless, read-time schema-v1 normalization. Loading a legacy file does not rewrite it.
- Added `latestAppointment()`, `appointmentByLocator()`, locator-idempotent append behavior, and fail-closed immutable-fact conflict detection.
- Scoped PDF and Discord status mutations to an explicit or derived locator so one appointment cannot overwrite another appointment's delivery state.
- Exported appointment status-store APIs through `src/booking/index.ts`.
- Kept enumerable legacy views for current recovery callers while the writer persists only the v2 history shape.

## Migration compatibility

Schema-v1 `CONFIRMED` records become one v2 history entry containing the original confirmation, PDF evidence/status, Discord status, and timestamps. `NONE` and `RESULT_UNKNOWN` records keep their attempt state without inventing a history entry. Migration is performed on read and is not persisted until a caller explicitly saves the normalized record.

## Commit

`ed3008c feat(booking): persist locator-keyed appointment history`

Fix round commit: `5439dd4 fix(booking): preserve history across concurrent updates`

## Concerns

- The pre-fix full suite's legacy-shape assertion is now covered by the enumerable compatibility adapter; the complete suite passes after the fix round.

## Fix round 1

### RED

Command:

```text
npm test -- tests/booking/appointment-status-store.test.ts tests/scripts/run-live-batch.test.ts
```

After adding regression tests, the command failed as expected: the focused store file reported 22 tests with 3 failures (history was rejected by `withAppointmentResultUnknown`, `store.update` was missing, and the old raw-shape assertion still expected top-level fields); the live-batch file's 14 tests passed.

### GREEN

Commands:

```text
npm test -- tests/booking/appointment-status-store.test.ts tests/scripts/run-live-batch.test.ts
npm run typecheck
```

Results: both focused files passed, 37/37 tests passed; typecheck exited 0 without diagnostics.

The complete regression suite was also run:

```text
npm test
```

Result: exit code 0; 85 test files and 956 tests passed.

### Fixes

- `RESULT_UNKNOWN` now preserves existing appointment history and is accepted by v2 validation, allowing reconciliation after earlier confirmations.
- Added serialized store-level `update()`, plus `mutate()` and `updateRecord()` aliases, for atomic read-modify-write locator appends across concurrent callers.
- Made legacy views enumerable for in-memory/structured-clone compatibility while the atomic writer strips them from persisted v2 JSON; consistency checks reject stale or hand-edited compatibility data.
- Added focused locator-scoped PDF/Discord, structured-clone, history-preservation, and concurrent-update tests.

### Remaining lifecycle handoff

`scripts/run-live-batch.ts` was intentionally not modified in this round. Its `onAuthoritativeEmpty` callback must use a v2-preserving update (clear the current unknown latch while retaining `appointments[]`) in the subsequent lifecycle task. The new `AppointmentStatusStore.update()` callback is the required interface for that change.

## Fix round 1 review

限定复审范围：仅检查 `5439dd4..64cfcf7` 修复 diff；不重复执行已记录测试。

| 检查项 | 判定 | 依据 |
|---|---|---|
| `RESULT_UNKNOWN` 与旧历史共存 | ADDRESSED | `withAppointmentResultUnknown()` 不再因已有 `appointments[]` 拒绝；v2 校验也允许 `appointmentState: "RESULT_UNKNOWN"` 搭配既有历史，并在转换时保留历史条目。 |
| 并发追加不丢历史 | ADDRESSED | 新增的 `AppointmentStatusStore.update()` 在同一文件队列内完成读—改—写；后续调用读取前一调用已写入的快照，locator 追加不会互相覆盖。 |
| `structuredClone` 后旧调用方兼容 | ADDRESSED | 兼容视图改为可枚举 getter，clone 后会保留 `appointment/pdf/discord` 数据；v2 校验会核对这些视图，内部写入仍由 `coreRecord()` 去除兼容字段。 |

### New Critical/Important findings

未发现由该修复 diff 引入的新的 Critical 或 Important 问题。
