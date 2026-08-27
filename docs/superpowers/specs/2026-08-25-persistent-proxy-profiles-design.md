# Persistent Proxy Profiles Design

## Goal

Reuse HTTP cache and same-site browser state across restarts, with exactly one persistent profile identity per observed public exit IP.

## Settings

The existing local network configuration gains exactly three user-editable fields:

- `persistentProfiles`: boolean, default `true`.
- `maxPersistentProfiles`: safe integer from 1 through 1000, default `25`.
- `onExitIpChange`: `switch-profile` or `stop`, default `switch-profile`.

The Chinese settings menu edits the same fields. Configuration summaries show only the enabled state, global limit, and policy.

## Profile identity and routing

Before starting Chrome, the selected direct or proxy route resolves its public exit address and country through two independent HTTPS observations using that route. A disagreement, transport failure, non-public address, or non-Spain result fails closed. Raw IP addresses exist only in memory.

The profile key is an installation-keyed HMAC over a version tag and canonical exit IP. No caller or routing metadata participates: every connection that resolves to the same public IP reuses the same profile. Directory names and registry records contain opaque installation-keyed hashes only. Proxy URLs, credentials, raw IP addresses, cookies, and personal data never enter the registry or logs. The resolver exposes no unkeyed IP hash.

When the current exit IP matches a prior profile, that profile is reused. With `switch-profile`, a changed IP selects an existing profile for that identity or creates one. With `stop`, a changed IP stops before Chrome starts. Direct routes follow the same rules.

## Storage and lifecycle

Profiles live outside the repository and OneDrive under the application data directory. A versioned signed registry records only the opaque profile ID, physical slot ID, installation-keyed exit-IP hash, audit timestamps, a monotonic access sequence, assignment generation, and lifecycle state.

`maxPersistentProfiles` is a global limit across all exit-IP profiles. Creating item N+1 evicts the least recently used profile that is not leased. LRU order uses the signed monotonic access sequence; wall-clock time is audit metadata only and cannot affect eviction. If every candidate is active, creation fails closed. Persistent mode never clears cookies on normal close. Disabled mode retains the existing fresh-context behavior and deletes no persistent data.

A short global registry lease serializes selection and LRU changes. A per-profile lease covers the entire Chromium lifetime. Writes are atomic; interrupted create/delete states are recoverable. Deletion rejects links and verifies the real target remains within the profile root.

## Browser integration

A unified live-browser session owner hides the difference between `chromium.launch()` plus `newContext()` and `chromium.launchPersistentContext()`. It owns exactly one context and closes resources once.

Persistent binding accepts the profile's existing same-site state and binds it to one active run in memory. Different runs may reuse the same profile only sequentially, never concurrently. HAR options are supplied at persistent-context launch time. The initial blank page is adopted or normalized before the run begins. Existing anti-duplicate appointment checks remain unchanged.

## Proxy configuration

Proxy credentials remain only in the git-ignored `proxies.local.txt`. Input is normalized to the project's standard URL form. No credential is copied to documentation, tests, registry entries, profile names, or logs.

## Verification

Tests cover settings validation and round-trip, IP canonicalization and two-observer agreement, Spain enforcement, profile-key isolation, changed-IP policies, exact global LRU behavior, leases, crash recovery, path containment, persistent reopen behavior, disabled-mode compatibility, HAR lifecycle, and redaction. Final verification runs the focused tests, full test suite, typecheck, and build.
