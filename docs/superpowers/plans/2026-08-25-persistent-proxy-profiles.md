# Persistent Proxy Profiles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add secure, configurable persistent browser profiles selected solely by verified Spanish exit IP.

**Architecture:** Extend local network settings, resolve the verified public exit IP through the selected connection before browser launch, select a leased opaque profile through a global LRU registry, and launch it through a unified context owner. Preserve the existing isolated path when persistence is disabled.

**Tech Stack:** TypeScript, Node.js filesystem/crypto/network APIs, Playwright Chromium, Vitest.

**Spec:** `docs/superpowers/specs/2026-08-25-persistent-proxy-profiles-design.md`

## Global Constraints

- Settings are exactly `persistentProfiles`, `maxPersistentProfiles`, and `onExitIpChange`; defaults are `true`, `25`, and `switch-profile`.
- `maxPersistentProfiles` accepts safe integers from 1 through 1000 and is global across every exit-IP profile.
- Profile identity includes only an installation-keyed canonical exit-IP identity; no caller or routing metadata participates.
- Only a Spanish exit IP accepted independently by two HTTPS observations may launch Chrome.
- Registry, paths, logs, tests, and summaries must not contain proxy credentials, raw exit IPs, unkeyed IP hashes, cookies, or personal data.
- Active profiles are never evicted; failures are fail-closed; existing anti-duplicate checks remain unchanged.
- Production behavior changes follow red-green-refactor TDD.

---

### Task 1: Network settings and safe UI

**Files:**
- Modify: `src/network/live-network-settings.ts`
- Modify: `scripts/configure-network-mode.ts`
- Modify: `src/cli/chinese-entry.ts`
- Modify: `src/cli/local-configuration-summary.ts`
- Test: `tests/network/live-network-settings.test.ts`
- Test: `tests/cli/chinese-entry.test.ts`
- Test: `tests/cli/local-configuration-summary.test.ts`

**Interfaces:**
- Produces `LiveNetworkSettings.persistentProfiles`, `.maxPersistentProfiles`, and `.onExitIpChange`.
- Serializes the policy as `switch-profile | stop` without sensitive details.

- [ ] Write tests that fail because the three defaults, validation boundaries, round-trip, menu update, and safe summary do not exist.
- [ ] Run the three focused test files and confirm the expected failures.
- [ ] Add the minimum parsing, serialization, script arguments, and Chinese menu behavior.
- [ ] Re-run the focused tests and confirm they pass.

### Task 2: Exit identity, registry, leases, and global LRU

**Files:**
- Create: `src/browser/persistence/exit-ip-resolver.ts`
- Create: `src/browser/persistence/persistent-profile-key.ts`
- Create: `src/browser/persistence/persistent-profile-registry.ts`
- Create: `src/browser/persistence/persistent-profile-registry-codec.ts`
- Create: `src/browser/persistence/persistent-profile-registry-storage.ts`
- Create: `src/browser/persistence/persistent-profile-assignment-witness.ts`
- Create: `src/browser/persistence/persistent-profile-slot-reconciliation.ts`
- Create: `src/browser/persistence/persistent-profile-lease.ts`
- Create: `src/browser/persistence/index.ts`
- Test: `tests/browser/persistence/exit-ip-resolver.test.ts`
- Test: `tests/browser/persistence/persistent-profile-registry.test.ts`

**Interfaces:**
- Produces `resolveSpanishExitIdentity(route, observers)` returning only the canonical in-memory address and country `ES`.
- Produces `acquirePersistentProfile({ exitAddress, maxPersistentProfiles, onExitIpChange, ... })` returning a phase-specific ready, resetting, or maintenance lease with an idempotent release.

- [ ] Write failing tests for dual-observer agreement, IPv4/IPv6 normalization, disagreement/non-Spain rejection, same-IP reuse across connection routes, changed-IP selection, monotonic-sequence N+1 LRU under constant/backward clocks, all-locked failure, atomic recovery, and contained deletion.
- [ ] Run the focused tests and confirm the expected failures.
- [ ] Implement the resolver, opaque key, atomic registry, global lease, profile lease, LRU, and recovery with no sensitive serialization.
- [ ] Re-run focused tests and confirm they pass.

### Task 3: Persistent Playwright lifecycle

**Files:**
- Create: `src/browser/profile/persistent-live-context.ts`
- Modify: `src/app/live-browser.ts`
- Modify: `src/runtime/run-browser-context.ts`
- Modify: `src/app/applicant-attempt.ts`
- Modify: `src/observability/live-har-capture.ts`
- Test: `tests/browser/persistent-live-context.test.ts`
- Test: `tests/adapters/run-browser-context.test.ts`
- Test: `tests/applicant-attempt.test.ts`
- Test: `tests/observability/live-har-capture.test.ts`

**Interfaces:**
- Consumes Task 1 settings and Task 2 acquired profile lease.
- Produces a unified live session owner with one `BrowserContext`, idempotent close, and optional persistent-state semantics.

- [ ] Write failing tests for persistent reopen, retained same-site state, exit-IP profile/run binding, initial blank page, single close, lease release, HAR launch/fallback cleanup, and unchanged isolated mode.
- [ ] Run the focused tests and confirm the expected failures.
- [ ] Implement the unified owner and persistent binding without weakening `bindFresh` or the anti-duplicate flow.
- [ ] Re-run the focused tests and confirm they pass.

### Task 4: Local proxy configuration, documentation, and verification

**Files:**
- Modify locally only: `proxies.local.txt` (git-ignored)
- Modify: `.env.example` or existing safe documentation only if necessary
- Modify: `README.md`
- Test: existing proxy parser and network-route tests

**Interfaces:**
- Consumes the existing five user-supplied HTTP proxy endpoints in normalized URL form.
- Produces no tracked credential-bearing artifact.

- [ ] Verify `proxies.local.txt` is ignored before writing and normalize the five entries without logging their values.
- [ ] Run proxy parsing tests and a redacted local parse check reporting only entry count and unique ports.
- [ ] Update user documentation for the three settings, profile location, IP-change behavior, and safe shutdown.
- [ ] Run security scan, focused persistence tests, full tests, typecheck, and build; inspect all output for zero credential leakage.
