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
