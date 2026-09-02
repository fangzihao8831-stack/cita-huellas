# Task 8 — configurable AdsPower Profile limit

## Result

- `profiles.maxProfiles` remains 15 by default for this deployment, but is no longer capped at 15 by the schema or the remote profile registry.
- Valid positive safe integers are accepted, including 30 and 50. Values that are not positive safe integers are rejected.
- Registry capacity and LRU eviction use the configured value for the complete AdsPower catalog, including externally-created profiles.
- The registry does not infer an AdsPower account quota from `list.total_count`; AdsPower Local API 7.7.18 exposes no billing/quota endpoint. The configured value is therefore the deployment's declared account allowance.

## TDD evidence

1. Added configuration tests for migration above the default and limits 15/30/50. Before the production change, the new tests failed with the old 15 ceiling.
2. Added registry tests for 30/50 catalog limits. Before the production change, both failed with `INVALID_MAX_PROFILES`.
3. After the production change:
   - `npx vitest run tests/config/unified-settings.test.ts tests/browser/persistence/persistent-profile-registry.test.ts` — 85/85 passed.
   - `npx vitest run tests/network/live-network-settings.test.ts tests/browser/persistence/persistent-profile-registry-lifecycle.test.ts` — 8/8 passed.
   - `npm run typecheck` — passed.
   - `npm run build` — passed.
   - `git diff --check` — passed; only pre-existing line-ending warnings were reported.

## Files

- `src/config/unified-settings-definitions.ts`
- `src/config/unified-settings.ts`
- `src/browser/persistence/persistent-profile-registry.ts`
- `src/browser/persistence/persistent-profile-registry-capacity.ts`
- `tests/config/unified-settings.test.ts`
- `tests/browser/persistence/persistent-profile-registry.test.ts`

Documentation mentioning the old hard 15 limit is intentionally left for the parent packaging/documentation task to update, avoiding a shared-file conflict.
