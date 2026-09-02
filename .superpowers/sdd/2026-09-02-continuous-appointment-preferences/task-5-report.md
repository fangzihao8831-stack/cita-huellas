# Task 5 report — per-appointment PDF and Discord idempotency

## RED

Command:

```text
npm test -- tests/applicant-attempt.test.ts tests/notifications/discord-remote-status.test.ts tests/scripts/run-live-batch.test.ts
```

Result before the implementation: exit code 1; 2 tests failed and 92 passed. The failures showed that the old applicant-only PDF API rejected a locator-scoped attachment and that published PDF callbacks did not carry the authoritative locator.

After adding the explicit PDF continuation gate test, the following command also failed as expected before the gate implementation:

```text
npm test -- tests/scripts/run-live-batch.test.ts
```

Result: exit code 1; 1 test failed and 24 passed because `canContinueAfterConfirmedPdf` was not yet available.

## GREEN

Focused command:

```text
npm test -- tests/scripts/run-live-batch.test.ts tests/applicant-attempt.test.ts tests/notifications/discord-remote-status.test.ts
```

Result: exit code 0; 3 test files passed and 94 tests passed.

Typecheck command:

```text
npm run typecheck
```

Result: exit code 0; TypeScript completed without diagnostics.

Diff check:

```text
git diff --check
```

Result: exit code 0.

## Changes

- Added locator-scoped Discord appointment delivery records with separate confirmation keys, PDF keys, message IDs, PDF evidence, and retry/failure state; existing applicant-level state remains readable and supported.
- Added idempotent locator-aware `markConfirmed()` and `attachApplicantPdf()` overloads. Each locator receives its own Discord confirmation message and PDF attachment, so later continuous appointments cannot replace earlier messages or files.
- Preserved locator-scoped PDF retries across restart, validated persisted delivery records, and kept contradictory same-locator PDF evidence fail-closed.
- Propagated the authoritative locator through published-PDF callbacks and post-confirmation failures, and included it in Discord failure dedupe keys.
- Added `canContinueAfterConfirmedPdf()` and used it to gate continuous `CREATE_NEW` work on the exact appointment locator's saved PDF.

## Commit

Implementation commit: `f4f7e0d feat(booking): scope appointment PDFs and Discord delivery`.

## Concerns

- A repository-wide `npm test` run reached 84 passing files but had one unrelated timeout in `tests/browser/persistent-live-context.test.ts` (`rejects an invalid HAR path before persistent Chromium can start`); the three Task 5 suites pass.
- The formal live website flow remains a project-level follow-up and was not run; no irreversible appointment submission was performed.
- Existing unrelated working-tree changes were not staged or modified.
