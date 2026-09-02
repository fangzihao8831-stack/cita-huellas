# Task 4 report — AdsPower CDP runtime

## Delivered

- Added `src/browser/adspower/adspower-live-context.ts` as the only live browser boundary: lease start, CDP attach, AdsPower default-context adoption, inherited-tab cleanup, one maximized `about:blank`, run binding, and ordered/idempotent cleanup.
- Reworked `openLiveBrowserRuntime` to prepare the route and resolve the real exit IP before acquiring a profile. It passes the original proxy descriptor to AdsPower, reports both logical and remote profile IDs, and keeps observer failures non-blocking.
- Removed production local Chromium launch, persistent `userDataDir` paths, context creation options, process scans, and obsolete profile/stealth/native modules.
- Routed cancellation through the runtime owner, reused one guarded AdsPower page for province scouting, and rendered HTML receipts in a temporary page from the worker's current context with all requests aborted.
- Made the HAR API return no context options and exposed `LIVE_HAR_UNAVAILABLE_REASON` so AdsPower CDP runs do not claim unsupported HAR capture.

## TDD evidence

RED before implementation:

```text
npm test -- --run tests/browser/adspower/adspower-live-context.test.ts
1 test file failed: module `src/browser/adspower/adspower-live-context.js` was missing.
```

GREEN focused runs:

```text
npm test -- --run tests/browser/adspower/adspower-live-context.test.ts tests/app/live-browser.test.ts
Test Files  2 passed
Tests       9 passed

npm test -- --run tests/applicant-attempt.test.ts tests/receipt/verified-pdf-exporter.test.ts tests/scout/province-scout.test.ts tests/extraction/dom-extractors.test.ts tests/observability/live-har-capture.test.ts tests/adapters/run-browser-context.test.ts
All selected files passed (the scout/extraction fixture runs use a test-only browser).
```

Verification:

```text
npm run typecheck   # passed
npm run build       # passed
git diff --check     # passed

npx playwright test tests/e2e/cancellation-preparer.spec.ts --reporter=line
9 passed (57.8s)
```

## Review fixes

- Cancellation now treats runtime-close failure as a failed CLI run, adopts the
  runtime through pending retention, and preserves the cleanup error. The
  cancellation runtime test exercises the open → operation → owner-close path.
- AdsPower CDP attachment requires exactly one default context. Zero and
  multi-context responses stop the started profile and release only after the
  lease stop proves inactivity.
- `runProvinceScoutWithAdsPower` is the production scout entry point. It opens
  one exclusive AdsPower runtime, passes its page to the existing scout
  algorithm, and closes or retains the owner on every outcome.
- Debug-enabled live attempts now emit a hashed, structured
  `DEBUG_ARTIFACT_UNAVAILABLE` record containing
  `ADSPOWER_CDP_HAR_UNAVAILABLE`; the applicant-attempt call chain invokes it
  before AdsPower startup.
- Cancellation business failures now run a controlled, best-effort diagnostics
  callback against the still-open AdsPower session before owner cleanup. A
  diagnostics error is ignored so it cannot replace the original business
  failure; runtime close and pending-retention failures still follow the
  existing cleanup/error path.

The review-focused rerun passed 163 tests across cancellation, AdsPower
runtime, live attempts, HAR diagnostics, scouting, PDF, extraction, and run
context suites.

The final cancellation-focused rerun passed all 4 runtime-ownership tests,
including diagnostics-before-close and diagnostics-failure preservation. The
final TypeScript check also passed.

The full Vitest run completed 975/978 tests. The three failures are pre-existing Task 1 configuration assertions outside Task 4: two still assume the old menu field sequence and one still expects the old profile limit of 25 instead of the v2 limit of 15.

## Ownership note

The following files contained user/parallel-agent changes before Task 4 and remain mixed/uncommitted so those hunks are not accidentally staged:

- `src/app/live-browser.ts`
- `src/app/applicant-attempt.ts`
- `tests/app/live-browser.test.ts`
- `tests/applicant-attempt.test.ts`

The pre-existing changes in `scripts/run-live-batch.ts`, `src/app/live-batch-reporter.ts`, `src/batch/live-batch-coordinator.ts`, `src/network/prepared-live-route-transport.ts`, the continuous-task report, and the plan document were not staged.

## Remaining external verification

No live AdsPower installation was exercised in this environment. The runtime path is ready for the real Local API/CDP create/start/attach/stop check with an unprotected test profile; that check must be performed before production use.
