# AdsPower Browser Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace local Chromium and filesystem browser profiles with AdsPower while preserving the existing appointment and scheduling behavior.

**Architecture:** Keep the coordinator, route pool, exit-IP identity, and appointment automation. Introduce a validated AdsPower Local API client and a remote-profile lifecycle manager, then attach Playwright to AdsPower over CDP. Remove every live filesystem-profile and local Chromium path.

**Tech Stack:** TypeScript, Node.js, Playwright CDP, Vitest, AdsPower Local API V2

**Spec:** `docs/superpowers/specs/2026-09-02-adspower-browser-engine-design.md`

## Global Constraints

- AdsPower is the only live browser engine; no local Chromium fallback and no live `userDataDir` remain.
- One running AdsPower profile belongs to one worker.
- Preserve appointment-domain, scheduling, route, cooldown, checkpoint, and confirmation behavior.
- Preserve real exit-IP-based profile reuse and every existing network mode.
- AdsPower receives original proxy credentials, never an ephemeral bridge endpoint.
- Maximum remote profile count is 15; protected ID `k1578wth` is never stopped for eviction or deleted.
- All code must be written by a `gpt-5.6-luna` agent at reasoning `max` using strict red-green TDD.
- Do not overwrite or revert unrelated dirty-worktree changes.
- Real acceptance must stop before irreversible final appointment submission.

---

### Task 1: Configuration contract and raw proxy representation

**Files:**
- Modify: `src/config/unified-settings.ts`
- Modify: `src/config/unified-settings-definitions.ts`
- Modify: `src/network/live-network-settings.ts`
- Modify: `src/network/live-network-route.ts`
- Modify: `src/network/live-proxy-bridge.ts`
- Modify: `src/network/prepared-live-route-transport.ts`
- Modify: `scripts/run-live-batch.ts`
- Modify: `settings.local.json`
- Modify: `.env.example`
- Delete: `network.example.json`
- Test: `tests/config/unified-settings.test.ts`
- Test: `tests/network/live-network-settings.test.ts`
- Test: `tests/network/live-network-route.test.ts`
- Test: `tests/scripts/run-live-batch.test.ts`

**Interfaces:**
- Produces `profiles: { maxProfiles: number; protectedIds: readonly string[] }`; `maxProfiles` is a positive per-deployment limit and is 15 on this installation.
- Produces a route-owned original proxy descriptor containing protocol/host/port/credentials separately from prepared transport data.

- [ ] Write behavior tests for schema-v2 settings, protection-list validation, configurable positive limits (including this installation's 15), removal of the enabled/type switches, and per-URL proxy protocol parsing.
- [ ] Run the focused tests and record the expected failures caused by the old schema and route model.
- [ ] Implement the smallest schema-v2 migration and route changes; preserve every unrelated setting and behavior.
- [ ] Update local/example configuration without exposing secrets and remove obsolete legacy-network configuration handling.
- [ ] Run focused tests, typecheck, and commit only Task 1 files.

### Task 2: AdsPower Local API client

**Files:**
- Create: `src/browser/adspower/adspower-api.ts`
- Create: `src/browser/adspower/adspower-endpoint.ts`
- Create: `src/browser/adspower/adspower-types.ts`
- Create: `src/browser/adspower/index.ts`
- Test: `tests/browser/adspower/adspower-api.test.ts`
- Test: `tests/browser/adspower/adspower-endpoint.test.ts`

**Interfaces:**
- Produces strict methods to list/create/update/start/status/stop/delete profiles.
- Produces the Playwright CDP URL from a successful start response.
- Reads and validates the installed AdsPower `local_api` file without a hard-coded port.
- Serializes calls with production-safe spacing; profile list calls are spaced by at least one second.

- [ ] Write failing tests for endpoint discovery, bounded HTTP calls, complete V2 response validation, malformed responses, nonzero AdsPower codes including HTTP-200 rate limits, and proxy payload generation.
- [ ] Verify the tests fail because the API boundary does not exist.
- [ ] Implement the client with dependency-injected fetch, explicit timeouts, bounded response bodies, and sanitized errors.
- [ ] Test original HTTP/SOCKS5 credentials, `no_proxy`, create with a unique non-secret marker, proxy-only update without fabricated fingerprint settings, `last_opened_tabs: "0"`, active status, stop, delete, and paginated list behavior.
- [ ] Test `page_size`, missing pagination totals, 1–100 list limits, string-valued ports/flags, inactive responses without CDP fields, and the rule that existence comes from list rather than status.
- [ ] Run focused tests, typecheck, and commit only Task 2 files.

### Task 3: Remote AdsPower profile lifecycle and registry

**Files:**
- Replace: `src/browser/persistence/persistent-profile-registry.ts`
- Replace: `src/browser/persistence/persistent-profile-registry-codec.ts`
- Modify: `src/browser/persistence/persistent-profile-key.ts` (keep stable exit-IP hashing; remove slot/path concepts)
- Modify: `src/browser/persistence/persistent-profile-lease.ts` (keep cross-worker/process exclusive ownership)
- Modify: `src/browser/persistence/persistent-profile-registry-storage.ts` (store logical mapping/recovery metadata only)
- Delete obsolete: `src/browser/persistence/persistent-profile-assignment-witness.ts`
- Delete or reduce to metadata-only support: `src/browser/persistence/persistent-profile-filesystem.ts`
- Delete obsolete: `src/browser/persistence/persistent-profile-slot-reconciliation.ts`
- Modify: `src/browser/persistence/index.ts`
- Test: `tests/browser/persistence/persistent-profile-registry.test.ts`

**Interfaces:**
- Consumes the AdsPower client and verified exit address.
- Produces an exclusive ready lease containing logical profile ID, exit-IP hash, AdsPower profile ID, action, lifecycle-aware start/stop functions, and a release function that succeeds only after inactivity is proven.
- Implements protected-ID filtering, global remote count 15, and remote LRU eviction.

- [ ] Write failing lifecycle tests for reuse, exclusive leases, create below capacity, protection, active-profile exclusion, LRU across all remote profiles, no-candidate fatal capacity, and missing remote mappings.
- [ ] Verify each new behavior fails against the filesystem registry.
- [ ] Implement a small remote registry with no slot/userDataDir concepts and serialized catalog mutation.
- [ ] Add failing recovery tests for ambiguous create/update/start/stop/delete results and interrupted local state transitions, then implement reconciliation. Timed-out creates must be adopted by their unique marker, and unknown active or mutation state must retain ownership.
- [ ] Run focused tests, typecheck, and commit only Task 3 files.

### Task 4: AdsPower CDP browser runtime

**Files:**
- Create: `src/browser/adspower/adspower-live-context.ts`
- Modify: `src/app/live-browser.ts`
- Modify: `src/app/applicant-attempt.ts`
- Modify: `src/runtime/run-browser-context.ts`
- Modify: `src/runtime/index.ts`
- Modify: `src/observability/live-har-capture.ts`
- Replace or delete obsolete: `src/browser/profile/persistent-live-context.ts`
- Replace or delete obsolete: `src/browser/profile/browser-profile.ts`
- Replace or delete obsolete: `src/browser/profile/stable-live-profile.ts`
- Delete obsolete: `src/browser/profile/stealth-chromium.ts`
- Delete obsolete: `src/browser/profile/interactive-chromium.ts`
- Delete obsolete: `src/browser/profile/native-live-context.ts`
- Modify: `scripts/execute-cancellation.ts`
- Modify: `src/browser/public-entry.ts`
- Modify: `src/scout/province-scout.ts`
- Modify: `src/receipt/verified-pdf-exporter.ts`
- Delete obsolete local-launch modules under `src/browser/profile/`
- Modify: `src/browser/profile/index.ts`
- Modify: `src/browser/index.ts`
- Test: `tests/app/live-browser.test.ts`
- Test: `tests/browser/adspower/adspower-live-context.test.ts`
- Test: `tests/adapters/run-browser-context.test.ts`
- Test: `tests/browser/persistent-live-context.test.ts` (replace with AdsPower coverage or delete when fully superseded)
- Test: `tests/observability/live-har-capture.test.ts`
- Test: `tests/scout/province-scout.test.ts`
- Test: `tests/receipt/verified-pdf-exporter.test.ts`
- Test: `tests/applicant-attempt.test.ts`
- Test: `tests/extraction/dom-extractors.test.ts`
- Test: relevant cancellation tests

**Interfaces:**
- Consumes an AdsPower ready lease and route proxy descriptor.
- Starts the leased AdsPower profile, attaches via `chromium.connectOverCDP`, normalizes one blank page, and returns the existing `RunBoundBrowserContext` plus an idempotent runtime owner.

- [ ] Write failing tests proving no local launch occurs and verifying update/start/CDP/bind and stop/release ordering.
- [ ] Verify failures against the current Chromium runtime.
- [ ] Implement the AdsPower-only runtime: start through the lease, attach to the single AdsPower default context, close inherited pages, create/maximize one blank page, bind the existing run wrapper, and remove ephemeral/persistent local Chromium branches. Persistent cookies/storage are expected and must not be rejected as a non-fresh context.
- [ ] Route cancellation, production scouting, and verified PDF rendering through the AdsPower runtime without changing their domain behavior.
- [ ] Render PDFs on a temporary page owned by the current worker's AdsPower context with external requests blocked; make scouting reuse its guarded page instead of creating fresh browser contexts.
- [ ] Add failure tests for aborted open, CDP failure, ambiguous stop, and retained ownership; implement cleanup without releasing an uncertain active profile.
- [ ] Remove context-created HAR configuration and report its unavailability honestly while retaining screenshots, timeline, classification, request guard, and sanitized failure diagnostics. Run focused tests/typecheck and commit Task 4 files.

### Task 5: Concurrent retention, reporting, and batch integration

**Files:**
- Modify: `src/app/live-browser-retention.ts`
- Modify: `src/app/applicant-attempt.ts`
- Modify: `src/app/live-batch-reporter.ts`
- Modify: `src/batch/live-batch-coordinator.ts` only if required by the unchanged ownership contract
- Modify: `scripts/run-live-batch.ts`
- Test: `tests/app/live-browser-retention.test.ts`
- Test: `tests/applicant-attempt.test.ts`
- Test: `tests/app/live-batch-reporter.test.ts`
- Test: `tests/batch/live-batch-coordinator.test.ts`
- Test: `tests/scripts/run-live-batch.test.ts`

**Interfaces:**
- Produces worker-keyed retained runtimes with an AdsPower-profile reverse index so one worker cannot close another worker's manual window and one profile cannot belong to two workers.
- Preserves existing `PROFILE_IN_USE` route behavior and worker start spacing.
- Converts fatal AdsPower capacity exhaustion into one batch-level abort, waits for every worker's `finally`, then closes all retained runtimes without replacing the original fatal reason if cleanup also fails.

- [ ] Write failing 1/2/3-worker tests for distinct profile ownership, serialized allocation, staggered concurrent start, retained-window isolation, and safe global shutdown.
- [ ] Verify the retention and AdsPower integration tests fail against the current singleton/local-browser behavior.
- [ ] Implement the minimum integration changes without altering appointment outcomes or scheduling decisions.
- [ ] Update profile reporting to distinguish the logical exit-IP identity from AdsPower profile ID.
- [ ] Make per-worker replacement close only that worker's previous window; make global fatal cleanup all-settled and idempotent so one close failure cannot skip the others.
- [ ] Run focused tests, typecheck, and commit Task 5 files.

### Task 6: Remove local Chromium packaging and complete automated verification

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `scripts/package-lite.mjs`
- Modify: `playwright.config.ts` only if required to keep browser binaries test-only
- Modify: `src/config/unified-settings-definitions.ts` (remove the stale HAR promise)
- Modify: `README.md`
- Modify: `docs/DEVELOPER_COMMANDS.md`
- Rewrite: `docs/playwright-browser-profiles-research.md`
- Modify or delete obsolete local-browser tests and exports only where superseded
- Test: `tests/scripts/package-lite.test.ts`
- Test: entire test suite

**Interfaces:**
- Removes Playwright browser installation while retaining Playwright as the CDP client.
- Documents the AdsPower-only runtime and settings.

- [ ] Write/adjust behavior tests that prove production commands have no local browser-install or local-launch requirement.
- [ ] Remove `browser:install`, local Chromium documentation, dead exports, and dead dependencies without touching appointment logic.
- [ ] Keep local Chromium only as an explicitly installed test fixture; do not install or bundle it through production `postinstall` or the lite package.
- [ ] Remove `network.example.json` from lite-package resources, remove stale HAR promises, and document that `protectedIds` is maintained directly in `settings.local.json`.
- [ ] Run `npm run typecheck`, `npm test`, `npm run build`, and the offline end-to-end suite; fix only regressions caused by this plan.
- [ ] Search production code for `userDataDir`, `launchPersistentContext`, local Chromium launch calls, and obsolete profile settings; production live paths must have none.
- [ ] Scan the packaged artifact and reject `.local-browsers`, `ms-playwright`, Chromium, and Chrome headless-shell binaries while retaining the Playwright CDP client.
- [ ] Commit Task 6 files.

### Task 7: Real AdsPower and Asturias acceptance

**Files:**
- Modify local runtime data only: `applicant.local.json` province/target to Asturias
- Produce ignored evidence under `reports/` or `test-results/`

**Interfaces:**
- Uses installed AdsPower 7.7.18, its discovered Local API, the real proxy list, and the current applicant.
- Stops before irreversible final submission.

- [ ] Query AdsPower and record the protected profile baseline without mutating `k1578wth`.
- [ ] Exercise create, proxy configuration, start, CDP attachment, and stop using an unprotected test profile; delete only that test profile after it is proven inactive.
- [ ] Change the current applicant province/target to Asturias as explicitly requested.
- [ ] Run the real appointment flow with AdsPower and the real proxy route, collecting current DOM/network evidence.
- [ ] Stop before irreversible final submission, verify cleanup and Profile persistence, and record exactly how far the real flow reached.
