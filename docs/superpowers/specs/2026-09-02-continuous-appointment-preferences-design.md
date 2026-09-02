# Continuous Appointment Preferences Design

## Goal

Allow every applicant to declare an ideal date window, preferred daily time ranges, and `condition_continuos`. A confirmed appointment outside the ideal date window may remain as a saved appointment while the applicant continues looking for an ideal date. Existing appointments are never cancelled or overwritten.

## Applicant configuration

The optional applicant fields are:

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

- The field name remains exactly `condition_continuos` for compatibility with the requested configuration.
- Missing `condition_continuos` means `false`.
- `dateFrom` and `dateTo` use strict `YYYY-MM-DD` calendar dates and are inclusive.
- `dateFrom` must not be later than `dateTo`.
- Time ranges use strict 24-hour `HH:mm` values; `start` must be earlier than or equal to `end`.
- Missing `appointmentWindow` means every valid date is ideal.
- Missing or empty `dailyTimeRanges` means every valid time on an ideal date is ideal.
- Invalid values fail configuration loading before a browser or network route is opened.
- Appointment preferences and `condition_continuos` participate in the applicant case fingerprint. Changing them creates a new logical case configuration; `enabled` remains excluded.

## Slot ranking

All appointment surfaces use one shared ranking policy. Candidates are partitioned and selected in this order:

1. Ideal date and ideal time.
2. Ideal date and other time.
3. Outside the ideal date window but at an ideal time.
4. Outside the ideal date window and at another time.

The earliest chronological candidate wins inside a tier. A time preference never blocks an appointment on an ideal date. Invalid or unparseable candidates are not selected.

The ordinary slot list and the Barcelona calendar/HUECO flow must use the same policy. The Barcelona flow scans the configured ideal date window before falling back to an outside date. CAPTCHA refresh recovery must restore the exact selected date, time, and slot.

## Confirmation classification

Continuation is decided from the date parsed from the authoritative website confirmation, not only from the pre-submit selection.

| Configuration and confirmed date | Result after verified PDF persistence |
|---|---|
| `condition_continuos` is false | Disable applicant after the first confirmation |
| `condition_continuos` is true and confirmed date is ideal | Disable applicant |
| `condition_continuos` is true and confirmed date is outside the ideal window | Keep applicant enabled and queue another create-new attempt |
| No date window | Every confirmed date is ideal, so disable applicant |

Whether the confirmed time is preferred never affects continuation. A confirmation on an ideal date stops the applicant even when its horario is outside every preferred range.

## Multiple appointment history

The appointment status store is upgraded from one confirmation per applicant case to an ordered appointment history.

- Each appointment is keyed by its authoritative locator.
- Re-observing the same locator is idempotent.
- A different locator appends a new appointment and never overwrites an earlier one.
- Every history entry owns its confirmation facts, Discord delivery state, PDF recovery state, verified PDF path/hash, and post-confirmation failures.
- Existing schema-v1 state migrates losslessly to one history entry.
- Reads remain restart-safe and atomic.
- The application may not begin another appointment after a non-ideal confirmation until that appointment's PDF has been verified and persisted.
- A PDF failure keeps the current appointment in recovery work; it does not open another create-new attempt.

## Batch and restart behavior

- A terminal confirmation returns explicit continuation metadata derived from the authoritative confirmation date.
- The website-confirmed callback must not disable a continuous applicant whose confirmed date is outside the ideal window.
- The batch coordinator must not run its generic confirmed-disable path for that result. Instead it requeues the applicant only after post-confirmation PDF work is complete.
- On restart, an applicant with only non-ideal confirmed history and `condition_continuos: true` resumes create-new work after all pending PDF recovery is complete.
- If any history entry has an ideal confirmed date, the applicant is terminal and is disabled.
- With `condition_continuos: false`, the first confirmed history entry remains terminal exactly as before.
- No production path invokes appointment cancellation.

## Existing-appointment handling

Existing appointments returned by the authoritative website query are classified with the same ideal-date rule:

- An ideal-date existing appointment is terminal.
- Only outside-window appointments with `condition_continuos: true` permit another create-new attempt.
- Ordinary applicants retain the current existing-appointment stop behavior.
- Existing appointments are added idempotently to history when their authoritative locator and facts can be verified.

## Diagnostics and user-visible artifacts

- Each successful appointment retains its own PDF; filenames must not overwrite an earlier locator's PDF.
- Discord confirmation/PDF idempotency keys include the locator so a second appointment is not deduplicated as the first.
- Timeline events record the selected preference tier and whether the authoritative confirmation caused continuation.
- Secrets, applicant configuration, proxy credentials, and raw identity data remain excluded from Git and sanitized diagnostics.

## Error handling

- Missing or malformed confirmation date cannot authorize continuation; return action required and preserve the confirmed appointment for reconciliation.
- A disagreement between selected date and authoritative confirmation date uses the authoritative date and records a diagnostic mismatch.
- A state migration or history conflict fails closed without deleting prior entries.
- A repeated locator updates only missing idempotent delivery/PDF fields; contradictory immutable facts are a conflict.

## Testing and verification

Automated tests must cover:

- Strict applicant configuration parsing, defaults, fingerprint changes, invalid dates, and invalid time ranges.
- All four slot-ranking tiers and chronological tie-breaking.
- Ideal date with non-ideal horario still confirms and stops.
- Outside-date confirmation stops when `condition_continuos` is false.
- Outside-date confirmation continues when `condition_continuos` is true.
- A later ideal-date second confirmation stops the applicant.
- Multiple locators append without overwriting confirmations, PDFs, or Discord state.
- Schema-v1 migration and restart recovery.
- Pending PDF recovery blocks the next create-new attempt.
- Ordinary and Barcelona/HUECO selection use the same policy.
- CAPTCHA reload restores the chosen candidate.
- Existing appointment classification for normal and continuous applicants.

After automated verification, the formal project browser, Context, applicant data, and configured network route must run the real website flow. Verification stops before irreversible final submission unless the user separately authorizes a real appointment. A local or simulated test alone is not evidence that the live workflow is complete.
