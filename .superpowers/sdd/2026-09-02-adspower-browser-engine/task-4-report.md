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
