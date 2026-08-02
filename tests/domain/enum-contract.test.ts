import { describe, expect, it } from "vitest";

import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ErrorKind,
  ReceiptStatus,
  RunOutcome,
  RunStatus,
} from "../../src/domain/index.js";

describe("stable orchestration enum contract", () => {
  it("exports appointment intent modes", () => {
    expect(AppointmentIntent.CREATE_NEW).toBe("CREATE_NEW");
    expect(AppointmentIntent.RECOVER_EXISTING).toBe("RECOVER_EXISTING");
  });

  it.each([
    "CREATED",
    "LEASED",
    "RUNNING",
    "WAITING_INTERACTION",
    "SUBMITTING",
    "RECONCILING_COMMIT",
    "RETRY_SCHEDULED",
    "FINISHED",
    "TERMINATED",
  ])("RunStatus includes %s", (value) => {
    expect(Object.values(RunStatus)).toContain(value);
  });

  it.each([
    "READY",
    "IN_PROGRESS",
    "WAITING_RETRY",
    "RECONCILIATION_REQUIRED",
    "ACTION_REQUIRED",
    "PAUSED_BLOCKED",
    "CONFIRMED",
    "CANCELLATION_PENDING",
    "CANCELLED",
  ])("BookingCaseStatus includes %s", (value) => {
    expect(Object.values(BookingCaseStatus)).toContain(value);
  });

  it.each([
    "LIVE_INPUT_MISSING",
    "LIVE_INTERACTION_PROVIDER_MISSING",
    "FLOW_STALLED",
    "RETRY_SCHEDULED",
    "SLOT_LOST",
    "VALIDATION_ERROR",
    "BLOCKED",
  ])("RunOutcome includes %s", (value) => {
    expect(Object.values(RunOutcome)).toContain(value);
  });

  it("retains legacy outcome wire values only for decoding compatibility", () => {
    expect(RunOutcome.RECOVERED_EXISTING).toBe("RECOVERED_EXISTING");
    expect(RunOutcome.NO_AVAILABILITY).toBe("NO_AVAILABILITY");
    expect(RunOutcome.CONFIRMED).not.toBe(RunOutcome.RECOVERED_EXISTING);
    expect(RunOutcome.RETRY_SCHEDULED).not.toBe(RunOutcome.NO_AVAILABILITY);
  });

  it.each(["PENDING", "SAVED", "RETRY_REQUIRED"])(
    "ReceiptStatus includes %s",
    (value) => {
      expect(Object.values(ReceiptStatus)).toContain(value);
    },
  );

  it.each(["CREATED_BY_THIS_ATTEMPT", "RECOVERED_EXISTING"])(
    "ConfirmationSource includes %s",
    (value) => {
      expect(Object.values(ConfirmationSource)).toContain(value);
    },
  );

  it("ErrorKind retains validation and commit uncertainty categories", () => {
    expect(ErrorKind.VALIDATION_ERROR).toBe("VALIDATION_ERROR");
    expect(ErrorKind.UNKNOWN_COMMIT_RESULT).toBe("UNKNOWN_COMMIT_RESULT");
  });
});
