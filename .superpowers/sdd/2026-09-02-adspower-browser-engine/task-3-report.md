# Task 3 report — remote AdsPower profile lifecycle and registry

## Public boundary for Task 4

`acquirePersistentProfile({ exitAddress, maxProfiles, protectedIds, proxy, client, testProfileRoot, now, marker })`
returns a ready lease. `client` is the structural AdsPower API boundary from Task 2
(`listAllProfiles`, `createProfile`, `updateProfile`, `startProfile`,
`getProfileStatus`, `stopProfile`, `deleteProfile`).

The ready lease has:

- `logicalProfileId` (stable HMAC identity for the verified exit IP)
- `profileId` (temporary alias for `logicalProfileId`)
- `exitIpHash`
- `adsPowerProfileId`
- `profileAction`: `CREATED` or `REUSED`
- `phase: "ready"`, `lifecycle`/`state` getters
- `start(options?) -> AdsPowerStartResult` (CDP URL included)
- `stop() -> void` (only completes after inactive is proven)
- `release() -> void` and `close()` alias (release requires a fresh inactive proof)

The lease owns one OS IPC endpoint keyed by the AdsPower profile ID. It must not
be shared by workers or processes. It exposes no browser data directory.

## Implemented behavior

- Registry v2 (`registry.v2.json`) stores logical mappings and recovery metadata
  only. Old `registry.v1.json` physical-profile metadata is ignored, never
  reconciled, and never used to remove directories.
- The complete AdsPower catalog determines existence and count. Active status is
  queried only for active/inactive decisions.
- All remote profiles, including manually-created profiles, count toward the
  configured maximum. The configured maximum is bounded to 1..15.
- Eviction sorts by `lastOpenTime`, then `createdTime`, then profile ID. It
  excludes protected, active, locally leased, mapped-unknown, and mutation-
  unknown profiles, and verifies absence with a fresh complete list after
  delete. Failure to find a safe candidate raises the exported fatal
  `AdsPowerProfileCapacityError` (aliases: `PersistentProfileCapacityError`,
  `ProfileCapacityError`).
- Create uses a unique marker and persists `creating` before the remote call.
  An ambiguous result is adopted only by an exact unique marker match; otherwise
  the record becomes `unknown` and no duplicate create is attempted.
- Update, start, stop, and delete transitions persist `pendingOperation`.
  Ambiguous update is accepted only after catalog proxy fingerprint equality;
  ambiguous start adopts only `ACTIVE` with CDP; inactive start may retry once;
  stop releases only after `INACTIVE`; delete completes only after list absence.
- Proxy fingerprints are HMACs over canonical AdsPower proxy config. Raw proxy
  credentials are sent to AdsPower in memory but never stored in local metadata.
- The registry lock waits across the full remote-operation window instead of
  failing at a fixed five-second boundary. Remote profile leases remain
  exclusive across processes, while distinct logical profiles can queue and
  proceed independently.
- Every acquire reconciles all pending records and enforces capacity, including
  reuse. Eviction refreshes the complete catalog after each deletion and uses a
  deterministic missing-time ordering. Definitive AdsPower rejections restore
  the prior stable state; only `AdsPowerApiError.retryable` outcomes enter
  ambiguous recovery.
- A successful create/update is not ready until a fresh complete catalog proves
  the expected remote ID, ownership marker, and proxy fingerprint. Registry v2
  recovery artifacts fail closed when malformed or damaged; a genuinely empty
  v2 directory remains valid on first startup.
- A mapped `unknown` record without a pending operation is re-checked on every
  later acquire. An inactive status returns it to `ready`; an active status
  remains occupied; an unavailable status query leaves it unknown for the next
  attempt instead of permanently locking the mapping.
- Lease `start`, `stop`, and `release` mutations are queued per lease in call
  order in addition to the cross-process registry lock. Only adjacent,
  same-kind in-flight calls join one promise; an interleaved call always gets
  its own queue item, so `start → stop → start`, `stop → start → stop`, and
  `start → stop → release → start` cannot return a stale success.
- Capacity, recovery, and lease lifecycle logic are separated into dedicated
  `persistent-profile-registry-capacity.ts`,
  `persistent-profile-registry-recovery.ts`, and
  `persistent-profile-registry-lifecycle.ts` helpers. The public registry API
  remains exported from `persistent-profile-registry.ts`.

## TDD evidence

RED before implementation: 20 focused review-regression tests failed against
the pre-fix registry (short-circuited recovery, fixed five-second lock wait,
missing capacity passes, unverified create/update results, permanent unknown
states, silent damaged-artifact recovery, mapped-unknown codec conflicts,
non-serialized lifecycle calls, and stale memoized interleavings). The
pre-existing key-only test was already green.

GREEN:

```text
npm test -- --run tests/browser/persistence/persistent-profile-registry.test.ts tests/browser/persistence/persistent-profile-registry-lifecycle.test.ts
Test Files  2 passed
Tests       41 passed
```

`npm run typecheck` and `npm run build` are currently blocked only by the
Task-4-owned old Chromium runtime/tests still importing `userDataDir` and the
resetting/maintenance lease phases. No Task-3 source error remains. The
focused registry suite and `git diff --check` pass.

## Commit

Pending parent review. Only Task-3 persistence sources/tests and this report
should be staged for the Task-3 commit; concurrent dirty changes remain
unstaged.
