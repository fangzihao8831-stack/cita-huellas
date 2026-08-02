import { describe, expect, it, vi } from "vitest";

import {
  InMemoryFinalSubmitDispatcher,
  publishApplicantConfirmation,
  publishApplicantConfirmationBestEffort,
  runApplicantAttempt,
  type ApplicantAttemptExecution,
} from "../src/app/applicant-attempt.js";
import {
  AppointmentIntent,
  PageState,
  RunOutcome,
} from "../src/domain/index.js";
import type { LiveNetworkRoute } from "../src/network/index.js";
import type { LocalApplicant } from "../src/security/local-applicant-source.js";

const applicant: LocalApplicant = {
  id: "applicant-1",
  enabled: true,
  fullName: "Ada Lovelace",
  documentType: "PASAPORTE",
  documentNumber: "AA000001",
  email: "ada@example.test",
  phone: "+34000000000",
  nationality: "REINO UNIDO",
  province: "MADRID",
  procedure: "POLICIA-TOMA DE HUELLA",
};

const route: LiveNetworkRoute = {
  id: "DIRECT",
  kind: "DIRECT",
  fingerprint: () => "DIRECT",
  environment: (base) => ({ ...base, CITA_FORCE_DIRECT: "1" }),
};

describe("runApplicantAttempt", () => {
  it("builds one live case directly from applicant.local.json fields and preserves Oficina", async () => {
    const codedApplicant = { ...applicant, procedure: "toma_huellas" };
    const execute = vi.fn<ApplicantAttemptExecution>().mockResolvedValue({
      outcome: RunOutcome.CONFIRMED,
      finalState: PageState.RECEIPT,
      transitions: 12,
      lastMarker: "receipt",
    });

    const result = await runApplicantAttempt(
      codedApplicant,
      { province: "MADRID", acceptableOffices: ["OFICINA A", "OFICINA B"] },
      route,
      { execute, runIdFactory: () => "run-1", clock: () => new Date("2026-08-02T12:00:00.000Z") },
    );

    expect(result).toEqual({ outcome: "CONFIRMED" });
    expect(execute).toHaveBeenCalledTimes(1);
    const execution = execute.mock.calls[0]![0];
    expect(execution.bookingCase).toMatchObject({
      fullName: applicant.fullName,
      documentType: applicant.documentType,
      documentNumber: applicant.documentNumber,
      provincePreference: "MADRID",
      procedure:
        "POLICÍA-TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA) INICIAL, RENOVACIÓN, DUPLICADO Y LEY 14/2013",
      acceptableOffices: ["OFICINA A", "OFICINA B"],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      submission: { count: 0 },
    });
    expect(execution.route).toBe(route);
    expect(execution.runId).toBe("run-1");
  });

  it("maps the site's duplicate warning to the batch existing-appointment outcome", async () => {
    const result = await runApplicantAttempt(
      applicant,
      { province: "MADRID", acceptableOffices: [] },
      route,
      {
        execute: async () => ({
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: PageState.INFORMATION,
          transitions: 4,
          lastMarker: "existing",
          reason: "EXISTING_APPOINTMENT_DETECTED",
        }),
      },
    );

    expect(result).toEqual({ outcome: "EXISTING_APPOINTMENT" });
  });

  it.each([
    [RunOutcome.RETRY_SCHEDULED, "NO_SLOTS", "NO_SLOTS"],
    [RunOutcome.FLOW_STALLED, "PROXY_TRANSPORT_ERROR", "PROXY_NO_RESPONSE"],
  ] as const)(
    "maps %s/%s to %s",
    async (outcome, reason, expected) => {
      const result = await runApplicantAttempt(
        applicant,
        { province: "MADRID", acceptableOffices: [] },
        route,
        {
          execute: async () => ({
            outcome,
            finalState: PageState.SITE_ERROR,
            transitions: 3,
            lastMarker: null,
            reason,
          }),
        },
      );
      expect(result.outcome).toBe(expected);
    },
  );
});

describe("InMemoryFinalSubmitDispatcher", () => {
  it("permits only one final submit in one attempt", async () => {
    const dispatcher = new InMemoryFinalSubmitDispatcher({
      caseId: "case-1",
      runId: "run-1",
    });
    await dispatcher.prepareReview({
      checkpoint: {
        state: PageState.REVIEW,
        handlerId: "review",
        marker: "review-verified",
        fingerprint: "sha256:review",
        transition: 1,
      },
      reviewSummaryHash: "sha256:summary",
      reviewSummary: {
        applicantHash: "sha256:applicant",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-03",
        time: "10:00",
      },
    });
    const perform = vi.fn(async () => "submitted");

    await expect(dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    })).resolves.toBe("submitted");
    await expect(dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    })).rejects.toMatchObject({ code: "DUPLICATE_DISPATCH" });
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it("does not begin final submit after the attempt is aborted", async () => {
    const abort = new AbortController();
    const dispatcher = new InMemoryFinalSubmitDispatcher(
      { caseId: "case-1", runId: "run-1" },
      abort.signal,
    );
    await dispatcher.prepareReview({
      checkpoint: {
        state: PageState.REVIEW,
        handlerId: "review",
        marker: "review-verified",
        fingerprint: "sha256:review",
        transition: 1,
      },
      reviewSummaryHash: "sha256:summary",
      reviewSummary: {
        applicantHash: "sha256:applicant",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-03",
        time: "10:00",
      },
    });
    abort.abort();
    const perform = vi.fn(async () => "submitted");
    await expect(dispatcher.dispatch({
      bookingCaseId: "case-1",
      operation: AppointmentIntent.CREATE_NEW,
      perform,
    })).rejects.toMatchObject({ code: "PERMIT_NOT_PREPARED" });
    expect(perform).not.toHaveBeenCalled();
  });
});

describe("publishApplicantConfirmation", () => {
  it("downloads and verifies the receipt before sending Discord and reporting success", async () => {
    const order: string[] = [];
    const receipt = Buffer.from("%PDF-test\n%%EOF", "ascii");
    const fetchReceipt = vi.fn(async () => {
      order.push("fetch");
      return receipt;
    });
    const publishWithEvidence = vi.fn(async () => {
      order.push("publish");
      return {
        uri: "file:///output/pdf/receipt.pdf",
        sha256: "sha256:published",
        byteLength: 123,
      };
    });
    const send = vi.fn(async () => {
      order.push("notify");
    });

    await publishApplicantConfirmation({
      applicant,
      bookingCase: {
        ...(await runCase()),
      },
      runId: "run-1",
      session: {} as never,
      confirmation: {
        locator: "LOC-1",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-03",
        time: "10:00",
        source: "CREATED_BY_THIS_ATTEMPT" as never,
        confirmedAt: "2026-08-02T12:00:00.000Z",
      },
      receipt: { fetchReceipt },
      exporter: { publishWithEvidence },
      notifier: { send },
    });

    expect(order).toEqual(["fetch", "publish", "notify"]);
    expect(publishWithEvidence).toHaveBeenCalledWith(expect.objectContaining({
      caseId: expect.any(String),
      locator: "LOC-1",
      fullName: applicant.fullName,
      mediaType: "application/pdf",
      bytes: receipt,
      byteLength: receipt.length,
    }));
  });

  it("keeps a confirmed booking successful when PDF or Discord post-processing fails", async () => {
    const log = vi.fn();
    await expect(publishApplicantConfirmationBestEffort({
      applicant,
      bookingCase: await runCase(),
      runId: "run-1",
      session: {} as never,
      confirmation: {
        locator: "LOC-1",
        procedure: "POLICIA-TOMA DE HUELLA",
        office: "OFICINA A",
        date: "2026-08-03",
        time: "10:00",
        source: "CREATED_BY_THIS_ATTEMPT" as never,
        confirmedAt: "2026-08-02T12:00:00.000Z",
      },
      receipt: { fetchReceipt: async () => { throw new Error("download failed"); } },
      exporter: { publishWithEvidence: vi.fn() },
    }, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[post-confirmation] PDF_OR_DISCORD_FAILED");
  });
});

async function runCase() {
  let captured: ApplicantAttemptExecution extends (input: infer T) => Promise<unknown>
    ? T["bookingCase" & keyof T]
    : never;
  await runApplicantAttempt(
    applicant,
    { province: "MADRID", acceptableOffices: [] },
    route,
    {
      execute: async (input) => {
        captured = input.bookingCase;
        return {
          outcome: RunOutcome.NO_AVAILABILITY,
          finalState: PageState.NO_SLOTS,
          transitions: 1,
          lastMarker: null,
        };
      },
    },
  );
  return captured!;
}
