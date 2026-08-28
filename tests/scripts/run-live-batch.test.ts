import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildRestartSafeBatchWork,
  createActiveApplicantIdentity,
  createDurableConfirmationHandlers,
  disableApplicantAfterDurableConfirmation,
  preserveShadowBanOnRotationFailure,
  routeNextAttemptFailClosed,
  selectRestartSafeBatchWork,
  liveNetworkSettingsFromUnifiedSettings,
  integrationSettingsFromUnifiedSettings,
  type DurableConfirmationRuntimeState,
} from "../../scripts/run-live-batch.js";
import {
  AppointmentStatusStore,
  createAppointmentStatusRecord,
  withAppointmentConfirmation,
  withAppointmentResultUnknown,
  withPdfStatus,
} from "../../src/booking/appointment-status-store.js";
import { applicantCaseFingerprint } from "../../src/security/applicant-case-fingerprint.js";
import type { LocalApplicant } from "../../src/security/local-applicant-source.js";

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

describe("live batch active identity wiring", () => {
  it("maps integrations and debug only from the unified batch snapshot", () => {
    const secret = "snapshot-secret";
    const integrations = integrationSettingsFromUnifiedSettings({
      schemaVersion: 1,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 15 },
      network: { mode: "direct-only", proxyType: "http", routeCooldownSeconds: 300 },
      profiles: { enabled: true, maxProfiles: 25 },
      autoVerification: { username: "snapshot-user", apiKey: secret },
      discordWebhook: "https://discord.com/api/webhooks/100/snapshot-token",
      debug: false,
    });

    expect(integrations.autoVerification).toMatchObject({
      username: "snapshot-user", apiKey: secret, country: "ES", website: "4146",
    });
    expect(integrations.discord).toMatchObject({ enabled: true });
    expect(integrations.debug).toEqual({ configured: true, enabled: false });
    expect(JSON.stringify({
      ...integrations,
      autoVerification: integrations.autoVerification === null ? null : {
        ...integrations.autoVerification, apiKey: "********",
      },
      discord: { ...integrations.discord, webhookUrl: "********" },
    })).not.toContain(secret);
  });
  it("maps the authoritative unified snapshot without consulting legacy network settings", () => {
    const settings = liveNetworkSettingsFromUnifiedSettings({
      schemaVersion: 1,
      runtime: {
        concurrentBrowsers: 4,
        caseLimit: 2,
        attemptIntervalSeconds: 15,
      },
      network: {
        mode: "direct-then-proxy",
        proxyType: "http",
        routeCooldownSeconds: 420,
      },
      profiles: { enabled: true, maxProfiles: 25 },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    });

    expect(settings).toEqual({
      networkMode: "DIRECT_THEN_PROXY",
      proxyType: "HTTP",
      proxyFile: "proxies.local.txt",
      threads: 4,
      routeCooldownSeconds: 420,
      cycleDelaySeconds: 15,
      persistentProfiles: true,
      maxPersistentProfiles: 25,
      onExitIpChange: "switch-profile",
    });
  });

  it("maps disabled Profiles and the supported 1,000-profile boundary", () => {
    const settings = liveNetworkSettingsFromUnifiedSettings({
      schemaVersion: 1,
      runtime: { concurrentBrowsers: 1, caseLimit: null, attemptIntervalSeconds: 15 },
      network: { mode: "proxy-only", proxyType: "socks5", routeCooldownSeconds: 300 },
      profiles: { enabled: false, maxProfiles: 1_000 },
      autoVerification: { username: "", apiKey: "" },
      discordWebhook: "",
      debug: false,
    });

    expect(settings).toMatchObject({
      networkMode: "PROXY_ONLY",
      proxyType: "SOCKS5",
      persistentProfiles: false,
      maxPersistentProfiles: 1_000,
    });
  });

  it("limits only new work while always including recovery work", () => {
    const work = [
      { id: "recover", routing: { mode: "RECOVER_EXISTING" } },
      { id: "unknown", routing: { mode: "RECONCILE_UNKNOWN" } },
      { id: "new-1", routing: { mode: "CREATE_NEW" } },
      { id: "new-2", routing: { mode: "CREATE_NEW" } },
      { id: "new-3", routing: { mode: "CREATE_NEW" } },
    ] as never;

    expect(selectRestartSafeBatchWork(work, 2)).toMatchObject({
      selectedNew: 2,
      excludedByCaseLimit: 1,
      recovery: 2,
      selectedWork: [
        { id: "recover" }, { id: "unknown" }, { id: "new-1" }, { id: "new-2" },
      ],
    });
    expect(selectRestartSafeBatchWork(work, null)).toMatchObject({
      selectedNew: 3,
      excludedByCaseLimit: 0,
      recovery: 2,
    });
  });

  it("creates an active attempt identity that rotates both NIE and phone without changing source applicant data", () => {
    const applicant = localApplicant("identity", "X1234567L", true);
    const active = createActiveApplicantIdentity(
      { documentNumber: applicant.documentNumber, applicant } as never,
      () => "Y7654321G",
      () => "712345678",
    );

    active.recordAttemptOutcome("SHADOW_BAN");

    expect(active.forAttempt(applicant)).toMatchObject({
      documentNumber: "Y7654321G",
      phone: "712345678",
    });
    expect(applicant).toMatchObject({
      documentNumber: "X1234567L",
      phone: "+34123456789",
    });
  });

  it("preserves shadow-ban evidence and halts retries when atomic identity rotation fails", () => {
    const applicant = localApplicant("identity-failure", "X1234567L", true);
    const active = createActiveApplicantIdentity(
      { documentNumber: applicant.documentNumber, applicant } as never,
      () => "Y7654321G",
      () => { throw new Error("phone unavailable"); },
    );
    const attempt = {
      outcome: "SHADOW_BAN" as const,
      shadowBanEvidence: {
        operationCode: "DB409224979CCEB4E5A7524F6AFC3CEFmol1",
        occurredAt: "26/08/2026 22:19:17",
      },
    };

    expect(preserveShadowBanOnRotationFailure(active, attempt)).toEqual({
      ...attempt,
      haltApplicant: true,
      shadowBanRotationFailed: true,
    });
    expect(active.forAttempt(applicant)).toEqual(applicant);
  });
});

describe("durable confirmation handlers", () => {
  it("schedules PDF-pending and PDF-failed recovery from durable status even after the applicant is disabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "restart-safe-work-"));
    const store = new AppointmentStatusStore(directory);
    const confirmedApplicant = {
      ...localApplicant("confirmed", "X1111111A", false),
      targets: [
        { province: "MADRID", offices: ["OFICINA A"] },
        { province: "BARCELONA", offices: ["OFICINA B"] },
      ],
    };
    const failedApplicant = localApplicant("failed", "X2222222B", false);
    const savedApplicant = localApplicant("saved", "X5555555E", false);
    const unknownApplicant = localApplicant("unknown", "X3333333C", true);
    const freshApplicant = localApplicant("fresh", "X4444444D", true);
    try {
      const confirmedFingerprint = applicantFingerprint(confirmedApplicant);
      const failedFingerprint = applicantFingerprint(failedApplicant);
      const savedFingerprint = applicantFingerprint(savedApplicant);
      const unknownFingerprint = applicantFingerprint(unknownApplicant);
      const confirmed = withAppointmentConfirmation(
        createAppointmentStatusRecord({
          applicantId: confirmedApplicant.id,
          fingerprint: confirmedFingerprint,
          updatedAt: "2026-08-27T12:00:00.000Z",
        }),
        storedConfirmation("LOC-CONFIRMED", "Y7654321Z", "BARCELONA"),
      );
      const failed = withPdfStatus(withAppointmentConfirmation(
        createAppointmentStatusRecord({
          applicantId: failedApplicant.id,
          fingerprint: failedFingerprint,
          updatedAt: "2026-08-27T12:00:00.000Z",
        }),
        storedConfirmation("LOC-FAILED", "Y1111111Q"),
      ), {
        status: "FAILED",
        evidence: null,
        failureReason: "PDF_EXPORT_FAILED",
        updatedAt: "2026-08-27T12:05:00.000Z",
      });
      const saved = withPdfStatus(withAppointmentConfirmation(
        createAppointmentStatusRecord({
          applicantId: savedApplicant.id,
          fingerprint: savedFingerprint,
          updatedAt: "2026-08-27T12:00:00.000Z",
        }),
        storedConfirmation("LOC-SAVED", "Y2222222R"),
      ), {
        status: "SAVED",
        evidence: {
          uri: "file:///C:/receipts/saved.pdf",
          sha256: `sha256:${"b".repeat(64)}`,
          byteLength: 321,
        },
        failureReason: null,
        updatedAt: "2026-08-27T12:05:00.000Z",
      });
      const unknown = withAppointmentResultUnknown(createAppointmentStatusRecord({
        applicantId: unknownApplicant.id,
        fingerprint: unknownFingerprint,
        updatedAt: "2026-08-27T12:00:00.000Z",
      }), "2026-08-27T12:03:00.000Z");
      await Promise.all([store.save(confirmed), store.save(failed), store.save(saved), store.save(unknown)]);

      const work = await buildRestartSafeBatchWork(
        [confirmedApplicant, failedApplicant, savedApplicant, unknownApplicant, freshApplicant],
        store,
      );

      expect(work.map(({ id, routing, confirmationPending }) => ({
        id,
        mode: routing.mode,
        confirmationPending,
      }))).toEqual([
        { id: "confirmed", mode: "RECOVER_EXISTING", confirmationPending: false },
        { id: "failed", mode: "RECOVER_EXISTING", confirmationPending: false },
        { id: "unknown", mode: "RECONCILE_UNKNOWN", confirmationPending: false },
        { id: "fresh", mode: "CREATE_NEW", confirmationPending: false },
      ]);
      expect(work[0]).toMatchObject({
        documentNumber: "Y7654321Z",
        targetIndex: 1,
        routing: { mode: "RECOVER_EXISTING", locator: "LOC-CONFIRMED" },
      });
      expect(work[1]).toMatchObject({ documentNumber: "Y1111111Q" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists the RESULT_UNKNOWN front-door latch in the real store before submit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "submit-latch-"));
    const store = new AppointmentStatusStore(directory);
    const state = runtimeState();
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: "applicant-a",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        route: "DIRECT",
        state,
        statusStore: store,
        clock: () => new Date("2026-08-27T12:01:00.000Z"),
      });

      await handlers.onBeforeFinalSubmit();

      await expect(store.load("applicant-a", fingerprint)).resolves.toMatchObject({
        appointment: { state: "RESULT_UNKNOWN", confirmation: null },
        latestAttempt: {
          outcome: "SUBMIT_RESULT_UNKNOWN",
          province: "MADRID",
          route: "DIRECT",
        },
      });
      expect(state.appointmentStatus).toMatchObject({
        appointment: { state: "RESULT_UNKNOWN" },
      });
      expect(routeNextAttemptFailClosed(state, { mode: "CREATE_NEW" })).toEqual({
        mode: "RECONCILE_UNKNOWN",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("clears RESULT_UNKNOWN only through the authoritative-empty transition", async () => {
    const directory = await mkdtemp(join(tmpdir(), "authoritative-empty-"));
    const store = new AppointmentStatusStore(directory);
    const initial = withAppointmentResultUnknown(createAppointmentStatusRecord({
      applicantId: "applicant-a",
      fingerprint,
      updatedAt: "2026-08-27T12:00:00.000Z",
    }), "2026-08-27T12:01:00.000Z");
    await store.save(initial);
    const state: DurableConfirmationRuntimeState = {
      appointmentStatus: await store.load("applicant-a", fingerprint),
      persistenceFailed: false,
    };
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: "applicant-a",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        state,
        statusStore: store,
        clock: () => new Date("2026-08-27T12:02:00.000Z"),
      });

      await handlers.onAuthoritativeEmpty();

      await expect(store.load("applicant-a", fingerprint)).resolves.toMatchObject({
        appointment: { state: "NONE", confirmation: null },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a rotated-document crash fail-closed when the original document looks empty", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rotated-submit-latch-"));
    const store = new AppointmentStatusStore(directory);
    const state = runtimeState();
    try {
      const handlers = createDurableConfirmationHandlers({
        applicantId: "applicant-a",
        applicantFingerprint: fingerprint,
        province: "MADRID",
        route: "DIRECT",
        authoritativeEmptyMayCreate: false,
        state,
        statusStore: store,
        clock: () => new Date("2026-08-27T12:01:00.000Z"),
      });

      await handlers.onBeforeFinalSubmit();
      await expect(handlers.onAuthoritativeEmpty()).rejects.toThrow(
        "ROTATED_DOCUMENT_RECONCILIATION_REQUIRED",
      );

      await expect(store.load("applicant-a", fingerprint)).resolves.toMatchObject({
        latestAttempt: { reason: "ROTATED_DOCUMENT_RECONCILIATION_REQUIRED" },
        appointment: { state: "RESULT_UNKNOWN" },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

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

  it("disables the applicant immediately after confirmation persistence even when PDF publication fails", async () => {
    const state = runtimeState();
    const disable = vi.fn(async () => {
      expect(state.appointmentStatus).toMatchObject({
        appointment: { state: "CONFIRMED" },
        pdf: { status: "PENDING" },
      });
    });
    const handlers = createDurableConfirmationHandlers({
      applicantId: "applicant-a",
      applicantFingerprint: fingerprint,
      province: "MADRID",
      state,
      statusStore: { save: vi.fn(async () => undefined) },
      disableApplicant: disable,
      clock: () => new Date("2026-08-27T12:01:00.000Z"),
    });
    await handlers.onWebsiteConfirmed(confirmation, "Y1234567X");
    expect(disable).toHaveBeenCalledOnce();

    await handlers.onPostConfirmationFailure("PDF_EXPORT_FAILED");

    expect(state.appointmentStatus).toMatchObject({ pdf: { status: "FAILED" } });
    expect(handlers.canDisableApplicant()).toBe(true);
    const reDisable = vi.fn(async () => undefined);
    await expect(disableApplicantAfterDurableConfirmation({
      id: "applicant-a",
      applicantFingerprint: fingerprint,
      durableConfirmation: state,
    }, { disable: reDisable })).resolves.toBeUndefined();
    expect(reDisable).toHaveBeenCalledOnce();
  });

  it("keeps the applicant disabled when PDF succeeds but Discord attachment fails", async () => {
    const state = runtimeState();
    const disable = vi.fn(async () => undefined);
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
      disableApplicant: disable,
    });
    await handlers.onWebsiteConfirmed(confirmation, "Y1234567X");
    expect(disable).toHaveBeenCalledOnce();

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
    expect(disable).toHaveBeenCalledOnce();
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

function localApplicant(
  id: string,
  documentNumber: string,
  enabled: boolean,
): LocalApplicant {
  return {
    id,
    enabled,
    fullName: `Applicant ${id}`,
    documentType: "NIE",
    documentNumber,
    email: `${id}@example.test`,
    phone: "+34123456789",
    nationality: "ESPAÑA",
    province: "MADRID",
    procedure: "toma_huellas",
  };
}

function applicantFingerprint(applicant: LocalApplicant): string {
  return applicantCaseFingerprint(applicant);
}

function storedConfirmation(
  locator: string,
  documentNumber: string,
  province = "MADRID",
) {
  return {
    locator,
    date: "2026-08-28",
    time: "10:30",
    office: "OFICINA A",
    procedure: "TOMA DE HUELLAS",
    province,
    confirmedAt: "2026-08-27T12:00:00.000Z",
    documentNumber,
  };
}
