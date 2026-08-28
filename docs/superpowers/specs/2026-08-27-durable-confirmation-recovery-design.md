# Durable appointment confirmation and recovery

## Goal

Persist every run result and, once the website confirms an appointment, persist the complete appointment record before PDF or Discord post-processing. Immediately after that persistence succeeds, set `applicant.enabled` to `false`; a failed PDF download is recovered from appointment status, never by re-enabling or recreating an appointment.

## Durable state

Add an atomic local appointment-status store under the existing local application-data directory. Key records by applicant ID and applicant fingerprint. Do not add appointment details to `applicant.local.json`; that file continues to hold applicant input and the `enabled` switch.

Each record contains:

- latest attempt outcome, reason, province, route, and update time;
- appointment state: `NONE`, `RESULT_UNKNOWN`, or `CONFIRMED`;
- complete confirmed appointment data: locator, date, time, office, procedure, province, confirmation time, and the document number actually used by the successful attempt;
- PDF state: `PENDING`, `SAVED`, or `FAILED`, plus verified file evidence when saved;
- Discord state: `PENDING`, `SENT`, or `FAILED`.

Writes are serialized and atomic. The store must reject malformed records and must not log or send the booked document number to Discord.

## Confirmation ordering

After the website returns a verified confirmation:

1. Persist `CONFIRMED` with full structured confirmation and the active document number.
2. Atomically set the source applicant's `enabled` switch to `false`.
3. Mark Discord status pending and send the structured confirmation message.
4. Attempt receipt retrieval and verified PDF publication.
5. Update PDF and Discord status independently.

A local persistence failure after website confirmation is a safety-critical condition: report action required and prohibit creation of another appointment until authoritative reconciliation.

## Applicant enabled policy

- Website confirmation durably persisted: set `applicant.enabled` to `false` before any PDF or Discord work begins.
- PDF `PENDING` or `FAILED` does not re-enable the applicant. It schedules recovery from `AppointmentStatusStore`.
- PDF saved but Discord failed: keep `applicant.enabled` as `false`; retry Discord from its durable pending state.
- Submission result unknown: keep `applicant.enabled` as `true`, but prohibit create-new mode until authoritative reconciliation.
- Website did not confirm: keep the applicant enabled and persist the attempt outcome.

`enabled: true` means work remains. It does not by itself authorize a new appointment.

## Recovery mode

At batch startup, load durable appointment status before creating work items.

- `CONFIRMED` with PDF `PENDING` or `FAILED` enters receipt-recovery mode even when `applicant.enabled` is `false`.
- Recovery mode uses the stored document number actually used for the booking, chooses `RECOVER_EXISTING`, queries the existing appointment, verifies the locator, and only downloads/publishes the receipt.
- Recovery mode must never resolve or execute `Solicitar cita` or final appointment submission.
- Recovery is always `RECOVER_EXISTING`; it never enables an applicant or creates a new appointment.
- `RESULT_UNKNOWN` first performs authoritative lookup. If the matching appointment exists, convert it to `CONFIRMED`; only an explicit authoritative empty result permits create-new mode.

## Existing-appointment invariant

An applicant may have only one active appointment. Changing the requested province does not authorize a second appointment and does not require cancelling the existing appointment merely to test another province. Before any create-new submission, the workflow must query the authoritative website state. If the website reports an active appointment for the applicant, the workflow records and reports that appointment and stops before final submission. The government website remains the authority and is expected to reject a second active appointment as an additional safety boundary; the application must not deliberately rely on reaching that rejection.

## Discord behavior

The first confirmation message contains locator, date, time, office, procedure, and province. The NIE is never included. PDF attachment is a later update.

Discord delivery failures enter a durable, locator-deduplicated outbox. Restarting the application retries pending confirmation messages or PDF attachments without reopening appointment creation.

## Compatibility

Existing applicant files require no migration. Absence of a durable status record means normal create-new behavior. Existing Discord state remains readable; new structured fields are optional during migration.

## Testing

Tests must prove:

- confirmation is stored before PDF and Discord post-processing;
- the active rotated NIE is stored as the booked document number;
- durable website confirmation disables the applicant before PDF or Discord processing;
- PDF `PENDING` and `FAILED` schedule recovery-only work even for disabled applicants;
- PDF or Discord failure never re-enables the applicant;
- recovery-only execution cannot reach `Solicitar cita` or final submit;
- `RESULT_UNKNOWN` cannot create until an authoritative empty result;
- Discord confirmation includes complete appointment details but excludes NIE;
- atomic store validation, restart recovery, idempotency, and locator deduplication;
- existing create-new, Shadow Ban, OCR, confirmation, PDF, and cancellation tests remain green.
