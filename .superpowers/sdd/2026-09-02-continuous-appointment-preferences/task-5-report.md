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

## Fix round 1 — review findings

### RED

Command:

```text
npm test -- tests/notifications/discord-remote-status.test.ts
```

Result: exit code 1; 3 tests failed and 29 passed. The failures reproduced unsafe `__proto__`/`constructor` locator handling, a repeated SENT confirmation creating a replacement message after a simulated PATCH failure, and a PDF PATCH 404 that retained the old message as SENT.

### GREEN

Focused Task 5 command:

```text
npm test -- tests/applicant-attempt.test.ts tests/notifications/discord-remote-status.test.ts tests/scripts/run-live-batch.test.ts
```

Result: exit code 0; 3 test files passed and 98 tests passed.

Typecheck:

```text
npm run typecheck
```

Result: exit code 0; TypeScript completed without diagnostics.

Repository test suite:

```text
npm test
```

Result: exit code 0; 85 test files passed and 995 tests passed.

### Changes

- Appointment maps now use a null prototype, own-property lookup, and safe property definition so special locator strings cannot mutate or resolve through `Object.prototype`.
- Repeated `markConfirmed()` calls preserve a locator that already has SENT confirmation plus a message ID; they do not reset it to PENDING or trigger a duplicate message.
- A PDF PATCH 404 clears the locator message ID and returns confirmation delivery to PENDING. The next flush creates a replacement confirmation first, then attaches the pending PDF to that new message.
- Removed the unused `pdfKey` field and moved locator confirmation/PDF flushing, validation, and delivery helpers into `src/notifications/discord-appointment-delivery.ts`, reducing the remote status class complexity.

### Commit

Implementation commit: `d15106f fix(booking): harden appointment Discord retries`.

### Concerns

- The formal live website flow remains a project-level follow-up and was not run; no irreversible appointment submission was performed.
- Existing unrelated working-tree changes were not staged or modified.

## Fix round 2 — focused state split

### Baseline

Before the refactor, the protected suites passed:

```text
npm test -- tests/notifications/discord-remote-status.test.ts tests/scripts/run-live-batch.test.ts
```

Result: exit code 0; 2 test files passed and 57 tests passed.

### GREEN

After moving appointment state operations and shared PDF ownership helpers into `src/notifications/discord-appointment-delivery.ts`:

```text
npm test -- tests/notifications/discord-remote-status.test.ts tests/scripts/run-live-batch.test.ts
```

Result: exit code 0; 2 test files passed and 57 tests passed.

```text
npm run typecheck
```

Result: exit code 0; TypeScript completed without diagnostics.

The refactored `src/notifications/discord-remote-status.ts` is 794 lines, below the 800-line threshold.

### Changes

- Moved locator confirmation/PDF state mutation, safe map cloning, trusted PDF validation, and applicant/appointment PDF flush helpers behind focused, typed module interfaces.
- Kept `DiscordRemoteStatus` public overloads and transport compatibility unchanged; no behavior or persisted schema changes were introduced.

### Commit

Implementation commit: `680cfa8 refactor(booking): isolate appointment state delivery`.

### Concerns

- The formal live website flow remains a project-level follow-up and was not run; no irreversible appointment submission was performed.
- Existing unrelated working-tree changes were not staged or modified.
