# Route state/owner fixes

## Scope

- `LiveNetworkRouteStateStore` now serializes every read/verify/merge/write transaction with the existing OS-backed `acquireFileLease` IPC lease. The old directory/PID stale-lock path is not used, so a live contender is never removed as a one-second stale lock. Unknown and permission-denied owner liveness remain fail-closed.
- `restore` verifies owners while the state transaction is protected, reloads the latest document before deciding what to write, and preserves a newer `DISABLED`, cleanup-uncertain, or replacement-owner record. Writes remain temp-file plus atomic rename (with the existing Windows-safe overwrite fallback).
- `LiveNetworkRoutePool.acquire(reservationOwner)` durably journals `IN_USE` and the `RESERVING` owner before returning a lease. `LiveBatchCoordinator` performs that reservation before its global start gate. Reservation process IDs are reconciled on restart; a dead pre-profile process can be reclaimed, while unknown liveness remains held.
- Fresh reservations are cleanup-owned immediately: start-gate clock/sleep failures and synchronous `ATTEMPT_STARTED` event failures run release, preserve the original error, and attach cleanup failures secondarily.
- Paused restore child barriers publish a pre-save start marker, assert the child is blocked without timing sleeps, and always release/terminate/wait for the child in a bounded `finally` path.

## TDD evidence

RED tests were added first for the cross-process live-lease barrier, paused restore with blacklist/new-owner writers, unknown liveness, and atomic reservation persistence. The implementation was then added and the same tests turned GREEN.

## Verification

- `npx vitest run tests/batch/batch-run-lock.test.ts tests/network/live-network-route-state-store.test.ts tests/network/live-network-route-pool.test.ts tests/batch/live-batch-coordinator.test.ts tests/scripts/run-live-batch.test.ts --reporter=dot`
- `npx tsc --noEmit --pretty false`

All listed commands passed in the shared worktree (127 tests in the five-suite run).
