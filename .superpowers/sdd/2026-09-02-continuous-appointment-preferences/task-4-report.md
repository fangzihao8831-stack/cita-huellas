# Task 4 report — confirmation decision and continuous batch lifecycle

## RED

Command:

```text
npm test -- tests/applicant-attempt.test.ts tests/batch/live-batch-coordinator.test.ts tests/scripts/run-live-batch.test.ts
```

Result before the lifecycle implementation: exit code 1; 10 tests failed and 70 passed. The failures covered unconditional coordinator disable on continuation, missing confirmation-decision metadata, missing-date action-required handling, loss of appointment history when clearing `RESULT_UNKNOWN`, pending-PDF restart routing, and continuous non-ideal restart work.

## GREEN

Focused command:

```text
npm test -- tests/applicant-attempt.test.ts tests/batch/live-batch-coordinator.test.ts tests/scripts/run-live-batch.test.ts
```

Result: exit code 0; 3 test files passed and 80 tests passed.

Typecheck command:

```text
npm run typecheck
```

Result: exit code 0; TypeScript completed without diagnostics.

Full-suite command:

```text
npm test
```

Result: exit code 0; 85 test files passed and 974 tests passed.

## Changes

- Added authoritative confirmation date/time classification, including strict missing or malformed-date/time action-required results, preference tier metadata, ideal-date/time facts, and `continueAfterConfirmation` propagation into confirmed batch results.
- Made the batch coordinator bypass generic confirmed-disable handling only for an explicit continuation result; ordinary and explicitly terminal confirmations retain the legacy disable path.
- Persisted confirmation and post-confirmation delivery state through the atomic appointment-status update API, scoped delivery updates to the appointment locator, and retained appointment history when clearing the current `RESULT_UNKNOWN` latch after authoritative empty reconciliation.
- Prioritized pending or failed PDF recovery on restart, treated any ideal-date history as terminal, and queued `CREATE_NEW` only for enabled continuous applicants whose saved history contains no ideal date.
- Added focused applicant-attempt, coordinator, durable-handler, history-preservation, PDF-priority, and restart-continuation regression coverage.

## Commit

Implementation commit: `351b3e9 feat(booking): classify continuous confirmation lifecycle`.

The report is recorded in the follow-up documentation commit shown in the task handoff.

## Concerns

- The formal project-browser real-site flow remains required by the project instructions; this task only verified the automated suite and stopped before any irreversible submission.
- Concurrent unrelated working-tree changes were not staged or modified.

## Fix round 1

### RED

Regression command:

```text
npm test -- tests/scripts/run-live-batch.test.ts
```

Result before the fix: exit code 1; 2 tests failed and 22 passed. A disabled applicant with a saved non-ideal continuous appointment still authorized continuation, and the new pure restart-policy test could not load because the policy module had not yet been extracted.

### GREEN

Focused command:

```text
npm test -- tests/applicant-attempt.test.ts tests/batch/live-batch-coordinator.test.ts tests/scripts/run-live-batch.test.ts
```

Result: exit code 0; 3 test files passed and 82 tests passed.

Changed-source typecheck command:

```text
npx tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --lib ES2022,DOM,DOM.Iterable --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --noImplicitOverride --noFallthroughCasesInSwitch --useUnknownInCatchVariables --esModuleInterop --forceConsistentCasingInFileNames --skipLibCheck --types node src/app/continuous-appointment-policy.ts scripts/run-live-batch.ts src/app/applicant-attempt.ts src/batch/live-batch-coordinator.ts
```

Result: exit code 0; the changed production graph completed without diagnostics.

### Fixes

- Added `enabled` to the pure authoritative continuation policy and passed the source applicant's enabled state through recovery classification. `runOne` also fail-closes continuation metadata unless the applicant is enabled and explicitly continuous, so disabled receipt recovery cannot switch to `CREATE_NEW`.
- Extracted the confirmation classification and restart routing decisions into `src/app/continuous-appointment-policy.ts`. Restart policy remains pure and preserves pending-PDF and unknown-result precedence while returning `SKIP` for disabled completed history.
- Added pure-policy regression coverage for disabled continuous recovery and kept the existing restart/PDF lifecycle coverage green.

### Commit

`03a4f79 fix(booking): gate continuation on enabled applicants`

### Fix round concerns

- The repository-wide `npm run typecheck` was also attempted, but it is currently blocked by an unrelated concurrent change in `tests/network/prepared-live-route-transport.test.ts:480` (`PreparedTlsConnect` parameter optionality). The changed production graph typechecks cleanly with the command above.
