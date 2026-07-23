# Cita Huellas Assistant

TypeScript + Playwright foundation for a capability-driven `POLICÍA – TOMA DE HUELLAS` appointment workflow.

## Safety invariants

- One `BookingCase` per run, BrowserContext, and active Lease.
- Every state write is fenced by `runId + leaseVersion`.
- `RECOVER_EXISTING` never dispatches a final submit.
- `CREATE_NEW` requires an authoritative empty baseline and can dispatch at most once.
- Any uncertain failure after dispatch enters commit reconciliation; it never retries submit.
- Confirmation is persisted before receipt recovery. Receipt retry never reopens booking.
- Live input and receipt data remain encrypted outside this repository.
- Fixtures, reports and page fingerprints contain no applicant/session values.
- Captcha/interaction solving is not part of this build; the run records the interaction gate.

## Architecture

```text
CapabilityExtractor(page)
  -> PageCapabilities
  -> PageRecognizer
  -> PageState
  -> HandlerRegistry.resolve(PageState, PageCapabilities, procedure)
  -> Handler action + verified postcondition + checkpoint
```

Network/browser evidence is classified before capability extraction. The flow engine has a total deadline, transition limit, state dwell limit and no-progress limit.

## Commands

```bash
npm install
npm run typecheck
npm test
npm run test:e2e
npm run scan:sensitive
npm run build
```

Check the current public Asturias structure without entering applicant data:

```bash
npm run test:live-structure
```

Prepare the enabled encrypted applicant and run the executable Asturias path:

```bash
npm run prepare:live-case
npm run test:live-flow
npm run test:live-any-office
npm run test:live-to-captcha
npm run test:live-random-5
npm run test:live-random-5 -- --count=3
npm run network:setup
npm run watch:live-recheck
npm run watch:live-direct
npm run watch:live-auto
npm run watch:live-proxy
npm run start:live-once
npm run status:live
```

`test:live-flow` never submits and an unconstrained office choice always selects
`Cualquier oficina`; it proves that the real site reaches either the
appointment options page or a verified `NO_SLOTS` terminal. `start:live-once`
uses the durable production coordinator. A `NO_SLOTS` result schedules a
distinct retry, closes the BrowserContext, releases the lease, and records zero
final submits.

`test:live-random-5` shuffles the public province list, skips provinces that
explicitly do not offer the Huellas procedure, and verifies five compatible
provinces through `NO_SLOTS`, an interaction gate, or the final review. It uses
one visible browser process, fresh isolated contexts, a hard zero-submit guard,
masked evidence outside the repository, and value-free page-change reports.
Use `--count=1` through `--count=5` to choose a smaller random sample.
`network.local.json` only chooses the network mode and proxy-file location.
Province comes from each enabled entry in `applicant.local.json`. Proxies stay in
`proxies.local.txt`, one per line. The watcher has no time limit, waits one minute
after errors, checks the real appointment page before Chrome starts, and skips
unusable routes. Live status is under `reports/live-recheck/status.json`.

Value-free DOM skeleton changes are written as JSONL under
`reports/page-changes/`. Reports include templated paths, capability evidence,
structure hashes, and added/removed element descriptions, but no field values,
cookies, raw URLs, or applicant text.

Prepare the existing ignored local applicant file into a separate encrypted vault:

```bash
npm run prepare:private-data
```

在 `applicant.local.json` 里，每个申请人的 `procedure` 填下面的简短代码：

| 办理事项 | `procedure` |
|---|---|
| 按指纹及制卡 | `toma_huellas` |
| 领取外国人身份证（TIE） | `recogida_tie` |
| 庇护申请 | `solicitud_asilo` |
| 庇护申请人证件签发或续期 | `documentos_asilo` |
| 领取红卡（国际保护） | `recogida_tarjeta_roja` |
| NIE 证明及号码分配 | `certificados_nie` |
| 姓名一致证明 | `certificados_concordancia` |
| 邀请函 | `carta_invitacion` |
| 旅行证件 | `titulos_viaje` |
| 警察局手续咨询 | `informacion_comisaria` |
| 登记证 | `cedula_inscripcion` |
| 无国籍身份申请 | `solicitud_apatrida` |
| 无国籍申请证件签发或续期 | `documentos_apatrida` |
| 乌克兰临时保护申请 | `proteccion_temporal_ucrania` |
| 乌克兰冲突流离失所者卡 | `tarjeta_conflicto_ucrania` |

例如：`"procedure": "toma_huellas"`。每个申请人可以不同，但一次运行只能有一个
`enabled` 为 `true`。如果网站以后出现表格里没有的新手续，也可以直接填写下拉框
里的完整文字。

Run the public, serial, no-submit province scout:

```bash
npm run scout:provinces
```

Use `--headed`, `--delay-ms=5000`, `--timeout-ms=30000`, `--max-provinces=1`, `--output-dir=PATH`, `--url=URL`, `--resume-from=REPORT_JSON`, or a single explicitly selected `--proxy-file=PATH` when required. The library adds a small bounded jitter between provinces. Resume reports must match the same public source, target, and `TOMA_DE_HUELLAS` procedure. The CLI derives completed public province codes from verified prior results, skips them, and merges old and new results into one matrix. JSON reports retain only a numeric `retryAfterMs` and a public-code `resumeCursor`. A block/rate/origin response does not trigger automatic proxy rotation.

Each province is inspected in a fresh BrowserContext. The Chromium request fence denies unknown origins, paths and resource types, blocks redirect hops to subframes/final endpoints, WebSockets and service workers, and permits only explicit public static GETs plus a DOM-verified province-only transition. The current fresh context's same-origin session headers are preserved; cross-origin CDN requests have cookie, referrer and authorization headers removed.

## Production start

All six gate values in `.env.example` must be provided. Missing values produce `LIVE_INPUT_MISSING` before browser creation. Invalid decryption, authorization, intent, case selection, persistent-contract comparison, or a missing recovery locator produce `LIVE_INPUT_INVALID` before browser creation.

`INTERACTION_PROVIDER_URI` is a `file:` URI outside this workspace. The source uses bounded, abortable polling and accepts only a size-bounded interaction-event schema with an `HMAC-SHA256` proof. Workspace-local paths, symlinks, unsupported URI schemes, oversized data, and invalid existing event data produce `LIVE_INTERACTION_PROVIDER_MISSING` before browser creation. Event `keyId` values resolve through the existing `env:`/`file:` key-reference resolver.

After the gate succeeds, `npm start` invokes the production runtime exactly once. The default browser launch is visible, maximized Chrome (`headless: false`). Every new operational BrowserContext calls `getFingerprint()` once with Chrome, desktop, host-OS and Spanish constraints, then injects that generated identity. Every page in that context shares the same identity; the next context generates a new one. Every state-changing Playwright action (`select`, `click`, keyboard input, radio selection, and navigation) is followed by an explicit 1000 ms delay. Selects and fields use trusted pointer/keyboard input through Chrome rather than DOM value assignment; every newly loaded page settles before its first interaction, and field values are typed progressively instead of appearing atomically. Launch remains lazy: no process, context, or navigation is created until persistent input and runtime preflight pass. The built-in composition provides the known Cita navigation, authoritative appointment lookup, Huellas adapter, post-submit reconciliation, and encrypted receipt-recovery path; callers may still override individual site dependencies for controlled fixtures. Every run receives a new empty BrowserContext; importing `storageState` is forbidden. The browser and every SQLite handle are closed even when execution or cleanup fails.

The default durable database is stored in the operating system application-data directory, outside this workspace. `BOOKING_CASE_KEY` must contain a base64 or hex 32-byte master key. Domain-separated 32-byte state and receipt subkeys are derived in memory; paths, keys, key references, applicant data, and receipt references are excluded from CLI JSON.

The default runtime fails closed before browser startup when the interaction provider, runtime key, or external state path is invalid. It emits a redacted gate/runtime outcome with `browserStarted=false` and `submitted=false`; gate success alone is never reported as runtime readiness.

The shared SQLite file owns leases, booking cases/runs, workflow and interaction checkpoints, consumed interaction events, fair schedules, and receipt tasks. A first successful gate imports the immutable BookingCase contract. On restart, SQLite is authoritative for status, revision, submission, confirmation, and receipt state; a stale external `READY` document cannot reset `CONFIRMED` or reconciliation state.

`ProductionScheduleWorker.runOnce(signal?)` is the external scheduler entry point. It atomically claims due work, creates one non-reusable coordinator per claim, enforces bounded concurrency/fairness, acknowledges only successful results, and leaves crashes or failed results for claim-TTL takeover. `runUntilStopped(signal, pollIntervalMs)` is available for an explicitly managed loop; `npm start` does not install an implicit infinite worker.

## Production run coordinator

`ProductionRunCoordinator` is exported from `src/app/index.ts` for explicit dependency injection. Its enforced order is:

1. live input gate;
2. one generated run ID plus an independent worker ID;
3. one fenced lease and one durable `BookingRun`;
4. one fresh, empty `BrowserContext`;
5. authoritative baseline/locator validation;
6. duplicate recovery or empty-baseline → review-bound Permit → at-most-one submit;
7. reconciliation before any takeover retry;
8. confirmation persistence followed only by receipt recovery;
9. context close and lease release in `finally`.

The injected no-slots scheduler must atomically persist both the case `nextRunAt`/status transition and the queue record, and must return a distinct next run ID. The injected receipt task owns its independent fenced status writes. A plain non-transactional `RetryScheduler` or an unfenced receipt callback does not satisfy the production dependency contract.

## Fixtures

`fixtures/` contains synthetic HTML semantics derived from the supplied local evidence. Raw HAR/video files are read in place only and are never copied or replayed. See `fixtures/manifest.json` for hashes and lineage.

## Province report meanings

- `SUPPORTED`: target procedure found on a recognized public page.
- `PROCEDURE_UNAVAILABLE`: page recognized, target procedure absent.
- `PAGE_CHANGED`: expected structure or entry context changed.
- `AMBIGUOUS_PAGE`: more than one equally valid page interpretation.
- `INTERACTION_REQUIRED`: interaction gate encountered; scan stops.
- `BLOCKED`, `RATE_LIMITED`, `ORIGIN_ERROR`, `PROXY_TRANSPORT_ERROR`, `NETWORK_ERROR`: classified reachability result.

Reports contain canonical public province names/codes, templated public paths, and semantic procedure evidence or hashes. Bidirectional controls and sensitive patterns are rejected before write. The province scout never fills identity fields and never calls a final appointment endpoint.
