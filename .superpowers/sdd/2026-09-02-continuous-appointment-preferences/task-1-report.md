# Task 1 report — applicant preferences and shared ranking policy

## RED

Command:

```text
npm test -- tests/domain/appointment-preferences.test.ts tests/security/local-applicant-source.test.ts tests/security/applicant-case-fingerprint.test.ts tests/applicant-attempt.test.ts
```

Expected failure observed: exit code 1. The new preference tests failed because the domain exports were missing, the local source did not normalize `condition_continuos` or validate `appointmentWindow`, the fingerprint did not bind the new preferences, and `runApplicantAttempt()` still sent empty legacy date/time arrays.

## GREEN

Focused command:

```text
npm test -- tests/domain/appointment-preferences.test.ts tests/security/local-applicant-source.test.ts tests/security/applicant-case-fingerprint.test.ts tests/applicant-attempt.test.ts
```

Result: exit code 0; 4 test files passed and 59 tests passed.

Typecheck command:

```text
npm run typecheck
```

Result: exit code 0; TypeScript completed without diagnostics.

Full-suite verification also completed with `npm test`: 85 test files and 948 tests passed.

## Changes

- Added normalized appointment-window/time-range validation, inclusive date classification, four-tier ranking, chronological tie-breaking, and invalid-candidate exclusion in `src/domain/appointment-preferences.ts`, exported through the domain barrel.
- Added normalized `condition_continuos` and optional `appointmentWindow` to local applicants and booking cases, while keeping the legacy date/time preference fields populated for existing consumers.
- Included non-default continuous/date/time preferences in applicant fingerprints while preserving the legacy/default digest and excluding `enabled`.
- Added focused tests for defaults, strict dates/times, no-window behavior, all ranking tiers, ties, fingerprint changes, source validation, and booking-case wiring.

## Commit

This report is included in the single implementation changeset; the resulting commit hash is recorded in the task handoff.

## Concerns

- The public tier values are string constants (`IDEAL_DATE_IDEAL_TIME`, `IDEAL_DATE_OTHER_TIME`, `OUTSIDE_DATE_IDEAL_TIME`, `OUTSIDE_DATE_OTHER_TIME`) for downstream selection and timeline consumers.
- Legacy `acceptableDates` is expanded to every date in a configured inclusive window so older consumers continue to see concrete acceptable dates.
