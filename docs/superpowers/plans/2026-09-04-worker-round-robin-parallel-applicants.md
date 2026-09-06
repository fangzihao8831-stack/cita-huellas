# Worker Round-Robin Parallel Applicants Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep every configured worker useful by allowing multiple independent workers to search the same applicant, distribute assignments through one global round-robin cursor, and pause the whole resident worker/browser slot for exactly 60 seconds after `NO_SLOTS`.

**Architecture:** `LiveBatchCoordinator` owns assignment order and worker-local cooldown. Applicant state records how many workers currently hold it, while assignment sequence advances synchronously when a worker takes an applicant. Each worker retains its route and resident AdsPower slot during a `NO_SLOTS` cooldown. The durable appointment status update is also the applicant-level final-submit claim, so parallel searches remain safe at the irreversible boundary.

**Tech Stack:** TypeScript, Node.js, Vitest, AdsPower runtime, existing file-backed appointment status store.

**Spec:** `docs/ADSPOWER_THREAD_BROWSER_EXECUTION.md`

## Global Constraints

- `runtime.concurrentBrowsers` remains the only worker-count setting.
- `NO_SLOTS` pauses the entire worker for `network.noSlotsRetrySeconds`, default exactly 60 seconds.
- During that pause, the worker retains the same browser, Profile, proxy, and route lease and does not run another applicant.
- After the pause, the worker takes the next applicant from the global round-robin order.
- One applicant may be searched by multiple workers simultaneously, each with an independent browser, Profile, proxy, and route lease.
- A final submit remains unique per applicant even when several workers reach review simultaneously.
- Existing Profile rejection/deletion, route cooldown, protected Profile, and fail-closed cleanup rules remain unchanged.
- Do not commit unless the user explicitly requests a commit.

---

### Task 1: Specify worker-local `NO_SLOTS` cooldown

**Files:**
- Modify: `tests/batch/live-batch-coordinator.test.ts`

**Interfaces:**
- Consumes: `LiveBatchCoordinatorOptions.noSlotsRetrySeconds`, injected `clock` and `sleep`.
- Produces: tests proving that the worker, rather than the applicant record, owns the 60-second pause.

- [ ] **Step 1: Replace the old immediate-rotation expectation with a failing worker-pause test**

```ts
it("parks the whole resident worker for sixty seconds after NO_SLOTS", async () => {
  const controller = new AbortController();
  let now = 0;
  const starts: Array<readonly [number, string, number]> = [];

  await new LiveBatchCoordinator({
    threads: 1,
    cycleDelayMs: 15_000,
    noSlotsRetrySeconds: 60,
    routePool: pool(1, () => new Date(now)),
    clock: () => new Date(now),
    sleep: async (milliseconds) => { now += milliseconds; },
    runAttempt: async ({ id }, _route, _signal, { workerId }) => {
      starts.push([workerId, id, now]);
      if (starts.length === 2) controller.abort();
      return { outcome: "NO_SLOTS" };
    },
    disableApplicant: async () => undefined,
  }).run([{ id: "A" }, { id: "B" }], controller.signal);

  expect(starts).toEqual([[1, "A", 0], [1, "B", 60_000]]);
});
```

- [ ] **Step 2: Run the test and verify the current immediate rotation fails**

Run: `npx vitest run tests/batch/live-batch-coordinator.test.ts -t "parks the whole resident worker"`

Expected: FAIL because the second attempt currently starts at `0`.

- [ ] **Step 3: Add an abort-during-cooldown test**

```ts
it("stops a parked NO_SLOTS worker without releasing its route first", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  const routePool = pool(1);

  const running = new LiveBatchCoordinator({
    threads: 1,
    cycleDelayMs: 0,
    noSlotsRetrySeconds: 60,
    routePool,
    sleep: async () => new Promise<void>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(), { once: true });
    }),
    beforeRouteRelease: async () => {
      events.push(routePool.snapshot()[0]!.state);
    },
    runAttempt: async () => {
      controller.abort();
      return { outcome: "NO_SLOTS" };
    },
    disableApplicant: async () => undefined,
  }).run([{ id: "A" }], controller.signal);

  await running;
  expect(events).toEqual(["IN_USE"]);
});
```

- [ ] **Step 4: Keep the tests red until Task 2 implements the worker cooldown**

Run: `npx vitest run tests/batch/live-batch-coordinator.test.ts`

Expected: only the new semantics tests fail.

---

### Task 2: Implement round-robin duplicate assignment and worker-local pause

**Files:**
- Modify: `src/batch/live-batch-coordinator.ts`
- Modify: `tests/batch/live-batch-coordinator.test.ts`

**Interfaces:**
- Consumes: existing `BatchApplicant`, `LiveNetworkRouteLease`, and resident-slot `beforeRouteRelease` contract.
- Produces: `activeLeases` applicant accounting, assignment-time sequence advancement, all configured workers, and abort-aware worker cooldown.

- [ ] **Step 1: Add failing cardinality tests**

```ts
it("runs all five workers for one enabled applicant", async () => {
  const controller = new AbortController();
  const workers = new Set<number>();

  await new LiveBatchCoordinator({
    threads: 5,
    cycleDelayMs: 0,
    routePool: pool(5),
    runAttempt: async ({ id }, _route, _signal, { workerId }) => {
      expect(id).toBe("A");
      workers.add(workerId);
      if (workers.size === 5) controller.abort();
      return { outcome: "NO_SLOTS" };
    },
    disableApplicant: async () => undefined,
  }).run([{ id: "A" }], controller.signal);

  expect([...workers].sort()).toEqual([1, 2, 3, 4, 5]);
});

it("advances one global round-robin cursor across five workers", async () => {
  const controller = new AbortController();
  const assigned: string[] = [];

  await new LiveBatchCoordinator({
    threads: 5,
    cycleDelayMs: 0,
    routePool: pool(5),
    runAttempt: async ({ id }) => {
      assigned.push(id);
      if (assigned.length === 5) controller.abort();
      return { outcome: "NO_SLOTS" };
    },
    disableApplicant: async () => undefined,
  }).run([{ id: "A" }, { id: "B" }, { id: "C" }], controller.signal);

  expect(assigned).toEqual(["A", "B", "C", "A", "B"]);
});
```

- [ ] **Step 2: Run the cardinality tests and verify they fail**

Run: `npx vitest run tests/batch/live-batch-coordinator.test.ts -t "all five workers|global round-robin"`

Expected: FAIL because worker count is capped by applicant count and `leased` excludes duplicate assignments.

- [ ] **Step 3: Replace boolean ownership with counted active assignments**

Use this state shape:

```ts
interface ApplicantState<TApplicant> {
  readonly applicant: TApplicant;
  enabled: boolean;
  activeLeases: number;
  nextEligibleAt: number;
  sequence: number;
  confirmationPending: boolean;
  paused: boolean;
}
```

Initialize `activeLeases: 0`. Preserve checkpoint compatibility by serializing `leased: activeLeases > 0`; never restore an old in-process lease after restart.

- [ ] **Step 4: Start every configured worker when at least one applicant exists**

```ts
const workerCount = states.length === 0 ? 0 : this.#threads;
```

Workers without a currently available route continue through the existing route wait path.

- [ ] **Step 5: Advance the round-robin order at assignment time**

Implement `#takeApplicant` so active assignments do not exclude an applicant:

```ts
const next = states
  .filter(({ enabled, paused, confirmationPending, nextEligibleAt }) =>
    enabled && !paused && !confirmationPending && nextEligibleAt <= now
  )
  .sort((left, right) => left.sequence - right.sequence)[0];
if (!next) return null;
next.activeLeases += 1;
next.sequence = this.#sequence++;
return next;
```

All completion branches decrement exactly one active lease with `Math.max(0, state.activeLeases - 1)`. Completion must not move the sequence again because assignment already did so.

`NO_SLOTS` must not write a shared applicant `nextEligibleAt`; doing so would pause every other worker searching the same applicant. Leave the applicant eligible, decrement only this attempt's active lease, retain this worker's route/slot, and apply the 60-second delay to this worker alone. Existing non-`NO_SLOTS` retry timestamps remain applicant-wide.

- [ ] **Step 6: Pause the worker after a healthy `NO_SLOTS` result**

After the result is checkpointed and while `heldRouteLease` still owns the resident browser slot:

```ts
if (result.outcome === "NO_SLOTS" && !signal.aborted) {
  await this.#waitForWorkerCooldown(this.#noSlotsRetryMs, signal);
}
```

The wait helper races the injected sleep with the abort signal and removes its event listener in `finally`. It must not release `heldRouteLease` or call `beforeRouteRelease` during the healthy pause.

- [ ] **Step 7: Run coordinator tests**

Run: `npx vitest run tests/batch/live-batch-coordinator.test.ts`

Expected: PASS, including `A,B,C,A,B`, five workers on one applicant, exact 60-second worker pause, abort cleanup, and existing route fail-closed tests.

---

### Task 3: Make final-submit ownership applicant-wide

**Files:**
- Modify: `scripts/run-live-batch.ts`
- Modify: `tests/scripts/run-live-batch.test.ts`

**Interfaces:**
- Consumes: atomic `AppointmentStatusStore.update` used by `createDurableConfirmationHandlers`.
- Produces: one durable final-submit claim per applicant across every parallel worker.

- [ ] **Step 1: Add a failing concurrent-claim test**

```ts
it("allows only one parallel worker to claim final submit for an applicant", async () => {
  const store = createAtomicAppointmentStatusStore();
  const first = createDurableConfirmationHandlers(handlerInput(store));
  const second = createDurableConfirmationHandlers(handlerInput(store));

  const results = await Promise.allSettled([
    first.onBeforeFinalSubmit(),
    second.onBeforeFinalSubmit(),
  ]);

  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
});
```

- [ ] **Step 2: Run the test and verify both handlers currently succeed**

Run: `npx vitest run tests/scripts/run-live-batch.test.ts -t "only one parallel worker"`

Expected: FAIL with two fulfilled claims.

- [ ] **Step 3: Reject a second durable claim inside the atomic updater**

At the start of the `onBeforeFinalSubmit` updater:

```ts
if (
  currentRecord?.appointment.state === "RESULT_UNKNOWN" ||
  currentRecord?.appointment.state === "CONFIRMED"
) {
  throw new Error("APPLICANT_FINAL_SUBMIT_ALREADY_CLAIMED");
}
```

Do not add a process-only map. The file-backed atomic update is the authority across workers and restart. `onAuthoritativeEmpty` remains the only path that clears `RESULT_UNKNOWN` after an authoritative check.

- [ ] **Step 4: Verify confirmation by one worker prevents new assignments**

Add a coordinator test where two workers hold applicant A, worker 1 returns `CONFIRMED`, and worker 2 finishes later. Assert no third attempt starts for A and `disableApplicant` executes once.

When handling a terminal result, set `confirmationPending` synchronously before the first persistence `await`. A peer completion that sees `confirmationPending === true` or `enabled === false` only decrements its own active lease and closes its own slot; it must not call `disableApplicant` a second time or schedule another attempt.

- [ ] **Step 5: Run the submit and coordinator suites**

Run: `npx vitest run tests/scripts/run-live-batch.test.ts tests/batch/live-batch-coordinator.test.ts`

Expected: PASS.

---

### Task 4: Verify resident browser behavior through the application wiring

**Files:**
- Modify: `tests/scripts/run-live-batch.test.ts`
- Modify: `docs/ADSPOWER_THREAD_BROWSER_EXECUTION.md` only if test evidence exposes a mismatch.

**Interfaces:**
- Consumes: `ThreadBrowserSlot`, `LiveBatchCoordinator`, and the production `runAttempt` wiring.
- Produces: integration evidence that the slot remains parked for 60 seconds and then receives the next round-robin applicant without a second AdsPower start.

- [ ] **Step 1: Add a production-wiring integration test**

Arrange one resident slot, applicants A and B, and an injected clock. Return `NO_SLOTS` for A, advance the injected sleep, then return `NO_SLOTS` for B and abort. Assert:

```ts
expect(openFreshRuntime).toHaveBeenCalledTimes(1);
expect(openRun).toHaveBeenCalledTimes(2);
expect(attempts).toEqual([
  { workerId: 1, applicant: "A", at: 0 },
  { workerId: 1, applicant: "B", at: 60_000 },
]);
expect(firstProfileId).toBe(secondProfileId);
expect(firstRouteId).toBe(secondRouteId);
```

- [ ] **Step 2: Add the one-applicant/many-workers wiring test**

Configure five workers, five routes, and one applicant. Assert five distinct worker IDs and route IDs reach `runAttempt` with the same applicant ID, and no Profile is shared between workers.

- [ ] **Step 3: Run focused integration tests**

Run: `npx vitest run tests/app/thread-browser-slot.test.ts tests/scripts/run-live-batch.test.ts tests/batch/live-batch-coordinator.test.ts`

Expected: PASS.

---

### Task 5: Final verification without starting production

**Files:**
- Verify only; do not modify unrelated files.

**Interfaces:**
- Consumes: all changes from Tasks 1–4.
- Produces: reviewable evidence before any real AdsPower run is authorized.

- [ ] **Step 1: Run the full test suite**

Run: `npm test -- --reporter=dot`

Expected: every test file and test passes.

- [ ] **Step 2: Run static verification**

Run: `npm run typecheck -- --pretty false`

Run: `npm run build`

Run: `git diff --check`

Expected: all commands exit `0`; line-ending warnings are allowed, whitespace errors are not.

- [ ] **Step 3: Request code and security review**

Review only the changed scheduling, durable submit claim, resident-slot, and test paths. Resolve every Critical and High finding before a real run.

- [ ] **Step 4: Perform real AdsPower verification after review**

Use the project AdsPower runtime, real applicant data, and configured network routes. Stop before irreversible final submit. Verify one applicant with multiple workers, multiple applicants in round-robin order, a full 60-second parked `NO_SLOTS` worker, stable Profile/route reuse, and cleanup to zero active test Profiles.
