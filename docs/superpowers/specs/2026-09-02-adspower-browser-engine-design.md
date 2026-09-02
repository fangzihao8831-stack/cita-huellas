# AdsPower Browser Engine Design

## Goal

Replace every local Chromium launch and local browser-profile directory with AdsPower. Keep the existing appointment workflow, applicant scheduling, route selection, real exit-IP identity, cooldowns, checkpoints, and confirmation rules unchanged.

## Binding requirements

- AdsPower is the only live browser engine. There is no local Chromium fallback.
- Every production browser consumer uses AdsPower, including live booking, cancellation, province scouting, and receipt/PDF rendering. Test-only Playwright browser fixtures may remain isolated from production packaging.
- No live `userDataDir`, physical profile slot, local profile reset, or Chromium-process scan remains.
- Playwright remains the page automation client and attaches to AdsPower through the CDP endpoint returned by AdsPower.
- One running AdsPower profile is owned by exactly one worker.
- Existing batch concurrency and global browser-start spacing remain unchanged.
- Existing network modes remain. A direct route uses an AdsPower `no_proxy` profile; a proxy route configures AdsPower with the original proxy entry.
- The existing pre-browser real exit-IP check remains the logical profile key. The same verified exit IP reuses the same AdsPower profile.
- The current proxy file contains authenticated SOCKS5 URLs. AdsPower receives the original host, port, username, and password; an ephemeral local proxy bridge must never be persisted in an AdsPower profile.
- `profiles.maxProfiles` is the per-deployment retention limit. This installation uses 15; another AdsPower account may configure its own positive integer. All visible profiles count, including profiles not created by this application. AdsPower Local API does not expose the account subscription quota, so `total_count` must never be treated as that quota.
- When capacity is full, delete the least-recently-used profile that is not protected, not leased by this process, and not active in AdsPower.
- `k1578wth` is initially protected. Every ID in the configured protection list is never stopped for eviction and never deleted.
- If no deletable profile exists, abort the batch after cleaning up resources owned by the batch.
- Normal completion stops the AdsPower browser but preserves its profile data. Manual-intervention and run-until windows remain open and leased.
- Only browser/Profile/configuration integration may change. Appointment-domain behavior, form decisions, submission rules, applicant scheduling, and confirmation behavior must not change.
- Automated tests use a fake AdsPower HTTP boundary. The final acceptance test uses the installed AdsPower application, real proxies, and the real applicant after changing that applicant's province to Asturias. It must stop before any irreversible final appointment submission.

## Configuration

`settings.local.json` becomes schema version 2.

Remove:

- `profiles.enabled`
- `network.proxyType` (infer the protocol from each proxy URL)
- legacy `persistentProfiles`, `maxPersistentProfiles`, and `onExitIpChange`
- legacy `network.local.json` migration and example
- local Chromium launch and installation configuration

Keep runtime concurrency, case limit, attempt interval, network mode, route cooldown, AutoVerification, Discord, debug, inspection hold, and keep-browser-open behavior.

Profiles configuration contains:

- `maxProfiles`, constrained to a positive safe integer and set to 15 locally
- `protectedIds`, an exact list of AdsPower profile IDs initially containing `k1578wth`

The AdsPower API address is read from `%APPDATA%/adspower_global/cwd_global/source/local_api`. No hard-coded port is used. New profiles use group `0` unless AdsPower requires an existing value returned by the local installation.

## Runtime flow

1. Load settings and routes, read the AdsPower local API address, list all AdsPower profiles, and reconcile the local logical mapping with remote profile existence and active state.
2. The existing coordinator leases one applicant and one route to a worker and applies the existing global start interval.
3. The existing prepared route checks the real exit IP. The profile manager serializes allocation for that exit-IP hash.
4. If a mapped remote profile exists and is available, lease it. Otherwise, create one; if capacity is full, evict the eligible LRU profile first.
5. For a proxy route, ensure the selected AdsPower profile contains the original proxy URL's protocol, host, port, username, and password. For a direct route, configure `no_proxy`.
6. Start the profile with `last_opened_tabs: "0"` and AdsPower's proxy-detection page disabled, attach Playwright with `connectOverCDP`, normalize the default context to one blank page, and bind it to the existing `caseId` and `runId`.
7. Run the unchanged appointment automation.
8. On normal completion, stop the AdsPower profile, confirm it is inactive, and release the profile, prepared route, and route lease. A retained manual window keeps its profile lease until it is explicitly closed.

Cancellation, province scouting, and receipt rendering acquire the same AdsPower runtime boundary instead of launching their own Chromium process. They may use purpose-specific pages within an exclusively leased profile, but they may not create local browser contexts or require a downloaded production Chromium binary.

## Remote profile registry

The local registry stores only logical ownership and recovery metadata. It does not represent physical browser storage.

Each managed mapping records the logical profile ID/exit-IP hash, AdsPower profile ID, created and last-used metadata, monotonic access order, current lifecycle state, and enough proxy fingerprint information to detect a stale configuration without storing proxy credentials.

All AdsPower API calls use a shared rate-limited queue; profile listing is spaced at least one second apart in production. List parsing accepts `page_size` and missing pagination totals while requesting only limits from 1 through 100. Existence is proven from the complete profile list, never from the active-status endpoint alone.

Remote mutations are serialized. A create/update/start/stop/delete timeout is treated as ambiguous; the manager queries AdsPower before deciding whether to retry or compensate. Created profiles carry a unique non-secret ownership marker so a timed-out create can be found and adopted instead of duplicated. A proxy-only update sends `profile_id` and `user_proxy_config` without fabricating fingerprint settings, then verifies the resulting non-secret proxy fingerprint from the profile catalog. Startup reconciliation removes mappings whose remote profile no longer exists and recovers incomplete local lifecycle states without deleting protected profiles. Unknown active or mutation state retains ownership and is never returned to the worker pool.

## Concurrency and retention

The current worker count and start spacing remain authoritative. Profile allocation and remote catalog mutations are serialized, while distinct leased profiles may be started and used concurrently.

Replace the single global retained-browser slot with a profile-keyed collection. Starting a new worker must not close a different worker's retained manual window. Retained and active profiles are excluded from LRU eviction.

## Playwright/AdsPower boundary

AdsPower owns persistent storage, fingerprint, browser locale/timezone behavior, proxy, and browser process lifetime. Playwright owns only page automation after CDP attachment.

Context-creation options that cannot be applied after CDP attachment must be removed from the live path or replaced with CDP-compatible diagnostics. Existing page normalization and run binding remain. Debug mode must continue to produce the diagnostics that are technically available; it must not pretend `recordHar` was enabled on an already-created context.

## Failure behavior

- AdsPower unavailable at startup: abort before starting an appointment attempt.
- Profile is already active or leased: do not share it; report the existing temporary profile-in-use outcome.
- Protected, active, or leased profiles: never eviction candidates.
- Configured capacity reached with no deletable profile: abort the whole batch safely.
- CDP attachment failure after start: stop only the profile started by this operation, prove or reconcile its state, then release the lease.
- Cleanup failure: retain ownership for retry; never release a profile lease while its AdsPower browser may still be active.

## Verification

- Unit tests cover API response validation, configuration migration, proxy parsing, profile matching, protection, LRU, ambiguous mutation recovery, and single-owner leases.
- Integration tests cover 1/2/3 workers, serialized allocation, distinct concurrent profiles, retained windows, cleanup order, and batch abort at locked capacity.
- Run `npm run typecheck`, `npm test`, `npm run build`, and relevant offline end-to-end tests.
- Use the installed AdsPower 7.7.18 Local API to verify list/create/start/CDP/stop/delete using only an unprotected test profile.
- Change the current applicant province to Asturias and run the real flow through AdsPower with the configured real proxy route. Stop before irreversible final submission and preserve evidence of the reached page and network result.
