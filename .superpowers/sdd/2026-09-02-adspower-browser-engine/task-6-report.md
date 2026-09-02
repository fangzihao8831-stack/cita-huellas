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

## Review fix — packaged CAPTCHA runtime layout

The first review found that the generated package put the model under
`dist/tools/captcha-model`, while the copied setup script looked only under
the release root. The release also had no root `tests/` tree for the health
sample. That was reproduced with the real package command:

```text
npm test -- tests/scripts/package-lite.test.ts
RED: the release CAPTCHA command failed with
requirements.txt not found under <release>/tools/captcha-model.
```

The setup script now resolves either the source layout or the compiled lite
layout. The packager copies the two small verification fixtures into
`dist/tests/fixtures/verification`, next to the compiled recognizer and model.
The packager accepts explicit `--output-root` and `--archive-path` overrides;
production defaults remain `output/` and its standard ZIP. Both generated
targets are resolved and checked as children of the selected output root
before any cleanup. The package-level test creates an independent temporary
output root, builds a real lite release, runs its real
`scripts/setup-captcha-runtime.mjs`, scans the final ZIP, and retries cleanup
of only that `mkdtemp` directory. The test-level red/green result is:

```text
npm test -- tests/scripts/setup-captcha-runtime.test.ts
RED: the new dist-layout test failed before the resolver was implemented.
GREEN: 7 passed.

npm test -- tests/scripts/package-lite.test.ts
GREEN: 5 passed; the real release CAPTCHA setup and ZIP scan passed in an
isolated temporary output directory.
```

Fresh real-release verification after `npm run package:lite`:

```text
cd output/cita-huellas-assistant-lite
npm.cmd run captcha:setup --silent
[captcha:setup] 验证码运行环境已就绪，无需重复安装。
```

The final release had no root `tools/` or `tests/` tree, had the model and
fixture under `dist/`, retained `node_modules/playwright/package.json`, and
contained zero forbidden browser paths in both the unpacked tree and the ZIP
(2198 archive entries scanned).

Final regression checks:

```text
npm run package:lite       # passed; 1934 files, 102.388 MiB ZIP
npm run typecheck          # passed
npm test                   # 88 files, 1017 tests passed
```
