import { describe, expect, it, vi } from "vitest";

import {
  CancellationStateCoordinator,
  selectLatestConfirmedCancellationCase,
} from "../../src/cancellation/index.js";
import {
  BookingCaseStatus,
  type BookingCase,
} from "../../src/domain/index.js";

describe("cancellation state coordinator", () => {
  it("leases the latest confirmed appointment and persists cancellation before release", async () => {
    const stored = new Map([
      ["older", confirmedCase("older", "2030-01-01T00:00:00.000Z")],
      ["latest", confirmedCase("latest", "2030-02-01T00:00:00.000Z")],
    ]);
    const save = vi.fn(async (
      bookingCase: BookingCase,
      expectedRevision: number,
    ) => {
      expect(stored.get(bookingCase.caseId)?.revision).toBe(expectedRevision);
      const saved = {
        ...structuredClone(bookingCase),
        revision: expectedRevision + 1,
      };
      stored.set(saved.caseId, saved);
      return saved;
    });
    const release = vi.fn(async () => undefined);
    const coordinator = new CancellationStateCoordinator({
      cases: {
        get: async (caseId) => structuredClone(stored.get(caseId) ?? null),
        save,
      },
      leases: {
        acquire: vi.fn(async (input) => ({
          bookingCaseId: input.bookingCaseId,
          runId: input.runId,
          workerId: input.workerId,
          leaseVersion: 1,
        })),
        release,
      },
      clock: () => 1_000,
    });

    const target = await coordinator.acquire(
      ["older", "latest"],
      "cancel-run",
    );
    expect(target.bookingCase.caseId).toBe("latest");

    const pending = await coordinator.prepare(
      target,
      "2030-02-01T12:00:00.000Z",
    );
    expect(stored.get("latest")?.status).toBe(
      BookingCaseStatus.CANCELLATION_PENDING,
    );
    expect(
      selectLatestConfirmedCancellationCase([...stored.values()]).caseId,
    ).toBe("older");
    await coordinator.release(pending);

    const recovered = await coordinator.acquire(
      ["older", "latest"],
      "cancel-recovery-run",
    );
    expect(recovered.bookingCase).toMatchObject({
      caseId: "latest",
      status: BookingCaseStatus.CANCELLATION_PENDING,
    });

    const cancelled = await coordinator.confirm(
      recovered,
      "2030-02-02T00:00:00.000Z",
    );
    await coordinator.release(recovered);

    expect(cancelled.status).toBe(BookingCaseStatus.CANCELLED);
    expect(stored.get("latest")?.status).toBe(BookingCaseStatus.CANCELLED);
    expect(
      selectLatestConfirmedCancellationCase([...stored.values()]).caseId,
    ).toBe("older");
    expect(save).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
  });
});

function confirmedCase(caseId: string, confirmedAt: string): BookingCase {
  return {
    caseId,
    status: BookingCaseStatus.CONFIRMED,
    confirmation: {
      confirmationId: `LOC-${caseId}`,
      confirmedAt,
    },
    revision: 0,
  } as BookingCase;
}
