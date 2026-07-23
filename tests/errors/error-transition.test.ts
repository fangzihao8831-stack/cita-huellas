import { describe, expect, it } from "vitest";

import {
  BookingCaseStatus,
  ErrorKind,
  RunOutcome,
  RunStatus,
} from "../../src/domain/index.js";
import { errorTransition } from "../../src/errors/error-transition.js";

describe("errorTransition", () => {
  it("pauses an explicitly blocked case without rotating an exit", () => {
    expect(errorTransition(ErrorKind.BLOCKED, "BEFORE_SUBMIT")).toEqual({
      runStatus: RunStatus.TERMINATED,
      runOutcome: RunOutcome.BLOCKED,
      bookingCaseStatus: BookingCaseStatus.PAUSED_BLOCKED,
      mayChangeProxyNextRun: false,
    });
  });

  it.each([
    [ErrorKind.RATE_LIMITED, false],
    [ErrorKind.ORIGIN_ERROR, false],
    [ErrorKind.UNKNOWN_NETWORK, false],
    [ErrorKind.PROXY_TRANSPORT_ERROR, true],
  ])("schedules %s conservatively", (kind, mayChangeProxyNextRun) => {
    expect(errorTransition(kind, "BEFORE_SUBMIT")).toEqual({
      runStatus: RunStatus.RETRY_SCHEDULED,
      runOutcome: RunOutcome.RETRY_SCHEDULED,
      bookingCaseStatus: BookingCaseStatus.WAITING_RETRY,
      mayChangeProxyNextRun,
    });
  });

  it("reconciles every uncertain error after submit dispatch", () => {
    expect(errorTransition(ErrorKind.SESSION_EXPIRED, "AFTER_SUBMIT_DISPATCH")).toEqual({
      runStatus: RunStatus.RECONCILING_COMMIT,
      runOutcome: RunOutcome.UNKNOWN_COMMIT_RESULT,
      bookingCaseStatus: BookingCaseStatus.RECONCILIATION_REQUIRED,
      mayChangeProxyNextRun: false,
    });
  });
});
