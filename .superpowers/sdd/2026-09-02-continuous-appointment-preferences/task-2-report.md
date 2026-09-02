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
- Kept non-enumerable legacy views for current recovery callers; persisted JSON contains the v2 history shape.

## Migration compatibility

Schema-v1 `CONFIRMED` records become one v2 history entry containing the original confirmation, PDF evidence/status, Discord status, and timestamps. `NONE` and `RESULT_UNKNOWN` records keep their attempt state without inventing a history entry. Migration is performed on read and is not persisted until a caller explicitly saves the normalized record.

## Commit

`ed3008c feat(booking): persist locator-keyed appointment history`

## Concerns

- The pre-Task-4 full suite has one expected legacy assertion failure in `tests/scripts/run-live-batch.test.ts`: its fake status-store callback still matches the old enumerable top-level `appointment/pdf/discord` shape. The focused appointment-store tests and typecheck pass; Task 4's lifecycle wiring should consume the v2 history helpers and update that assertion.
