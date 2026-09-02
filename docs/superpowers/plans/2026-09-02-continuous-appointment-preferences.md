# Continuous Appointment Preferences Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-applicant ideal date/time preferences and durable continuous booking with multiple preserved appointments.

**Architecture:** Keep preference classification in a small domain module shared by ordinary slots, Barcelona HUECO selection, confirmation, and restart logic. Upgrade appointment persistence to append locator-keyed entries, then make the batch coordinator continue only after a non-ideal confirmation and its PDF have been durably completed.

**Tech Stack:** TypeScript, Node.js, Vitest, Playwright, JSON file persistence.

**Spec:** `docs/superpowers/specs/2026-09-02-continuous-appointment-preferences-design.md`

## Global Constraints

- Preserve the requested spelling `condition_continuos`.
- Missing `condition_continuos` defaults to `false`.
- Never cancel or overwrite an older appointment.
- Continuation depends only on the authoritative confirmed date, never on horario.
- A new attempt may start only after the prior appointment PDF is verified and persisted.
- Existing applicants without the new fields keep current behavior.
- Use failing tests before production changes.
- Do not run an irreversible live final submission during verification.

---

### Task 1: Applicant preferences and shared ranking policy

**Files:**
- Create: `src/domain/appointment-preferences.ts`
- Modify: `src/domain/index.ts`
- Modify: `src/domain/entities.ts`
- Modify: `src/security/local-applicant-source.ts`
- Modify: `src/security/applicant-case-fingerprint.ts`
- Modify: `src/app/applicant-attempt.ts`
- Test: `tests/domain/appointment-preferences.test.ts`
- Test: `tests/security/local-applicant-source.test.ts`
- Test: `tests/applicant-case-fingerprint.test.ts`
- Test: `tests/applicant-attempt.test.ts`

**Interfaces:**
- Produces `AppointmentWindow`, `AppointmentTimeRange`, `AppointmentPreferenceTier`, `appointmentPreferenceTier(candidate, window)`, `appointmentDateIsIdeal(date, window)`, and `rankAppointmentCandidates(candidates, window)`.
- Adds normalized `condition_continuos: boolean` and optional `appointmentWindow` to `LocalApplicant` and `BookingCase`.

- [ ] Write tests for default false, strict inclusive date validation, strict time validation, fingerprint changes, no-window semantics, four ranking tiers, and chronological ties.
- [ ] Run the focused tests and record the expected missing-field/module failures.
- [ ] Implement the smallest normalized types, validators, classifier, and ranking function.
- [ ] Pass applicant preferences into `createBookingCase()` instead of hard-coded empty arrays while preserving legacy fields for existing consumers.
- [ ] Run the focused tests and `npm run typecheck`.

### Task 2: Multiple appointment history and schema migration

**Files:**
- Modify: `src/booking/appointment-status-store.ts`
- Modify: `src/booking/index.ts`
- Test: `tests/booking/appointment-status-store.test.ts`

**Interfaces:**
- Produces schema-v2 `appointments[]`, locator-idempotent append/update helpers, `latestAppointment(record)`, `appointmentByLocator(record, locator)`, and lossless schema-v1 normalization.
- Each history entry owns confirmation, PDF status, Discord delivery data, and failures that previously lived in the single `appointment` value.

- [ ] Write migration tests proving a schema-v1 confirmation and PDF state become one unchanged history entry.
- [ ] Write failing tests proving a second locator appends, the first remains unchanged, repeated locator is idempotent, and contradictory facts fail closed.
- [ ] Run the focused tests and record the expected conflict/current-schema failures.
- [ ] Implement read-time migration and schema-v2 validation without destructive rewrites.
- [ ] Update mutation helpers to require or derive a locator and affect only its entry.
- [ ] Run appointment-store tests and `npm run typecheck`.

### Task 3: Apply the shared ranking policy to both booking surfaces

**Files:**
- Modify: `src/handlers/toma-de-huellas-handlers.ts`
- Modify: `src/interaction/verification.ts`
- Modify: `src/orchestration/review-summary-verifier.ts`
- Modify: `src/booking/baseline-guard.ts`
- Test: `tests/handlers/toma-de-huellas-handlers.test.ts`
- Test: `tests/e2e/verification.spec.ts`
- Test: `tests/orchestration/review-summary-verifier.test.ts`
- Test: `tests/booking/baseline-guard.test.ts`

**Interfaces:**
- Consumes Task 1 preference classifiers and ranking function.
- Produces a selected slot carrying `preferenceTier`, `idealDate`, and `idealTime` through CAPTCHA recovery and review verification.

- [ ] Write failing tests for all four tiers on ordinary slots and Barcelona HUECO, including ideal-date/non-ideal-time fallback.
- [ ] Write failing tests that CAPTCHA refresh restores the selected candidate and that review accepts an ideal date with another horario.
- [ ] Run tests and confirm they fail because current code treats date/time as hard filters.
- [ ] Replace duplicated hard filtering with the shared ranking policy.
- [ ] Ensure the Barcelona calendar scans ideal dates before outside-date fallback and rejects unparseable candidates.
- [ ] Run focused Vitest and Playwright tests plus `npm run typecheck`.

### Task 4: Confirmation decision and continuous batch lifecycle

**Files:**
- Modify: `src/app/applicant-attempt.ts`
- Modify: `src/batch/live-batch-coordinator.ts`
- Modify: `scripts/run-live-batch.ts`
- Modify: `src/app/run-until-batch-policy.ts` if the checkpoint result needs metadata preservation
- Test: `tests/applicant-attempt.test.ts`
- Test: `tests/batch/live-batch-coordinator.test.ts`
- Test: `tests/scripts/run-live-batch.test.ts`

**Interfaces:**
- Consumes Task 1 `appointmentDateIsIdeal()` and Task 2 history helpers.
- Adds `continueAfterConfirmation` and authoritative preference classification to the confirmed attempt result.
- Produces restart work that prioritizes pending PDF recovery, then creates another attempt only for continuous applicants with no ideal-date history.

- [ ] Write failing tests for false/first-stop, true/non-ideal-continue, true/ideal-stop, ideal-date/non-ideal-time-stop, and missing confirmed date/action-required.
- [ ] Write failing coordinator tests proving the generic confirmed-disable path is skipped only for an explicit continuation result.
- [ ] Write restart tests proving pending PDF blocks continuation and completed non-ideal history creates new work.
- [ ] Run tests and verify the current unconditional disable behavior causes the failures.
- [ ] Derive continuation from the authoritative confirmation date and propagate it through callbacks/result types.
- [ ] Remove both unconditional disable calls only for the explicit continuous non-ideal branch; keep all legacy branches unchanged.
- [ ] Run focused tests and `npm run typecheck`.

### Task 5: Per-appointment PDF and Discord idempotency

**Files:**
- Modify: `scripts/run-live-batch.ts`
- Modify: `src/app/applicant-attempt.ts`
- Modify: `src/notifications/discord-remote-status.ts`
- Modify: `src/booking/appointment-status-store.ts` only through Task 2 interfaces
- Test: `tests/scripts/run-live-batch.test.ts`
- Test: `tests/applicant-attempt.test.ts`
- Test: `tests/notifications/discord-remote-status.test.ts`

**Interfaces:**
- Consumes Task 2 locator-keyed appointment mutations.
- Produces locator-scoped PDF recovery and Discord idempotency keys.

- [ ] Write failing tests proving two locators keep two PDF facts and two notification delivery states.
- [ ] Write a failing test proving continuation is blocked until the current locator's verified PDF is saved.
- [ ] Run tests and confirm the current applicant-only/single-appointment keys fail.
- [ ] Scope all post-confirmation state and idempotency to the authoritative locator.
- [ ] Preserve old PDF files and messages; never overwrite a prior locator's artifact.
- [ ] Run focused tests and `npm run typecheck`.

### Task 6: Documentation, integration, and live-safe verification

**Files:**
- Modify: `README.md`
- Modify: `docs/DEVELOPER_COMMANDS.md`

**Interfaces:**
- Documents the exact JSON shape, defaults, ranking, continuation, restart, and no-cancellation rule.

- [ ] Add examples for false, continuous non-ideal, ideal-date/non-ideal-time, and no-window behavior.
- [ ] Run all affected Vitest suites, `npm run typecheck`, `npm run build`, and relevant Playwright tests.
- [ ] Run secret scanning and `git diff --check`; verify local applicant, proxy, settings, reports, and runtime files remain ignored.
- [ ] Use the formal browser, Context, applicant, and configured proxy to run only to a reversible checkpoint and confirm live DOM selection behavior.
- [ ] Stop before final submission unless the user separately authorizes creating real appointments.
- [ ] Request combined code, security, silent-failure, and type-design reviews; resolve all blocking findings and repeat verification.
