# Durable Confirmation Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist every confirmed appointment before post-processing, disable the applicant immediately after that durable persistence, and make restarts recover a missing PDF without ever creating a duplicate appointment.

**Architecture:** Add an atomic, validated appointment-status store keyed by applicant identity. Load that store while building live-batch work, route confirmed incomplete records into `RECOVER_EXISTING`, and update PDF/Discord state independently around existing callbacks.

**Tech Stack:** TypeScript, Node.js filesystem APIs, Vitest, Playwright workflow adapters.

**Spec:** `docs/superpowers/specs/2026-08-27-durable-confirmation-recovery-design.md`

## Global Constraints

- Do not write confirmed appointment details into `applicant.local.json`.
- Persist the active rotated NIE locally, but never include it in Discord messages.
- A confirmed appointment with missing PDF may only run `RECOVER_EXISTING`.
- Once website confirmation is durable, set `applicant.enabled` to `false` regardless of PDF or Discord outcome.
- Disabled applicants with durable PDF `PENDING` or `FAILED` status remain scheduled for `RECOVER_EXISTING` recovery.
- Recovery never re-enables an applicant and never creates a new appointment.
- All state writes must be serialized, validated, and atomically replaced.
- Existing applicant files require no migration.

---

### Task 1: Atomic appointment-status store

**Files:**
- Create: `src/booking/appointment-status-store.ts`
- Test: `tests/booking/appointment-status-store.test.ts`

**Interfaces:**
- Produces: `AppointmentStatusRecord`, `AppointmentStatusStore.load(applicantId, fingerprint)`, `AppointmentStatusStore.save(record)`, and immutable update helpers for attempt, confirmation, PDF, and Discord state.

- [ ] **Step 1: Write failing tests** for a missing record, valid atomic round-trip, malformed record rejection, serialized concurrent writes, and locator-idempotent confirmation updates.
- [ ] **Step 2: Run** `npx vitest run tests/booking/appointment-status-store.test.ts` and verify failures are caused by the missing module/API.
- [ ] **Step 3: Implement** strict runtime parsing, applicant/fingerprint keys, temp-file plus rename writes, per-file promise serialization, and cloned return values.
- [ ] **Step 4: Run** the focused test and confirm all cases pass.
- [ ] **Step 5: Commit** `feat: add durable appointment status store`.

### Task 2: Persist confirmation before post-processing

**Files:**
- Modify: `src/app/applicant-attempt.ts`
- Modify: `scripts/run-live-batch.ts`
- Modify: `src/app/active-applicant-document.ts`
- Test: `tests/applicant-attempt.test.ts`
- Test: `tests/app/active-applicant-document.test.ts`
- Test: `tests/scripts/run-live-batch.test.ts`

**Interfaces:**
- Consumes: Task 1 store and `DurableConfirmation`.
- Produces: callbacks that first save `CONFIRMED` with `bookingCase.documentNumber`, then independently mark Discord and PDF `PENDING`, `SENT`/`SAVED`, or `FAILED`.

- [ ] **Step 1: Write failing tests** proving confirmation persistence happens before applicant disable and Discord/PDF, rotated NIE is recorded, durable confirmation disables regardless of PDF or Discord outcome, and PDF `PENDING`/`FAILED` recovery is still scheduled while disabled.
- [ ] **Step 2: Run** the three focused test files and verify the expected ordering/policy failures.
- [ ] **Step 3: Implement** the callbacks and enabled policy: persist confirmation, disable immediately, then process PDF/Discord; map persistence failure to action-required and prohibit duplicate creation.
- [ ] **Step 4: Run** the focused tests and confirm they pass.
- [ ] **Step 5: Commit** `feat: persist confirmation before receipt processing`.

### Task 3: Restart-safe recovery-only routing

**Files:**
- Modify: `scripts/run-live-batch.ts`
- Modify: `src/batch/live-batch-coordinator.ts`
- Modify: `src/app/applicant-attempt.ts`
- Modify: `src/adapters/toma-de-huellas-adapter.ts`
- Test: `tests/batch/live-batch-coordinator.test.ts`
- Test: `tests/adapters/run-until-adapter.test.ts`
- Test: `tests/scripts/run-live-batch.test.ts`

**Interfaces:**
- Consumes: Task 1 records.
- Produces: startup classification into `CREATE_NEW`, `RECOVER_EXISTING`, or `RECONCILE_UNKNOWN`; recovery work carries stored locator and booked document number.

- [ ] **Step 1: Write failing tests** proving disabled confirmed/PDF-`PENDING` or `FAILED` restarts use `RECOVER_EXISTING`, cannot resolve `Solicitar cita` or final submit, and `RESULT_UNKNOWN` cannot create until authoritative lookup returns empty.
- [ ] **Step 2: Run** the focused tests and verify the current workflow incorrectly permits create-new behavior.
- [ ] **Step 3: Implement** startup hydration, stored document override, recovery-only adapter guards, and authoritative-empty reconciliation transition.
- [ ] **Step 4: Run** the focused tests and confirm they pass.
- [ ] **Step 5: Commit** `feat: recover confirmed appointments without rebooking`.

### Task 4: Durable Discord outbox and complete confirmation message

**Files:**
- Modify: `src/notifications/discord-remote-status.ts`
- Modify: `scripts/run-live-batch.ts`
- Test: `tests/notifications/discord-remote-status.test.ts`
- Test: `tests/scripts/run-live-batch.test.ts`

**Interfaces:**
- Consumes: Task 1 confirmation and Discord state.
- Produces: locator-deduplicated confirmation/PDF delivery with complete non-sensitive appointment fields and restart retry.

- [ ] **Step 1: Write failing tests** for full structured fields, NIE exclusion, locator deduplication, and restart retry of failed confirmation/PDF delivery.
- [ ] **Step 2: Run** the focused tests and verify the missing outbox behavior fails.
- [ ] **Step 3: Implement** structured rendering and status-backed retry without reopening appointment creation.
- [ ] **Step 4: Run** the focused tests and confirm they pass.
- [ ] **Step 5: Commit** `feat: add durable appointment notification outbox`.

### Task 5: Full regression verification

**Files:**
- Modify only if a failing regression has a test-first fix.

- [ ] **Step 1: Run** `npm test` and record the exact pass/fail count.
- [ ] **Step 2: Run** the repository typecheck command from `package.json`.
- [ ] **Step 3: Run** the existing Shadow Ban, OCR, PDF, cancellation, and live-batch focused tests explicitly.
- [ ] **Step 4: Inspect** `git diff --check` and confirm no applicant data or generated runtime artifacts are staged.
- [ ] **Step 5: Request code review** and fix every confirmed issue with a failing regression test first.
