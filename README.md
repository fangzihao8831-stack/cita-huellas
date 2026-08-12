# Cita Huellas Assistant

A Windows-first TypeScript and Playwright application for running Spanish fingerprint-appointment workflows from a local machine. It manages multiple applicants, isolated browser sessions, optional proxy rotation, CAPTCHA recognition, appointment receipts, SMS verification, and Discord notifications.

> [!IMPORTANT]
> This project can submit and cancel real appointments. Review your applicant data and use the built-in stop points before allowing a final submission.

## Features

- Process one or many enabled applicants from a local JSON file
- Search provinces, procedures, offices, and available appointment times
- Run applicants concurrently while keeping each applicant's targets sequential
- Use direct connections or rotate authenticated HTTP/HTTPS and SOCKS5 proxies
- Launch isolated Playwright Chromium contexts through one browser profile
- Capture and recognize CAPTCHAs with a local Python model
- Stop at selectable checkpoints, including immediately before final submission
- Detect existing appointments before creating another one
- Verify and save appointment receipts as PDF
- Send optional Discord notifications after confirmation
- Use SMS verification for supported Barcelona workflows
- Cancel an appointment only after explicit confirmation

## Requirements

- Windows
- Node.js 24
- npm
- Python 3.11 for the local CAPTCHA model
- Network access for Playwright to install Chromium

## Quick start

```powershell
git clone https://github.com/fangzihao8831-stack/cita-huellas.git
cd cita-huellas
npm install
```

`npm install` downloads the Playwright-managed Chromium build. The project does not use the system-installed Google Chrome.

Set up the local CAPTCHA environment by following [`tools/captcha-model/README.md`](tools/captcha-model/README.md), then create the local configuration files described below.

Start the application:

```powershell
npm start
```

## Local configuration

The application reads these files from the repository root:

| File | Purpose |
| --- | --- |
| `applicant.local.json` | Applicant identity, contact details, targets, and enabled state |
| `network.local.json` | Network mode, proxy type, concurrency, cooldowns, and retry timing |
| `proxies.local.txt` | Optional proxy list |
| `verification.local.json` | Optional CAPTCHA-image storage settings |
| `.env` | Discord and SMS-provider settings |

These files are excluded by `.gitignore`. Do not commit them.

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
      "procedure": "toma_huellas"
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

### Network and proxies

Copy `network.example.json` to `network.local.json`, or configure networking from the application's settings menu.

Add one proxy per line to `proxies.local.txt`. Supported forms:

```text
host:port
username:password@host:port
http://username:password@host:port
socks5://username:password@host:port
```

Authenticated proxies are routed through a local bridge before Chromium. Proxy passwords are not added to Chromium command-line arguments.

### Environment variables

Copy `.env.example` to `.env` and fill only the integrations you use:

```powershell
Copy-Item .env.example .env
```

Discord notifications are optional. SMS-provider credentials are required only for the supported SMS flow.

## Application menu

Run `npm start` to open the Chinese command-line menu:

1. Start a run
2. View status
3. Configure settings
4. Cancel an appointment

Before a run, choose whether to process every enabled applicant, one applicant, or the first `N` applicants. You can also stop at one of these checkpoints:

- Applicant data prepared
- Appointment availability found
- Before CAPTCHA
- Before final submission
- Complete the full flow

Stopping before final submission does not click the final submit button or disable the applicant.

## Appointment workflow

For every enabled applicant, the application:

1. Assigns a direct or proxy route.
2. Starts a fresh, isolated Chromium browser context.
3. Checks for an existing appointment.
4. Selects the configured province, procedure, office, and earliest matching time.
5. Captures, recognizes, and fills the CAPTCHA.
6. Verifies applicant details on the confirmation page.
7. Submits at most once when the full-flow option is selected.
8. Retrieves and validates the receipt PDF.
9. Sends the optional confirmation notification.
10. Atomically changes the confirmed applicant to `enabled: false`.

Verified PDFs are written to:

```text
output/pdf/
```

If PDF export or notification fails after the website confirms the appointment, the applicant remains disabled to prevent a duplicate submission. Check the website, `output/pdf`, and Discord manually before re-enabling that applicant.

## Cancellation

Run `npm start`, choose **Cancel appointment**, then provide:

1. The appointment locator
2. The applicant ID when more than one applicant is configured
3. The exact confirmation phrase shown by the application

Cancellation is never triggered automatically after a successful booking. The application reports success only after the website explicitly confirms the cancellation.

## Privacy and repository safety

The repository ignores local applicant data, environment files, proxy credentials, PDFs, reports, HAR captures, and temporary files. Before committing, verify that none of these paths has been force-added:

```powershell
git status --short --ignored
git ls-files .env applicant.local.json proxies.local.txt reports output tmp
```

HAR files can contain session cookies and submitted form data. Never publish them.

## Development

```powershell
npm run typecheck
npm test
npm run test:e2e
npm run build
```

Additional commands:

```powershell
npm run verification:status
npm run status:live
npm run build:lite
npm run package:lite
```

`npm run test:e2e` runs against local fixtures. It does not prove that the current real website flow works. Changes to website navigation, CAPTCHA handling, final submission, cancellation, or receipt capture must also be checked against the live site and stopped before any irreversible action unless a real submission was explicitly intended.

## Lightweight Windows package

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

After extracting the package, install its Chromium build once:

```powershell
npm run browser:install
npm start
```

## Documentation

- [`docs/DEVELOPER_COMMANDS.md`](docs/DEVELOPER_COMMANDS.md) — maintenance and command reference
- [`docs/playwright-browser-profiles-research.md`](docs/playwright-browser-profiles-research.md) — browser-profile design notes
- [`tools/captcha-model/README.md`](tools/captcha-model/README.md) — local CAPTCHA setup
