import { describe, expect, it, vi } from "vitest";

import {
  createDurableConfirmationHandlers,
  disableApplicantAfterDurablePdf,
  type DurableConfirmationRuntimeState,
} from "../../scripts/run-live-batch.js";

const fingerprint = `sha256:${"a".repeat(64)}`;
const confirmation = {
  locator: "LOC-ROTATED",
  procedure: "TOMA DE HUELLAS",
  office: "OFICINA A",
  date: "2026-08-28",
  time: "10:30",
  source: "CREATED_BY_THIS_ATTEMPT" as never,
  confirmedAt: "2026-08-27T12:00:00.000Z",
};

function runtimeState(): DurableConfirmationRuntimeState {
  return { appointmentStatus: null, persistenceFailed: false };
}

describe("durable confirmation handlers", () => {
  it("stores the full confirmation and rotated document before Discord without sending the document", async () => {
    const order: string[] = [];
    const saved: unknown[] = [];
    const save = vi.fn(async (record: unknown) => {
      order.push("save");
      saved.push(structuredClone(record));
    });
    const markConfirmed = vi.fn(async (_applicantId: string, message: string) => {
      order.push(`discord:${message}`);
    });
    const state = runtimeState();
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save },
      discord: { markConfirmed } as never,
      clock: () => new Date("2026-08-27T12:01:00.000Z"),
    });

    await handlers.onWebsiteConfirmed(confirmation, "Y1234567X");

    expect(order[0]).toBe("save");
    expect(saved[0]).toMatchObject({
      appointment: {
        state: "CONFIRMED",
        confirmation: {
          locator: "LOC-ROTATED",
          province: "MADRID",
          documentNumber: "Y1234567X",
        },
      },
      pdf: { status: "PENDING" },
      discord: { status: "PENDING" },
    });
    expect(markConfirmed).toHaveBeenCalledOnce();
    expect(JSON.stringify(markConfirmed.mock.calls)).not.toContain("Y1234567X");
    expect(state.appointmentStatus).toMatchObject({ discord: { status: "SENT" } });
  });

  it("keeps the applicant enabled when PDF publication fails", async () => {
    const state = runtimeState();
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save: vi.fn(async () => undefined) },
      clock: () => new Date("2026-08-27T12:01:00.000Z"),
    });
    await handlers.onWebsiteConfirmed(confirmation, "Y1234567X");

    await handlers.onPostConfirmationFailure("PDF_EXPORT_FAILED");

    expect(state.appointmentStatus).toMatchObject({ pdf: { status: "FAILED" } });
    expect(handlers.canDisableApplicant()).toBe(false);
    const disable = vi.fn(async () => undefined);
    await expect(disableApplicantAfterDurablePdf({
      id: "applicant-a",
      applicantFingerprint: fingerprint,
      durableConfirmation: state,
    }, { disable })).rejects.toThrow("CONFIRMED_PDF_NOT_SAVED");
    expect(disable).not.toHaveBeenCalled();
  });

  it("allows disabling after PDF success even when Discord attachment fails", async () => {
    const state = runtimeState();
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save: vi.fn(async () => undefined) },
      discord: {
        markConfirmed: vi.fn(async () => undefined),
        attachApplicantPdf: vi.fn(async () => { throw new Error("discord down"); }),
        majorEvent: vi.fn(async () => undefined),
      } as never,
      clock: () => new Date("2026-08-27T12:01:00.000Z"),
    });
    await handlers.onWebsiteConfirmed(confirmation, "Y1234567X");

    await expect(handlers.onPdfPublished({
      uri: "file:///C:/output/pdf/receipt.pdf",
      sha256: `sha256:${"b".repeat(64)}`,
      byteLength: 123,
    })).rejects.toThrow("discord down");
    await handlers.onPostConfirmationFailure("BOOKED_DISCORD_FAILED");

    expect(state.appointmentStatus).toMatchObject({
      pdf: { status: "SAVED" },
      discord: { status: "FAILED" },
    });
    expect(handlers.canDisableApplicant()).toBe(true);
    const disable = vi.fn(async () => undefined);
    await expect(disableApplicantAfterDurablePdf({
      id: "applicant-a",
      applicantFingerprint: fingerprint,
      durableConfirmation: state,
    }, { disable })).resolves.toBeUndefined();
    expect(disable).toHaveBeenCalledWith("applicant-a", fingerprint);
  });

  it("flags durable persistence failure for action-required handling", async () => {
    const state = runtimeState();
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save: vi.fn(async () => { throw new Error("disk full"); }) },
    });

    await expect(
      handlers.onWebsiteConfirmed(confirmation, "Y1234567X"),
    ).rejects.toThrow("disk full");
    expect(state.persistenceFailed).toBe(true);
    expect(handlers.canDisableApplicant()).toBe(false);
  });
});
