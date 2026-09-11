# Cita Huellas Assistant

A Windows-first TypeScript application for running Spanish fingerprint-appointment workflows from a local machine. It uses AdsPower for every live browser and keeps the existing appointment, proxy, CAPTCHA, receipt, SMS, and Discord logic.

> [!IMPORTANT]
> This project can submit and cancel real appointments. Review your applicant data and use the built-in stop points before allowing a final submission.

## Features

- Process one or many enabled applicants from a local JSON file
- Search provinces, procedures, offices, and available appointment times
- Run applicants concurrently while keeping each applicant's targets sequential
- Use direct connections or rotate authenticated HTTP/HTTPS and SOCKS5 proxies
- Use AdsPower's persistent profiles, reusing the profile for a stable proxy identity
- Capture and recognize CAPTCHAs with a local Python model
- Stop at selectable checkpoints, including immediately before final submission
- Detect existing appointments before creating another one
- Rank slots by an applicant's ideal date window and optional daily time ranges
- Continue an enabled applicant only after a saved non-ideal appointment
- Preserve every appointment, PDF, and locator-scoped Discord delivery record
- Verify and save appointment receipts as PDF
- Send optional Discord notifications after confirmation
- Use SMS verification for supported Barcelona workflows
- Cancel an appointment only after explicit confirmation

## Requirements

- Windows
- Node.js 24
- npm
- Python 3.11 for the local CAPTCHA model
- AdsPower 7.7.18 or newer, installed and running with its Local API enabled
- Network access for the appointment site and the configured proxy routes

## Quick start

```powershell
git clone https://github.com/fangzihao8831-stack/cita-huellas.git
cd cita-huellas
npm install
```

`npm install` only creates and verifies the local CAPTCHA environment. It does not download or install a browser. Playwright remains installed because the application uses it as a CDP client; AdsPower supplies the actual browser.

If setup needs to be repeated separately, run `npm run captcha:setup`. Then create the local configuration files described below.

Start the application:

```powershell
npm start
```

## Local configuration

The application reads these files from the repository root:

| File | Purpose |
| --- | --- |
| `applicant.local.json` | Applicant identity, contact details, targets, and enabled state |
| `settings.local.json` | Unified annotated runtime, network, Profile, AutoVerification, Discord, and Debug settings |
| `proxies.local.txt` | Optional proxy list |
| `debug.local.json` | Legacy Debug value imported only when `settings.local.json` is first created; ignored afterward |
| `.env` | Legacy Discord and AutoVerification credentials imported only when `settings.local.json` is first created; ignored afterward for those settings |

These files are excluded by `.gitignore`. Do not commit them.

Route availability, cooldowns, and disabled routes are kept in memory for the current run only. Each start begins with fresh route state; the application no longer reads or writes `route-state.json`. AdsPower Profile ownership checks still prevent reuse of an active browser.

### Applicant example

Create `applicant.local.json`:

```json
{
  "applicants": [
    {
      "id": "client-001",
      "enabled": true,
      "fullName": "<full name>",
      "documentType": "NIE",
      "documentNumber": "<document number>",
      "email": "<email>",
      "phone": "<phone>",
      "nationality": "China",
      "province": "Soria",
      "procedure": "toma_huellas",
      "condition_continuos": false
    }
  ]
}
```

When `targets` is omitted, the application uses `province` and accepts any office in that province. To search multiple provinces or selected offices:

```json
{
  "targets": [
    {
      "province": "Soria",
      "offices": ["OFICINA 1", "OFICINA 2"]
    },
    {
      "province": "Burgos",
      "offices": ["ANY"]
    }
  ]
}
```

Targets for one applicant are attempted sequentially. An empty `offices` array or `ANY` accepts any office in the province.

### Appointment preferences

The optional preference fields use this exact JSON shape (the spelling
`condition_continuos` is part of the configuration contract):

```json
{
  "condition_continuos": true,
  "appointmentWindow": {
    "dateFrom": "2026-09-01",
    "dateTo": "2026-09-07",
    "dailyTimeRanges": [
      { "start": "09:00", "end": "13:00" }
    ]
  }
}
```

`condition_continuos` defaults to `false` when omitted. `dateFrom` and
`dateTo` are strict, real `YYYY-MM-DD` calendar dates, and both endpoints are
included. Each time is strict 24-hour `HH:mm`; a range may have equal start and
end, but cannot run backwards. An omitted or empty `dailyTimeRanges` accepts
every valid time on an ideal date. Omitting `appointmentWindow` makes every
valid date and time ideal. Invalid preferences stop configuration loading
before a browser or network route is opened.

The normalized preference values are included in the applicant case fingerprint,
so changing a preference starts a new logical case (adding an explicit `false`
when the field was omitted is the same normalized default). `enabled` is
deliberately not part of that fingerprint.

Examples of the resulting continuation decision:

| Configuration and authoritative confirmation | Result |
| --- | --- |
| `condition_continuos: false`, confirmation `2026-09-08` outside a `2026-09-01`–`2026-09-07` window | Save the confirmed appointment, set `continueAfterConfirmation: false`, and disable the applicant. |
| `condition_continuos: true`, confirmation `2026-09-08` outside that window | Save the appointment, keep the applicant enabled, and queue another create-new attempt only after this locator's verified PDF is persisted. |
| `condition_continuos: true`, confirmation `2026-09-02 14:00` with a `09:00`–`13:00` range | Accept it as `IDEAL_DATE_OTHER_TIME`; an ideal date stops continuation even when the time is not preferred. |
| `condition_continuos: true` with no `appointmentWindow` | Every valid confirmation is ideal, so the applicant is disabled after the first confirmation. |

For a given applicant configuration, continuation or stop is determined by the
date parsed from the authoritative website confirmation (together with the
applicant's `enabled` and `condition_continuos` gates). The confirmed horario is
used for slot selection and retained as metadata only; it never changes
continuation. A missing or malformed confirmation date fails closed with an
action-required result. A missing or malformed horario also cannot produce a
valid confirmation record, but it never creates a different continuation
decision.

### Slot ranking

All slot surfaces use the same four-level ranking. The earliest date and time
wins within a level; equal timestamps retain the source order. Invalid or
unparseable candidates are ignored.

| Priority | Tier | Meaning |
| ---: | --- | --- |
| 1 | `IDEAL_DATE_IDEAL_TIME` | Date is inside the inclusive window and time is inside a preferred range. |
| 2 | `IDEAL_DATE_OTHER_TIME` | Date is inside the window, but time is outside preferred ranges. |
| 3 | `OUTSIDE_DATE_IDEAL_TIME` | Date is outside the window, but time is preferred. |
| 4 | `OUTSIDE_DATE_OTHER_TIME` | Date and time are both outside the preferences. |

An ideal date is never rejected only because its time is outside a preferred
range. Ordinary slot lists and Barcelona HUECO use this policy; the Barcelona
calendar scans the configured ideal dates before considering an outside-date
fallback, and CAPTCHA refresh restores the selected date, time, and slot.

### Network and proxies

Configure networking from the application's settings menu. The old `network.local.json` and `network.example.json` files are no longer used.

The Chinese “集中设置” menu writes `settings.local.json`. Every value carries a Chinese explanation generated from the same definition registry used by the menu. `settings.local.json` is authoritative; `debug.local.json` and supported `.env` values are only first-run migration inputs. Applicant records and `proxies.local.txt` remain separate.

`caseLimit: null` means all new applicants; a number limits only new bookings, never recovery/repair work that prevents duplicate submissions. `concurrentBrowsers` is the active-browser ceiling. Workers start concurrently as routes become available; there is no startup-delay setting.

Each new run resets route cooldowns and failed-proxy exclusions. In `direct-then-proxy` mode it starts with direct when available. The route journal still checks unfinished browser ownership after a crash; a route stays unavailable until its previous browser is confirmed closed. Detailed debug recording remains controlled by the saved `debug.value` setting.

Add one proxy per line to `proxies.local.txt`. Supported forms:

```text
http://username:password@host:port
socks5://username:password@host:port
```

Every proxy line must include its protocol. The original proxy host, port, username, and password are sent to AdsPower. The Node bridge is used only for the exit-IP check; its temporary address is never sent to AdsPower. `DIRECT` runs inside AdsPower with `no_proxy`.

AdsPower discovers its Local API address from `%APPDATA%/adspower_global/cwd_global/source/local_api`; no fixed port is written in the application. Start AdsPower before `npm start` and leave Local API enabled.

### AdsPower profiles

The relevant settings are:

```json
{
  "profiles": {
    "maxProfiles": { "value": 15, "annotation": "..." },
    "protectedIds": { "value": ["k1578wth"], "annotation": "..." }
  }
}
```

The application verifies the real exit IP through Cloudflare `/cdn-cgi/trace` before selecting a profile. Profiles are keyed by a stable proxy fingerprint (or `DIRECT`), so a rotating exit IP does not create a new profile for the same proxy. Applicants do not create separate profile identities. Normal stops preserve cookies/cache. One running AdsPower profile belongs to one worker and cannot be shared.

All AdsPower profiles count toward `maxProfiles`, including profiles created manually outside this application. This installation uses 15. AdsPower Local API does not publish the account quota, so another account must set its own real limit in `settings.local.json`; the current profile count is not treated as the quota. When capacity is needed, the application may remove only an inactive, unprotected, unleased profile using LRU order. Protected IDs, active profiles, and leased profiles are never removed. If no profile can be removed, the whole batch stops after its owned resources are cleaned up.

Normal completion stops the AdsPower browser and keeps the profile data. There is no `userDataDir`, physical browser slot, or local browser data directory. Keep `protectedIds` in `settings.local.json`; edit it there rather than through a separate legacy file.

If a profile creation times out, the next acquisition first checks AdsPower's complete profile list. A unique matching creation marker is reused. If a record has no remote profile ID and its marker is still absent after five minutes, the application clears that unfinished local record and can create a replacement. The check runs under the registry lock; it does not delete a remote browser. Recent requests, duplicate markers, and failed catalog queries remain protected from replacement. The five-minute delay allows remote creation to settle; it is not a guarantee against an unusually delayed server response.

The verified public exit IP is retained for validation and diagnostics; the proxy identity determines profile reuse.

### Integration settings

Configure Discord and AutoVerification in the Chinese “集中设置” menu. Their authoritative values are stored in `settings.local.json`: a blank Discord webhook disables Discord, and blank AutoVerification username and API key disable SMS verification. An existing `.env` is only a first-run migration input when the unified settings file does not yet exist; changing it later does not change these integrations.

Discord reports confirmed appointments, their PDFs, and important errors. Routine attempt results, page progress, and batch summaries stay in local output/debug recordings. Pending important messages and appointment delivery records remain saved for retry; routine attempt history is not saved by Discord.

## Application menu

Run `npm start` to open the Chinese command-line menu:

1. Start a run
2. View status
3. Configure settings
4. Cancel an appointment

Before a run, the program uses the persistent `runtime.caseLimit` value from the unified settings (`null` means every enabled applicant). You can also stop at one of these checkpoints:

- Applicant data prepared
- Appointment availability found
- Before CAPTCHA
- Before final submission
- Complete the full flow

Stopping before final submission does not click the final submit button or disable the applicant.

## Appointment workflow

For every enabled applicant, the application:

1. Assigns a direct or proxy route.
2. Verifies the route's real exit IP and exclusively leases the AdsPower profile for its stable proxy identity.
3. Starts that AdsPower profile and attaches Playwright to its CDP endpoint.
4. Checks for an existing appointment.
5. Selects the configured province, procedure, office, and highest-ranked available slot using the four preference tiers above.
6. Captures, recognizes, and fills the CAPTCHA.
7. Verifies applicant details on the confirmation page.
8. Submits at most once when the full-flow option is selected.
9. Persists the authoritative confirmation under its immutable appointment locator and classifies whether its date is ideal.
10. Retrieves and validates a receipt PDF for that locator before any continuous follow-up attempt.
11. Updates the applicant status and the locator-scoped Discord delivery record, attaching that appointment's verified PDF without replacing an earlier appointment's message or file.
12. Disables the applicant for a non-continuous or ideal-date confirmation. A continuous outside-window confirmation keeps the applicant enabled and queues another create-new attempt only after the PDF is saved.

An existing appointment is classified with the same ideal-date rule: an ideal
date is terminal, while only an outside-window appointment for an enabled
`condition_continuos: true` applicant can permit another create-new attempt.

Verified PDFs are written to:

```text
output/pdf/
```

If PDF export fails after the website confirms the appointment, the confirmed
history entry is retained and a continuous outside-window applicant is kept in
recovery for that locator. It cannot start a new create-new attempt until its
PDF is verified and persisted; a terminal applicant remains disabled. A Discord
failure after the PDF is saved can retry independently and does not replace the
appointment or block the PDF gate. Check the website, `output/pdf`, and Discord
manually before changing an applicant's configuration.

Appointments are stored as an ordered, locator-keyed history. A second locator
appends a new entry; repeating a locator is idempotent; contradictory immutable
facts fail closed. Earlier confirmations, PDF files, and Discord delivery state
are never overwritten.

### Restart and recovery order

On restart, the application reads the local schema-v2 appointment history before
building new work. It first recovers the earliest appointment whose PDF status is
`PENDING` or `FAILED`, then reconciles any `RESULT_UNKNOWN` submission with the
website. These recovery steps are not limited by `runtime.caseLimit`.

After recovery, any ideal-date history is terminal. An enabled applicant enters
`CREATE_NEW` only when `condition_continuos` is `true` and every saved confirmed
date is outside the ideal window; a disabled applicant is skipped. A pending or
failed PDF always blocks that new attempt, and a later ideal-date confirmation
stops the continuous sequence.

Verified PDFs are business records, not Debug artifacts: they are saved with Debug off and are not removed by diagnostic cleanup. The single Debug switch controls Timeline, screenshots, browser errors, and CAPTCHA samples; AdsPower CDP cannot provide a HAR.

## Cancellation

Run `npm start`, choose **Cancel appointment**, then provide:

1. The appointment locator
2. The applicant ID when more than one applicant is configured
3. The exact confirmation phrase shown by the application

Cancellation is never triggered automatically after a successful booking or
when a continuous applicant continues looking for an ideal date. The
application reports success only after the website explicitly confirms the
cancellation. Continuing never cancels or overwrites an older appointment.

## Privacy and repository safety

The repository ignores local applicant data, environment files, proxy credentials, PDFs, diagnostic reports, and temporary files. Before committing, verify that none of these paths has been force-added:

```powershell
git status --short --ignored
git ls-files .env applicant.local.json proxies.local.txt reports output tmp
```

Diagnostic reports can contain session cookies and submitted form data. Never publish them.

## Diagnostics and debug mode

The application has two diagnostic modes:

- **Normal mode (default):** does not save Run Timelines, diagnostic screenshots, Console/PageError text, or CAPTCHA images.
- **Debug mode:** saves those materials locally so a failed run can be investigated. HAR capture is unavailable for the AdsPower CDP connection and is recorded as unavailable instead.

Use these commands before starting the next run:

```powershell
npm run debug:on
npm run debug:off
npm run debug:status
```

The setting is stored in the `debug` field of the ignored local file `settings.local.json`. The legacy `debug.local.json` file is read only during one-time migration when the unified settings file does not exist. A running attempt keeps the mode it started with, so restart the attempt after changing the setting.

Debug mode writes:

| Directory | Contents |
| --- | --- |
| `reports/run-timelines/` | JSONL timeline, page-state changes, network metadata, readable Console warnings/errors, and PageError messages/stacks |
| `reports/run-timelines/*-screens/` | Full-page diagnostic screenshots for every observed page state |
| `reports/verification-samples/` | CAPTCHA images used by the recognizer |

Debug screenshot capture records every observed page state, including visible form fields and content. Console and PageError text is limited in length, but it is stored as readable text rather than only a fingerprint.

> [!WARNING]
> Debug artifacts are sensitive. Timelines, page text, Console output, screenshots, and CAPTCHA images may reveal personal or verification data. Keep `reports/` local, do not commit it, and remove or mask sensitive values before sharing any file.

## Development

```powershell
npm run typecheck
npm test
npm run test:e2e
npm run build
```

Additional commands:

```powershell
npm run debug:on
npm run debug:off
npm run debug:status
npm run status:live
npm run build:lite
npm run package:lite
```

`npm run test:e2e` runs against local fixtures. It does not prove that the current real website flow works. Changes to website navigation, CAPTCHA handling, final submission, cancellation, or receipt capture must also be checked against the live site and stopped before any irreversible action unless a real submission was explicitly intended. A live verification for this feature must stop at a reversible checkpoint; do not create an appointment unless the user separately authorizes it.

## Lightweight Windows package

The lite build compiles the supported command entry points and their dependencies.
Modules unused by these commands stay in the source repository but are omitted
from a clean lite build. Runtime dependencies and the CAPTCHA model are retained.

Build the distributable package:

```powershell
npm run build:lite
npm run package:lite
```

Artifacts are written to:

```text
output/cita-huellas-assistant-lite/
output/cita-huellas-assistant-lite.zip
output/cita-huellas-assistant-lite.report.json
```

After extracting the package, make sure AdsPower is installed, running, and has Local API enabled. Then start the application:

```powershell
npm start
```

## Documentation

- [`docs/DEVELOPER_COMMANDS.md`](docs/DEVELOPER_COMMANDS.md) — maintenance and command reference
- [`docs/playwright-browser-profiles-research.md`](docs/playwright-browser-profiles-research.md) — browser-profile design notes
- [`tools/captcha-model/README.md`](tools/captcha-model/README.md) — local CAPTCHA setup
