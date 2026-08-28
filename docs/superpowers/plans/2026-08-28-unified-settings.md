# Unified Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add one annotated, secure unified settings source and make browser concurrency genuinely staggered rather than accidentally serialized.

**Architecture:** A central settings-definition registry owns defaults, annotations, validation, masking, and serialization. A loader produces a plain immutable runtime snapshot consumed by existing network, batch, profile, integration, and Debug adapters. Legacy files are used only for first-run migration.

**Tech Stack:** TypeScript, Node.js filesystem APIs, Vitest, existing Chinese CLI.

**Spec:** `docs/superpowers/specs/2026-08-28-unified-settings-design.md`

## Global Constraints

- Applicant data remains in `applicant.local.json`; proxy entries remain in `proxies.local.txt`.
- Every editable leaf has `value` and canonical Chinese `annotation`; behavior reads only `value`.
- Secrets never appear unmasked in summaries, logs, errors, reports, or tests.
- `caseLimit` limits only new appointment work; all safety recovery work bypasses it.
- Browser starts are staggered by `attemptIntervalSeconds` while already-started attempts may overlap.
- Verified PDFs persist independently of Debug.
- Use failing tests before production changes and do not commit `.env`, local settings, reports, output, or `work/`.

---

### Task 1: Unified settings schema, loader, writer, and migration

**Files:**
- Create: `src/config/unified-settings.ts`
- Create: `src/config/unified-settings-definitions.ts`
- Create: `tests/config/unified-settings.test.ts`
- Modify: `.gitignore`

**Interfaces:**
- Produces `loadUnifiedSettings(workspaceRoot): Promise<UnifiedSettingsSnapshot>`.
- Produces `writeUnifiedSettings(workspaceRoot, input): Promise<void>` and masked summary helpers.

- [ ] Write failing tests for defaults, `{value, annotation}` parsing, `caseLimit:null`, ranges, secret pairs, masking, unknown keys, atomic output, and one-time legacy import.
- [ ] Run `npm test -- --run tests/config/unified-settings.test.ts` and confirm the missing API failure.
- [ ] Implement the definition registry, strict parser, immutable snapshot, canonical annotations, atomic writer, and migration without deleting legacy files.
- [ ] Re-run the focused tests and `npm run typecheck`.
- [ ] Commit with `feat(config): add annotated unified settings`.

### Task 2: Real staggered browser concurrency and accurate case-limit reporting

**Files:**
- Modify: `src/batch/live-batch-coordinator.ts`
- Modify: `scripts/run-live-batch.ts`
- Modify: `src/app/live-batch-reporter.ts`
- Modify: `tests/batch/live-batch-coordinator.test.ts`
- Modify: `tests/scripts/run-live-batch.test.ts`
- Modify: `tests/app/live-batch-reporter.test.ts`

**Interfaces:**
- Consumes `runtime.concurrentBrowsers`, `runtime.caseLimit`, and `runtime.attemptIntervalSeconds` from the snapshot.
- Produces batch counts for total enabled, selected new, excluded new, recovery, and remaining selected work.

- [ ] Add failing fake-clock tests proving starts at 0/15/30/45 seconds while earlier attempts remain active, plus `caseLimit=2/concurrency=4`, `10/4`, `null`, recovery bypass, abort release, and no duplicate leases.
- [ ] Run the focused coordinator/reporter tests and confirm the old whole-attempt lock fails the overlap assertion.
- [ ] Narrow the start gate to reserve start timestamps only; never hold it across `runAttempt`.
- [ ] Wire the unified snapshot and add unambiguous batch summary counts.
- [ ] Run focused tests and `npm run typecheck`.
- [ ] Commit with `fix(batch): stagger concurrent browser starts`.

### Task 3: Network, proxy capacity, and Profile settings integration

**Files:**
- Modify: `src/network/live-network-settings.ts`
- Modify: `src/network/live-network-route.ts`
- Modify: `scripts/run-live-batch.ts`
- Modify: `tests/network/live-network-route.test.ts`
- Modify: `tests/browser/persistent-profile-registry.test.ts`

**Interfaces:**
- Consumes `network` and `profiles` from `UnifiedSettingsSnapshot`.

- [ ] Add failing tests for 1,000 proxy entries, existing route uniqueness, Profile range/LRU/locked behavior, and settings-to-runtime mapping.
- [ ] Run focused tests and confirm the current 100-proxy cap fails.
- [ ] Replace the artificial user-visible count cap with an internal bounded-file safety policy and wire Profile values without weakening registry limits.
- [ ] Run focused tests and `npm run typecheck`.
- [ ] Commit with `feat(network): consume unified route and profile settings`.

### Task 4: AutoVerification, Discord, and Debug integration

**Files:**
- Modify: `src/sms/autofications-config.ts`
- Modify: `src/notifications/discord-config.ts`
- Modify: `src/observability/debug-mode.ts`
- Modify: `src/interaction/verification-storage.ts`
- Modify: `scripts/run-live-batch.ts`
- Test: corresponding `tests/sms`, `tests/notifications`, `tests/observability`, and applicant-attempt tests.

**Interfaces:**
- Consumes `autoVerification`, `discordWebhook`, and `debug` from the snapshot.

- [ ] Add failing tests for blank-disabled integrations, username/key pair validation, webhook validation/masking, unified Debug artifact control, removal of legacy verification enable behavior, and PDF persistence with Debug off.
- [ ] Run focused tests and record expected failures.
- [ ] Wire snapshot adapters while keeping internal safe defaults and preventing environment variables from overriding an existing unified file.
- [ ] Run focused tests and `npm run typecheck`.
- [ ] Commit with `feat(integrations): use unified secure settings`.

### Task 5: Chinese settings menu and documentation

**Files:**
- Modify: `src/cli/chinese-entry.ts`
- Modify: `src/cli/local-configuration-summary.ts`
- Modify: `scripts/configure-network-mode.ts` or replace its menu-facing path with a unified configurator.
- Modify: `README.md`
- Modify: `docs/DEVELOPER_COMMANDS.md`
- Test: CLI and configuration-summary tests.

**Interfaces:**
- Consumes the settings definition registry so menu labels, annotations, defaults, ranges, and masking cannot drift from file output.

- [ ] Add failing CLI tests for category display, annotation display, editing `null`/numbers/enums/booleans, masked secrets, validation recovery, and atomic persistence.
- [ ] Run focused tests and confirm the unified menu is absent.
- [ ] Implement the settings menu and update documentation with migration, Cloudflare exit-IP semantics, LRU behavior, case-limit recovery semantics, and Debug/PDF boundaries.
- [ ] Run focused tests, `npm run typecheck`, and `npm test -- --run` for all changed suites.
- [ ] Commit with `feat(cli): add unified annotated settings menu`.

### Task 6: Full verification and final review

**Files:**
- Modify only files required by verified failures.

- [ ] Run `npm test -- --run` and record the exact pass/fail counts.
- [ ] Run `npm run typecheck`, `npm run build`, and `git diff --check`.
- [ ] Run a local CLI settings round-trip using non-secret fixtures; verify no local files are staged.
- [ ] Review `git status`, `git diff`, and commit history; confirm `.env`, `settings.local.json`, reports, output, and `work/` are absent from commits.
- [ ] Dispatch final code review, fix blocking findings with focused regression tests, and repeat verification.
