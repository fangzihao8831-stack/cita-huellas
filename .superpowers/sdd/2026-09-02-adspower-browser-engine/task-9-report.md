# Task 9 — final AdsPower safety fixes

## Delivered

- AdsPower mutation errors now expose `retryable` and `ambiguous` metadata.
  HTTP 408/425/5xx, malformed or truncated HTTP-200 bodies, oversized bodies,
  and rate-limited mutation responses are classified as uncertain. Clear 4xx
  rejections remain definitive.
- The API client never automatically resends a mutation. Read-only list/status
  calls may still retry rate limits. The registry uses the existing fresh
  marker/catalog/status reconciliation paths for create, update, start/stop,
  and delete.
- Production default profile acquisition now uses one process-level
  AdsPower client and a scheduler that serializes requests, keeps adjacent
  requests at least 500 ms apart, and keeps adjacent list calls at least 1 s
  apart. Endpoint discovery remains per request so an AdsPower restart can
  publish a new local API port.
- `run-live-batch` now has direct integration-test seams. Tests exercise the
  real batch coordinator wiring for checkpoint abort and fatal retained-browser
  cleanup, preserving the original fatal error.
- Removed the duplicate unreachable `RUN_UNTIL_*` branch in
  `src/app/applicant-attempt.ts` without changing its result mapping.

## TDD evidence

RED:

```text
npm test -- --run tests/browser/adspower/adspower-api.test.ts
26 new mutation/scheduler tests failed before the API classification,
shared scheduler, and default-client changes.

npm test -- --run tests/browser/adspower/adspower-api.test.ts -t "serializes three clients"
the three-client spacing test failed with [1000, 1000, 1000] before the
scheduler serialized the actual request tasks.

npm test -- --run tests/scripts/run-live-batch.test.ts -t "real batch"
the direct wiring tests failed because runBatch was not exposed for the
real coordinator path; after exposure they first failed on an invalid test
cooldown, then passed after the fixture was corrected.
```

GREEN:

```text
npm test -- --run tests/browser/adspower/adspower-api.test.ts
54/54 passed

npm test -- --run tests/browser/persistence/persistent-profile-registry.test.ts tests/browser/persistence/persistent-profile-registry-lifecycle.test.ts
43/43 passed

npm test -- --run tests/scripts/run-live-batch.test.ts -t "real batch"
2/2 passed through the real runBatch → LiveBatchCoordinator wiring

npm test -- --run tests/browser/adspower/adspower-api.test.ts tests/browser/persistence/persistent-profile-registry.test.ts tests/browser/persistence/persistent-profile-registry-lifecycle.test.ts tests/scripts/run-live-batch.test.ts
129/129 passed

npm run typecheck
passed

npm run build
passed

npm test
88 files and 1047/1047 tests passed

git diff --check
passed; only Git line-ending warnings were emitted.
```

## Ownership

Safe to commit from this task:

- `src/browser/adspower/adspower-api.ts`
- `src/browser/adspower/adspower-errors.ts`
- `src/browser/adspower/adspower-types.ts`
- `src/browser/persistence/persistent-profile-registry.ts`
- `tests/browser/adspower/adspower-api.test.ts`
- `tests/browser/persistence/persistent-profile-registry.test.ts`
- this report

The following files remain mixed/uncommitted and must be staged only with the
parallel integration owner's changes: `scripts/run-live-batch.ts`,
`tests/scripts/run-live-batch.test.ts`, `src/app/applicant-attempt.ts`,
`tests/applicant-attempt.test.ts`, `src/app/live-batch-reporter.ts`,
`src/app/live-browser.ts`, `src/batch/live-batch-coordinator.ts`,
`tests/app/live-batch-reporter.test.ts`, `tests/app/live-browser.test.ts`,
`tests/batch/live-batch-coordinator.test.ts`, and
`src/network/prepared-live-route-transport.ts` with its test.
