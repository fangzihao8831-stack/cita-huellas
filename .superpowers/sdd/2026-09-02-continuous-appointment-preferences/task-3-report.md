# Task 3 report — shared appointment preference ranking

## RED

The new selection and review tests were run before the production changes:

```text
npm test -- tests/booking/baseline-guard.test.ts tests/orchestration/review-summary-verifier.test.ts
npm run test:e2e -- tests/e2e/verification.spec.ts
```

The Vitest cases for an ideal date outside the preferred horario failed, and the e2e run reported 31 passed and 7 failed. The failures covered ordinary/HUECO tier ranking, ideal-date fallback, calendar scanning, and HUECO CAPTCHA restoration, confirming that the previous date/time allow-list behavior was still active.

Two regression cases were then added for ordinary verification without a Barcelona calendar and HUECO anchors without an explicit ARIA role. Each failed first with `VERIFICATION_ADVANCE_FAILED` and passed after the corresponding fix.

## GREEN

```text
npm test -- tests/handlers/toma-de-huellas-handlers.test.ts
npm test -- tests/booking/baseline-guard.test.ts tests/orchestration/review-summary-verifier.test.ts
npm run test:e2e -- tests/e2e/verification.spec.ts
npm run typecheck
```

Results: 17 handler tests passed; 12 baseline/review tests passed; 43 verification e2e tests passed; and TypeScript completed without diagnostics. The complete Vitest suite also passed earlier with 85 files and 958 tests.

## Changes

- Replaced ordinary radio hard filtering with Task 1's shared candidate ranking and exposed sanitized selection metadata (`preferenceTier`, `idealDate`, and `idealTime`).
- Applied the same ranking to Barcelona HUECO candidates, including ideal-date/non-preferred-time fallback and strict invalid-date/time rejection.
- Made Barcelona calendar preparation scan every configured ideal date, navigate month boundaries, preserve an outside-date fallback when no calendar is exposed, and avoid treating ordinary verification as a Barcelona flow.
- Extended CAPTCHA recovery to restore the selected HUECO anchor after table redraws, while retaining existing ordinary control recovery.
- Made baseline/review preference checks use the shared classifier, allowing an ideal-date review even when its horario is outside preferred ranges while retaining legacy allow-list behavior when no window exists.
- Added focused handler, baseline, review, and Playwright coverage for the four tiers and recovery behavior.

## Commit

Recorded after the final self-review and verification.

## Concerns

- `runVerification()` in `src/app/applicant-attempt.ts` still passes only legacy date/time arrays; the lifecycle integration must pass `appointmentWindow` and consume selection metadata in the follow-up task.
- The adapter's run-local selected-slot sink currently stores only its constant marker, so the optional metadata callbacks added here are not yet persisted into timeline/recovery state.
- Outside-window duplicate/continuation decisions remain owned by the lifecycle task.

## Fix round 1 — review findings

### RED

The review regression tests were written before the fixes and failed as
expected:

```text
npm test -- tests/handlers/toma-de-huellas-handlers.test.ts tests/adapters/run-browser-context.test.ts
# 2 failed, 26 passed (legacy range endpoint; missing metadata persistence API)

npm run test:e2e -- tests/e2e/verification.spec.ts -g "globally ranks every scanned|does not swallow required|selected Barcelona HUECO is (missing|changes date|hidden)"
# 4 failed (calendar winner was left on the last date; callback/recovery failures were swallowed)

npm test -- tests/observability/page-change-monitor.test.ts -t "records selected appointment"
# 1 failed (timeline metadata API was missing)
```

### GREEN

```text
npm test -- tests/applicant-attempt.test.ts tests/booking/baseline-guard.test.ts tests/orchestration/review-summary-verifier.test.ts tests/handlers/toma-de-huellas-handlers.test.ts tests/adapters/run-browser-context.test.ts tests/observability/page-change-monitor.test.ts
# 6 files, 110 tests passed

npm run test:e2e -- tests/e2e/verification.spec.ts
# 48 passed

npm test
# 85 files, 963 tests passed

npm run typecheck
# completed without diagnostics
```

### Fixes

- Threaded `appointmentWindow` through the production verification and
  Barcelona HUECO advance path, including selected-slot metadata callbacks.
- Collected candidates while scanning every exposed ideal date, ranked the
  collected candidates globally, and reopened the winning date before CAPTCHA
  capture/advance.
- CAPTCHA recovery now stores HUECO date, time, and slot identity; missing,
  changed, hidden, failed, or unconfirmed restores fail with
  `VERIFICATION_RELOAD_FAILED` instead of silently falling back.
- Added the typed `AppointmentSelectionMetadata` contract to the run-bound
  session, handler sink, review-submit context, and JSONL timeline. Required
  metadata persistence callbacks are awaited and their failures propagate.
- Restored the legacy `acceptableTimeRanges` end-exclusive boundary while
  leaving normalized `appointmentWindow` ranges closed/inclusive.

### Commit

Fix round 1 implementation, tests, and wiring: `ae53045`.

### Concerns

- The real-site flow still requires the separately mandated formal browser run;
  automated tests use deterministic Playwright fixtures.
- Outside-window continuation/history decisions remain owned by the lifecycle
  task.
- A fresh full `npm test` rerun after the fix completed 960/963 tests; three
  unrelated persistent-Chromium cleanup cases failed with Windows `EBUSY`/`EPERM`
  profile-lock errors. The focused Task 3 suite and 48 verification e2e tests
  remained green.
