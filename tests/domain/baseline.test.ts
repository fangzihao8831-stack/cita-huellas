import { describe, expect, it } from "vitest";

import {
  AppointmentLookupStatus,
  BaselineAction,
  BaselineIndeterminateError,
  ConfirmationSource,
  decideBaseline,
} from "../../src/domain/index.js";

describe("baseline decision", () => {
  it("chooses CREATE_NEW only after an authoritative not-found result", () => {
    expect(
      decideBaseline({
        lookupStatus: AppointmentLookupStatus.NOT_FOUND,
        checkedAt: "2026-07-20T10:00:00.000Z",
        confirmation: null,
      }),
    ).toEqual({
      action: BaselineAction.CREATE_NEW,
      checkedAt: "2026-07-20T10:00:00.000Z",
      confirmation: null,
    });
  });

  it("chooses RECOVER_EXISTING and keeps the verified confirmation", () => {
    const confirmation = {
      confirmationId: "existing-appointment",
      source: ConfirmationSource.BASELINE_LOOKUP,
      confirmedAt: "2026-07-20T09:00:00.000Z",
      appointmentAt: "2026-08-04T09:30:00.000Z",
    } as const;

    expect(
      decideBaseline({
        lookupStatus: AppointmentLookupStatus.CONFIRMED,
        checkedAt: "2026-07-20T10:00:00.000Z",
        confirmation,
      }),
    ).toEqual({
      action: BaselineAction.RECOVER_EXISTING,
      checkedAt: "2026-07-20T10:00:00.000Z",
      confirmation,
    });
  });

  it.each([
    [AppointmentLookupStatus.UNKNOWN, null],
    [AppointmentLookupStatus.CONFIRMED, null],
    [
      AppointmentLookupStatus.NOT_FOUND,
      {
        confirmationId: "contradiction",
        source: ConfirmationSource.BASELINE_LOOKUP,
        confirmedAt: "2026-07-20T09:00:00.000Z",
        appointmentAt: null,
      },
    ],
  ])("never creates from unknown or contradictory evidence %#", (lookupStatus, confirmation) => {
    expect(() =>
      decideBaseline({
        lookupStatus,
        checkedAt: "2026-07-20T10:00:00.000Z",
        confirmation,
      }),
    ).toThrow(BaselineIndeterminateError);
  });
});
