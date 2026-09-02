# Task 6 report — remove local Chromium packaging and stale configuration

## Delivered

- Production `postinstall` now runs only `captcha:setup`; the `browser:install`
  script is gone. Playwright remains a production dependency because it is the
  CDP client, while `@playwright/test` remains a development dependency.
- The lite packager no longer installs or copies a local browser, no longer
  copies `network.example.json`, and keeps `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`.
  It verifies that the Playwright package is present but rejects bundled
  browser artifacts (`.local-browsers`, `ms-playwright`, `chromium-*`,
  `chrome-headless-shell-*`, and Chrome platform directories). The generated
  package includes the CAPTCHA setup script so its postinstall remains valid.
- Lite archive creation now runs from the output directory with a relative
  archive name. This keeps `tar.exe` working on the repository's non-ASCII
  Windows path.
- The debug setting annotation and the README/developer/research documents now
  describe AdsPower as the only production browser: Local API must be running,
  Playwright attaches through CDP, raw proxy URLs go to AdsPower, the Node
  bridge is only for exit-IP precheck, `DIRECT` means `no_proxy`, and dynamic
  `local_api` is used. The docs also state the 15-profile limit, protection and
  lease rules, stop-versus-delete behavior, no `userDataDir`, no local
  Chromium, and that HAR is unavailable over this CDP connection.
- Updated the remaining CLI configuration tests for the v2 menu field paths
  and the 15-profile limit. No business logic was changed in those test-only
  fixes.

## TDD and verification

RED before implementation:

```text
npm test -- tests/scripts/package-lite.test.ts
2 tests failed: production still invoked browser:install and the packager
still referenced the old browser installer.
```

Additional red checks were added and resolved for the missing Playwright
runtime guard, the missing lite CAPTCHA setup script, UTF-8 Python output on
Windows, and archive creation on the non-ASCII workspace path.

GREEN focused checks:

```text
npm test -- tests/scripts/package-lite.test.ts
4 passed

npm test -- tests/cli/unified-settings-menu.test.ts tests/cli/chinese-entry.test.ts tests/config/unified-settings.test.ts
65 passed

npm run typecheck
passed

npm run build
passed

npm run build:lite
passed

npm test
88 files, 1009 tests passed

npm run package:lite
passed; archive 102.386 MiB, 1932 release files
```

The generated release was inspected: its `package.json` has only the CAPTCHA
postinstall, `scripts/setup-captcha-runtime.mjs` is present,
`network.example.json` is absent, the Playwright package is present, and both
the unpacked tree and ZIP listing contain no forbidden browser artifact.

## Residue and ownership notes

- The repository has no `src/scripts` directory; the production TypeScript
  entry scripts are the top-level `scripts/` directory, whose legacy launcher
  residue scan is clean. The non-test production source scan found only the
  word `userDataDir` in a historical data-record comment at
  `src/browser/persistence/persistent-profile-registry-codec.ts:42`; this is
  outside Task 6 ownership and is not executable behavior.
- `package-lock.json` was checked with `npm install --package-lock-only
  --ignore-scripts --no-audit --no-fund`; no lockfile diff was required because
  only root scripts changed.
- Existing mixed files from the concurrent runtime/integration work were not
  staged or overwritten.
