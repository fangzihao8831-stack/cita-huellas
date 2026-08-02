import { describe, expect, it, vi } from "vitest";

import {
  BaselineGuard,
  appointmentApplicantHash,
  type AppointmentCandidate,
} from "../../src/booking/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ErrorKind,
  PageState,
  ReceiptStatus,
  RunOutcome,
  createBookingCase,
  type BookingCase,
} from "../../src/domain/index.js";
import type { SubmitPermit } from "../../src/orchestration/index.js";
import { reviewSummaryEvidenceHash } from "../../src/orchestration/index.js";
import { FakeInteractionProvider } from "../../src/interaction/index.js";
import {
  ProductionNoSlotsError,
  ProductionRunCoordinator,
  ProductionSiteActionRequiredError,
  type ProductionRunCoordinatorDependencies,
  type ProductionRunSession,
} from "../../src/app/production-runner.js";
import { productionNavigationErrorKind } from "../../src/app/default-live-site.js";

const NOW = new Date("2026-07-20T12:00:00.000Z");
const BASELINE_AT = "2026-07-20T12:00:01.000Z";
const BASELINE_HASH = `sha256:${"a".repeat(64)}`;
const RUN_ID = "run-current";
const WORKER_ID = "worker-current";
const ATTEMPT_ID = "attempt-current";
const NEXT_RUN_ID = "run-next";

function bookingCase(
  intent: AppointmentIntent,
  locator: string | null = null,
): BookingCase {
  return createBookingCase({
    caseId: "private-case-id",
    documentType: "NIE",
    documentNumber: "PRIVATE-DOCUMENT-123",
    fullName: "PRIVATE PERSON",
    nationality: "PRIVATE NATIONALITY",
    phone: "+34-PRIVATE-PHONE",
    email: "private-person@example.invalid",
    provincePreference: "ASTURIAS",
    procedure: "POLICÍA – TOMA DE HUELLAS",
    acceptableOffices: ["OVIEDO"],
    acceptableDates: ["2026-08-01"],
    acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
    appointmentIntent: intent,
    existingAppointmentLocator: locator,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: NOW.toISOString(),
  });
}

function candidate(locator = "PRIVATE-LOCATOR"): AppointmentCandidate {
  return {
    locator,
    documentType: "NIE",
    documentNumber: "PRIVATE-DOCUMENT-123",
    procedure: "POLICÍA – TOMA DE HUELLAS",
    office: "OVIEDO",
    date: "2026-08-01",
    time: "09:30",
  };
}

function fakeSession(
  events: string[],
  options: { closeError?: Error } = {},
): ProductionRunSession {
  return {
    binding: { caseId: "private-case-id", runId: RUN_ID },
    page: vi.fn(async () => ({}) as never),
    close: vi.fn(async () => {
      events.push("context.close");
      if (options.closeError) throw options.closeError;
    }),
  };
}

function permitFrom(
  input: Parameters<
    ProductionRunCoordinatorDependencies["coordination"]["issueSubmitPermit"]
  >[0],
): SubmitPermit {
  return {
    permitId: "permit-id",
    token: "fixture-permit",
    caseId: input.fence.bookingCaseId,
    runId: input.fence.runId,
    workerId: input.fence.workerId,
    leaseVersion: input.fence.leaseVersion,
    attemptId: input.attemptId,
    baselineHash: input.baselineHash,
    reviewSummaryHash: input.reviewSummaryHash,
    checkpoint: structuredClone(input.checkpoint),
    issuedAt: input.issuedAt,
  };
}

function dependencies(
  record: BookingCase,
  overrides: Partial<ProductionRunCoordinatorDependencies> = {},
): ProductionRunCoordinatorDependencies & {
  readonly events: string[];
  readonly externalSubmit: ReturnType<typeof vi.fn>;
} {
  const events: string[] = [];
  const externalSubmit = vi.fn(async () => {
    events.push("external-submit");
    return "submitted";
  });
  const session = fakeSession(events);
  const coordination: ProductionRunCoordinatorDependencies["coordination"] = {
    recordAuthoritativeEmptyBaseline: vi.fn(async () => {
      events.push("baseline.persist");
      return { baselineHash: BASELINE_HASH, checkedAt: BASELINE_AT };
    }),
    issueSubmitPermit: vi.fn(async (input) => {
      events.push("permit.issue");
      return permitFrom(input);
    }),
    consumeSubmitPermit: vi.fn(async () => {
      events.push("permit.consume");
    }),
    markSubmitUncertain: vi.fn(async () => {
      events.push("submit.uncertain");
    }),
    commitConfirmation: vi.fn(async () => {
      events.push("confirmation.commit");
    }),
    commitRecoveredExisting: vi.fn(async (input) => {
      events.push("recovery.persist");
      const recovered = input.candidates[0]!;
      return {
        kind: "CONFIRMED" as const,
        confirmation: {
          confirmationId: recovered.locator,
          source: ConfirmationSource.RECOVERED_EXISTING,
          confirmedAt: input.checkedAt,
          appointmentAt: null,
          procedure: recovered.procedure,
          office: recovered.office,
          appointmentDate: recovered.date,
          appointmentTime: recovered.time,
        },
      };
    }),
  };
  const base: ProductionRunCoordinatorDependencies = {
    liveInputGate: {
      prepare: vi.fn(async () => {
        events.push("gate");
        return { outcome: null, bookingCase: structuredClone(record) };
      }),
    },
    interactionProvider: {
      kind: "PRODUCTION",
      wait: vi.fn(async () => "COMPLETED" as const),
    },
    leases: {
      acquire: vi.fn(async (input) => {
        events.push("lease.acquire");
        return {
          bookingCaseId: record.caseId,
          runId: RUN_ID,
          workerId: input.workerId,
          leaseVersion: 1,
          acquiredAt: NOW.getTime(),
          heartbeatAt: NOW.getTime(),
          expiresAt: NOW.getTime() + 60_000,
        };
      }),
      release: vi.fn(async () => {
        events.push("lease.release");
      }),
    },
    initializeRun: vi.fn(async () => {
      events.push("run.initialize");
    }),
    createFreshContext: vi.fn(async () => {
      events.push("context.create");
      return session;
    }),
    authoritativeLookup: vi.fn(async () => {
      events.push("baseline.lookup");
      return { checkedAt: BASELINE_AT, candidates: [] };
    }),
    baselineGuard: new BaselineGuard(),
    coordination,
    createAdapter: vi.fn(() => ({
      run: vi.fn(async () => ({
        outcome: RunOutcome.RETRY_SCHEDULED,
        finalState: PageState.NO_SLOTS,
        transitions: 0,
        lastMarker: null,
      })),
    })),
    receiptInputFor: vi.fn(async () => ({
      caseId: record.caseId,
      locator: "PRIVATE-LOCATOR",
      receiptStatus: ReceiptStatus.PENDING,
    })),
    receiptRecoveryTask: {
      run: vi.fn(async () => {
        events.push("receipt.run");
        return { status: ReceiptStatus.SAVED, alreadyComplete: false };
      }),
    },
    retryScheduler: {
      scheduleNoSlots: vi.fn(async () => {
        events.push("retry.schedule");
        return {
          caseId: record.caseId,
          target: record.provincePreference,
          runId: NEXT_RUN_ID,
          nextRunAt: "2026-07-20T12:05:00.000Z",
          reason: "NO_SLOTS" as const,
        };
      }),
    },
    runIdFactory: () => RUN_ID,
    workerIdFactory: () => WORKER_ID,
    attemptIdFactory: () => ATTEMPT_ID,
    clock: () => new Date(NOW),
    leaseTtlMs: 60_000,
    adapterLimits: { maxTransitions: 20 },
  };
  return Object.assign(base, overrides, { events, externalSubmit });
}

describe("ProductionRunCoordinator", () => {
  it("maps rejected-request navigation to the durable BLOCKED category", () => {
    expect(productionNavigationErrorKind("BLOCKED")).toBe(ErrorKind.BLOCKED);
    expect(productionNavigationErrorKind("PROXY_TRANSPORT_ERROR"))
      .toBe(ErrorKind.PROXY_TRANSPORT_ERROR);
    expect(productionNavigationErrorKind("NETWORK_TIMEOUT"))
      .toBe(ErrorKind.NETWORK_ERROR);
  });

  it("persists the exact blocked-page category from pre-adapter navigation", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const transitionSiteActionRequired = vi.fn(async () => undefined);
    const deps = dependencies(record, {
      createFreshContext: vi.fn(async () => {
        throw new ProductionSiteActionRequiredError(
          true,
          false,
          ErrorKind.BLOCKED,
        );
      }),
      transitionSiteActionRequired,
    });

    await expect(new ProductionRunCoordinator(deps).run({})).resolves.toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "SITE_ACTION_REQUIRED",
    });
    expect(transitionSiteActionRequired).toHaveBeenCalledWith(
      expect.objectContaining({ errorKind: ErrorKind.BLOCKED }),
    );
  });

  it("schedules NO_SLOTS found during pre-baseline navigation without creating an adapter", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);
    Object.assign(deps, { createFreshContext: vi.fn(async () => {
      deps.events.push("context.create", "context.close");
      throw new ProductionNoSlotsError(true, true);
    }) });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.RETRY_SCHEDULED,
      reason: "NO_SLOTS",
      nextRunId: NEXT_RUN_ID,
      submitted: false,
      finalSubmitCount: 0,
      cleanup: { contextClosed: true, leaseReleased: true },
    });
    expect(deps.retryScheduler.scheduleNoSlots).toHaveBeenCalledOnce();
    expect(deps.authoritativeLookup).not.toHaveBeenCalled();
    expect(deps.createAdapter).not.toHaveBeenCalled();
  });

  it("rejects a fake live interaction provider before lease or BrowserContext creation", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record, {
      interactionProvider: new FakeInteractionProvider("COMPLETED"),
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING,
      browserStarted: false,
      submitted: false,
      runId: null,
    });
    expect(deps.events).toEqual(["gate"]);
    expect(deps.leases.acquire).not.toHaveBeenCalled();
    expect(deps.initializeRun).not.toHaveBeenCalled();
    expect(deps.createFreshContext).not.toHaveBeenCalled();
  });

  it.each([
    RunOutcome.LIVE_INPUT_MISSING,
    RunOutcome.LIVE_INPUT_INVALID,
    RunOutcome.LIVE_INTERACTION_PROVIDER_MISSING,
  ])("runs LiveInputGate before any lease or browser work for %s", async (outcome) => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);
    deps.liveInputGate.prepare = vi.fn(async () => {
      deps.events.push("gate");
      return { outcome };
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome,
      browserStarted: false,
      submitted: false,
      finalSubmitCount: 0,
      runId: null,
      nextRunId: null,
    });
    expect(deps.events).toEqual(["gate"]);
    expect(deps.leases.acquire).not.toHaveBeenCalled();
    expect(deps.createFreshContext).not.toHaveBeenCalled();
    expect(deps.initializeRun).not.toHaveBeenCalled();
  });

  it("folds a sensitive gate exception into a redacted pre-browser failure", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);
    deps.liveInputGate.prepare = vi.fn(async () => {
      deps.events.push("gate");
      throw new Error(`gate exposed ${record.documentNumber}`);
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.FAILED,
      reason: "INTERNAL_ERROR",
      browserStarted: false,
      submitted: false,
      runId: null,
    });
    expect(JSON.stringify(result)).not.toContain(record.documentNumber);
    expect(deps.events).toEqual(["gate"]);
    expect(deps.leases.acquire).not.toHaveBeenCalled();
  });

  it("acquires one lease and initializes one run before creating its fresh context", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);

    await new ProductionRunCoordinator(deps).run({});

    expect(deps.events.slice(0, 5)).toEqual([
      "gate",
      "lease.acquire",
      "run.initialize",
      "context.create",
      "baseline.lookup",
    ]);
    expect(deps.liveInputGate.prepare).toHaveBeenCalledOnce();
    expect(deps.leases.acquire).toHaveBeenCalledOnce();
    expect(deps.initializeRun).toHaveBeenCalledOnce();
    expect(deps.createFreshContext).toHaveBeenCalledOnce();
    expect(deps.createFreshContext).toHaveBeenCalledWith({
      caseId: record.caseId,
      runId: RUN_ID,
    });
  });

  it("RECOVER_EXISTING validates the authoritative locator, persists confirmation, and only recovers the receipt", async () => {
    const record = bookingCase(
      AppointmentIntent.RECOVER_EXISTING,
      "PRIVATE-LOCATOR",
    );
    const deps = dependencies(record, {
      authoritativeLookup: vi.fn(async () => ({
        checkedAt: BASELINE_AT,
        candidates: [candidate()],
      })),
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.CONFIRMED,
      finalSubmitCount: 0,
      submitted: false,
      cleanup: { contextClosed: true, leaseReleased: true },
    });
    expect(deps.coordination.commitRecoveredExisting).toHaveBeenCalledOnce();
    expect(deps.coordination.commitRecoveredExisting).toHaveBeenCalledWith(
      expect.objectContaining({
        candidates: [expect.objectContaining({ locator: "PRIVATE-LOCATOR" })],
        checkedAt: BASELINE_AT,
        fence: expect.objectContaining({ workerId: WORKER_ID }),
      }),
    );
    expect(deps.receiptRecoveryTask.run).toHaveBeenCalledOnce();
    expect(deps.createAdapter).not.toHaveBeenCalled();
    expect(deps.coordination.recordAuthoritativeEmptyBaseline).not.toHaveBeenCalled();
    expect(deps.coordination.issueSubmitPermit).not.toHaveBeenCalled();
    expect(deps.externalSubmit).not.toHaveBeenCalled();
  });

  it("RECOVER_EXISTING durably records authoritative validation failure before returning", async () => {
    const record = bookingCase(
      AppointmentIntent.RECOVER_EXISTING,
      "PRIVATE-LOCATOR",
    );
    const deps = dependencies(record, {
      authoritativeLookup: vi.fn(async () => ({
        checkedAt: BASELINE_AT,
        candidates: [],
      })),
    });
    deps.coordination.commitRecoveredExisting = vi.fn(async () => {
      deps.events.push("recovery.persist-failure");
      return { kind: "ACTION_REQUIRED", reason: "LOCATOR_NOT_FOUND" } as const;
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "LOCATOR_NOT_FOUND",
      finalSubmitCount: 0,
      submitted: false,
    });
    expect(deps.coordination.commitRecoveredExisting).toHaveBeenCalledOnce();
    expect(deps.receiptRecoveryTask.run).not.toHaveBeenCalled();
    expect(deps.createAdapter).not.toHaveBeenCalled();
    expect(deps.events).toContain("recovery.persist-failure");
  });

  it("CREATE_NEW with an authoritative duplicate becomes ACTION_REQUIRED with zero submit", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record, {
      authoritativeLookup: vi.fn(async () => ({
        checkedAt: BASELINE_AT,
        candidates: [candidate("PRIVATE-DUPLICATE")],
      })),
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "DUPLICATE_EXISTS",
      finalSubmitCount: 0,
      submitted: false,
      cleanup: { contextClosed: true, leaseReleased: true },
    });
    expect(deps.coordination.recordAuthoritativeEmptyBaseline).not.toHaveBeenCalled();
    expect(deps.createAdapter).not.toHaveBeenCalled();
    expect(deps.receiptRecoveryTask.run).not.toHaveBeenCalled();
  });

  it("retains the browser session when the adapter pauses for operator action", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);
    const session = fakeSession(deps.events);
    const retainSiteActionSession = vi.fn(async () => undefined);
    Object.assign(deps, {
      createFreshContext: vi.fn(async () => {
        deps.events.push("context.create");
        return session;
      }),
      createAdapter: vi.fn(() => ({
        run: vi.fn(async () => ({
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: PageState.INTERACTION_GATE,
          transitions: 1,
          lastMarker: "verification-captured",
        })),
      })),
      retainSiteActionSession,
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "ADAPTER_ACTION_REQUIRED",
      submitted: false,
      cleanup: { contextClosed: false, leaseReleased: true },
    });
    expect(retainSiteActionSession).toHaveBeenCalledWith(session);
    expect(deps.events).not.toContain("context.close");
  });

  it("preserves a reached run-until stop so the batch does not confuse it with a retryable failure", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);
    Object.assign(deps, {
      createAdapter: vi.fn(() => ({
        run: vi.fn(async () => ({
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: PageState.REVIEW,
          transitions: 4,
          lastMarker: "review",
          reason: "RUN_UNTIL_CHECKPOINT_REACHED",
        })),
      })),
      retainSiteActionSession: vi.fn(async () => undefined),
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "RUN_UNTIL_STOP",
      finalSubmitCount: 0,
      submitted: false,
      cleanup: { contextClosed: false },
    });
  });

  it("never records a fabricated empty baseline when the authoritative result is non-empty", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const unrelated = {
      ...candidate("PRIVATE-UNRELATED"),
      documentNumber: "OTHER-DOCUMENT",
    };
    const deps = dependencies(record, {
      authoritativeLookup: vi.fn(async () => ({
        checkedAt: BASELINE_AT,
        candidates: [unrelated],
      })),
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "BASELINE_NOT_EMPTY",
      finalSubmitCount: 0,
      submitted: false,
    });
    expect(deps.coordination.recordAuthoritativeEmptyBaseline).not.toHaveBeenCalled();
    expect(deps.createAdapter).not.toHaveBeenCalled();
  });

  it("NO_SLOTS durably schedules a distinct run before closing context and releasing lease", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.RETRY_SCHEDULED,
      reason: "NO_SLOTS",
      runId: RUN_ID,
      nextRunId: NEXT_RUN_ID,
      finalSubmitCount: 0,
      submitted: false,
      cleanup: { contextClosed: true, leaseReleased: true },
    });
    expect(deps.coordination.recordAuthoritativeEmptyBaseline).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: ATTEMPT_ID,
        operation: AppointmentIntent.CREATE_NEW,
        baseline: { checkedAt: BASELINE_AT, appointments: [] },
      }),
    );
    expect(deps.retryScheduler.scheduleNoSlots).toHaveBeenCalledWith({
      caseId: record.caseId,
      target: record.provincePreference,
      consecutiveNoSlots: 0,
      currentRunId: RUN_ID,
      workerId: WORKER_ID,
      fence: {
        bookingCaseId: record.caseId,
        runId: RUN_ID,
        workerId: WORKER_ID,
        leaseVersion: 1,
      },
    });
    expect(deps.events.indexOf("retry.schedule")).toBeLessThan(
      deps.events.indexOf("context.close"),
    );
    expect(deps.events.indexOf("context.close")).toBeLessThan(
      deps.events.indexOf("lease.release"),
    );
    expect(deps.externalSubmit).not.toHaveBeenCalled();
  });

  it("CREATE_NEW wires the real baseline record into a review-time Permit and submits exactly once", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);
    Object.assign(deps, { createAdapter: vi.fn(({ finalSubmitDispatcher }) => ({
      run: vi.fn(async () => {
        const checkpoint = {
          state: PageState.REVIEW,
          handlerId: "review",
          marker: "review-verified",
          fingerprint: `sha256:${"b".repeat(64)}`,
          transition: 8,
        };
        const reviewSummary = {
          applicantHash: appointmentApplicantHash(record),
          procedure: record.procedure,
          office: "OVIEDO",
          date: "2026-08-01",
          time: "09:30",
        };
        const reviewSummaryHash = reviewSummaryEvidenceHash(reviewSummary);
        await finalSubmitDispatcher.prepareReview!({
          checkpoint,
          reviewSummary,
          reviewSummaryHash,
        });
        await finalSubmitDispatcher.dispatch({
          bookingCaseId: record.caseId,
          operation: AppointmentIntent.CREATE_NEW,
          perform: deps.externalSubmit,
        });
        await finalSubmitDispatcher.commitConfirmation!({
          confirmation: {
            locator: "PRIVATE-CREATED-LOCATOR",
            procedure: record.procedure,
            office: "OVIEDO",
            date: "2026-08-01",
            time: "09:30",
            source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
            confirmedAt: "2026-07-20T12:00:03.000Z",
          },
          proof: {
            baselineHash: BASELINE_HASH,
            decision: {
              kind: "CONFIRMED",
              locator: "PRIVATE-CREATED-LOCATOR",
              candidate: candidate("PRIVATE-CREATED-LOCATOR"),
              finalSubmitCount: 0,
            },
          },
        });
        return {
          outcome: RunOutcome.CONFIRMED,
          finalState: PageState.RECEIPT,
          transitions: 10,
          lastMarker: "confirmation",
        };
      }),
    })) });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.CONFIRMED,
      finalSubmitCount: 1,
      submitted: true,
      cleanup: { contextClosed: true, leaseReleased: true },
    });
    expect(deps.externalSubmit).toHaveBeenCalledOnce();
    expect(deps.coordination.issueSubmitPermit).toHaveBeenCalledOnce();
    expect(deps.coordination.issueSubmitPermit).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: ATTEMPT_ID,
        baselineHash: BASELINE_HASH,
      }),
    );
    expect(deps.coordination.consumeSubmitPermit).toHaveBeenCalledOnce();
    expect(deps.coordination.commitConfirmation).toHaveBeenCalledOnce();
    expect(deps.receiptRecoveryTask.run).toHaveBeenCalledOnce();
    expect(deps.events.indexOf("confirmation.commit")).toBeLessThan(
      deps.events.indexOf("receipt.run"),
    );

    const serialized = JSON.stringify(result);
    for (const secret of [
      record.caseId,
      record.documentNumber,
      record.fullName,
      record.phone,
      record.email,
      "PRIVATE-CREATED-LOCATOR",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("keeps the current success page when receipt persistence still fails after submit", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const retainSiteActionSession = vi.fn(async () => undefined);
    const transitionSiteActionRequired = vi.fn(async () => undefined);
    const deps = dependencies(record, {
      retainSiteActionSession,
      transitionSiteActionRequired,
      receiptRecoveryTask: {
        run: vi.fn(async () => ({
          status: ReceiptStatus.RETRY_REQUIRED,
          alreadyComplete: false,
        })),
      },
    });
    Object.assign(deps, { createAdapter: vi.fn(({ finalSubmitDispatcher }) => ({
      run: vi.fn(async () => {
        const checkpoint = {
          state: PageState.REVIEW,
          handlerId: "review",
          marker: "review-verified",
          fingerprint: `sha256:${"d".repeat(64)}`,
          transition: 8,
        };
        const reviewSummary = {
          applicantHash: appointmentApplicantHash(record),
          procedure: record.procedure,
          office: "OVIEDO",
          date: "2026-08-01",
          time: "09:30",
        };
        await finalSubmitDispatcher.prepareReview!({
          checkpoint,
          reviewSummary,
          reviewSummaryHash: reviewSummaryEvidenceHash(reviewSummary),
        });
        await finalSubmitDispatcher.dispatch({
          bookingCaseId: record.caseId,
          operation: AppointmentIntent.CREATE_NEW,
          perform: deps.externalSubmit,
        });
        await finalSubmitDispatcher.commitConfirmation!({
          confirmation: {
            locator: "PRIVATE-CREATED-LOCATOR",
            procedure: record.procedure,
            office: "OVIEDO",
            date: "2026-08-01",
            time: "09:30",
            source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
            confirmedAt: "2026-07-20T12:00:03.000Z",
          },
          proof: {
            baselineHash: BASELINE_HASH,
            decision: {
              kind: "CONFIRMED",
              locator: "PRIVATE-CREATED-LOCATOR",
              candidate: candidate("PRIVATE-CREATED-LOCATOR"),
              finalSubmitCount: 0,
            },
          },
        });
        return {
          outcome: RunOutcome.CONFIRMED,
          finalState: PageState.RECEIPT,
          transitions: 10,
          lastMarker: "confirmation",
        };
      }),
    })) });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "RECEIPT_SAVE_FAILED",
      finalSubmitCount: 1,
      submitted: true,
      cleanup: { contextClosed: false, leaseReleased: true },
    });
    expect(deps.externalSubmit).toHaveBeenCalledOnce();
    expect(deps.coordination.commitConfirmation).toHaveBeenCalledOnce();
    expect(deps.receiptRecoveryTask.run).toHaveBeenCalledOnce();
    expect(deps.authoritativeLookup).toHaveBeenCalledOnce();
    expect(deps.retryScheduler.scheduleNoSlots).not.toHaveBeenCalled();
    expect(transitionSiteActionRequired).not.toHaveBeenCalled();
    expect(retainSiteActionSession).toHaveBeenCalledOnce();
  });

  it("a non-confirmed case with one prior submit stops before opening the browser or consulting appointments", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    record.status = BookingCaseStatus.RECONCILIATION_REQUIRED;
    record.submission = {
      count: 1,
      dispatchedAt: "2026-07-20T11:55:00.000Z",
      dispatchedByRunId: "run-previous",
    };
    const deps = dependencies(record);
    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "CONFIRMATION_PARSE_FAILED",
      finalSubmitCount: 0,
      submitted: false,
      browserStarted: false,
      cleanup: { contextClosed: false, leaseReleased: false },
    });
    expect(deps.leases.acquire).not.toHaveBeenCalled();
    expect(deps.createFreshContext).not.toHaveBeenCalled();
    expect(deps.authoritativeLookup).not.toHaveBeenCalled();
    expect(deps.coordination.recordAuthoritativeEmptyBaseline).not.toHaveBeenCalled();
    expect(deps.coordination.issueSubmitPermit).not.toHaveBeenCalled();
    expect(deps.createAdapter).not.toHaveBeenCalled();
    expect(deps.externalSubmit).not.toHaveBeenCalled();
  });

  it("a submit that returns without a persisted confirmation stops on the current page without consulting appointments", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);
    let adapterCreations = 0;
    const retainSiteActionSession = vi.fn(async () => undefined);
    Object.assign(deps, {
      createAdapter: vi.fn(({ finalSubmitDispatcher }) => {
        adapterCreations += 1;
        return {
          run: vi.fn(async () => {
            const checkpoint = {
              state: PageState.REVIEW,
              handlerId: "review",
              marker: "review-verified",
              fingerprint: `sha256:${"b".repeat(64)}`,
              transition: 8,
            };
            const reviewSummary = {
              applicantHash: appointmentApplicantHash(record),
              procedure: record.procedure,
              office: "OVIEDO",
              date: "2026-08-01",
              time: "09:30",
            };
            await finalSubmitDispatcher.prepareReview!({
              checkpoint,
              reviewSummary,
              reviewSummaryHash: reviewSummaryEvidenceHash(reviewSummary),
            });
            await finalSubmitDispatcher.dispatch({
              bookingCaseId: record.caseId,
              operation: AppointmentIntent.CREATE_NEW,
              perform: deps.externalSubmit,
            });
            return {
              outcome: RunOutcome.UNKNOWN_COMMIT_RESULT,
              finalState: PageState.SUBMITTING,
              transitions: 9,
              lastMarker: "submit-returned",
            };
          }),
        };
      }),
      retainSiteActionSession,
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "CONFIRMATION_PARSE_FAILED",
      finalSubmitCount: 1,
      submitted: true,
      cleanup: { contextClosed: false, leaseReleased: true },
    });
    expect(adapterCreations).toBe(1);
    expect(deps.externalSubmit).toHaveBeenCalledOnce();
    expect(deps.coordination.issueSubmitPermit).toHaveBeenCalledOnce();
    expect(retainSiteActionSession).toHaveBeenCalledOnce();
  });

  it("reports confirmation parsing failure in place when the success page cannot be read after submit", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    let generatedAttempts = 0;
    const deps = dependencies(record, {
      attemptIdFactory: () => {
        generatedAttempts += 1;
        return `attempt-${generatedAttempts}`;
      },
    });
    const retainSiteActionSession = vi.fn(async () => undefined);
    Object.assign(deps, {
      createAdapter: vi.fn(({ finalSubmitDispatcher }) => ({
        run: vi.fn(async () => {
          const checkpoint = {
            state: PageState.REVIEW,
            handlerId: "review",
            marker: "review-verified",
            fingerprint: `sha256:${"c".repeat(64)}`,
            transition: 8,
          };
          const reviewSummary = {
            applicantHash: appointmentApplicantHash(record),
            procedure: record.procedure,
            office: "OVIEDO",
            date: "2026-08-01",
            time: "09:30",
          };
          await finalSubmitDispatcher.prepareReview!({
            checkpoint,
            reviewSummary,
            reviewSummaryHash: reviewSummaryEvidenceHash(reviewSummary),
          });
          await finalSubmitDispatcher.dispatch({
            bookingCaseId: record.caseId,
            operation: AppointmentIntent.CREATE_NEW,
            perform: deps.externalSubmit,
          });
          throw new Error("confirmation locator was not found in the success page");
        }),
      })),
      retainSiteActionSession,
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "CONFIRMATION_PARSE_FAILED",
      finalSubmitCount: 1,
      submitted: true,
      cleanup: { contextClosed: false, leaseReleased: true },
    });
    expect(generatedAttempts).toBe(1);
    expect(deps.externalSubmit).toHaveBeenCalledOnce();
    expect(retainSiteActionSession).toHaveBeenCalledOnce();
  });

  it("after an already-persisted confirmation it runs only the independent ReceiptRecoveryTask", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    record.status = BookingCaseStatus.CONFIRMED;
    record.confirmation = {
      confirmationId: "PRIVATE-CONFIRMATION",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T11:59:00.000Z",
      appointmentAt: null,
    };
    record.receipt = {
      status: ReceiptStatus.PENDING,
      receiptRef: null,
      updatedAt: "2026-07-20T11:59:00.000Z",
    };
    const deps = dependencies(record);

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.CONFIRMED,
      browserStarted: false,
      finalSubmitCount: 0,
      submitted: false,
    });
    expect(deps.receiptRecoveryTask.run).toHaveBeenCalledWith({
      caseId: record.caseId,
      locator: "PRIVATE-CONFIRMATION",
      receiptStatus: ReceiptStatus.PENDING,
    });
    expect(deps.leases.acquire).not.toHaveBeenCalled();
    expect(deps.initializeRun).not.toHaveBeenCalled();
    expect(deps.leases.release).not.toHaveBeenCalled();
    expect(deps.createFreshContext).not.toHaveBeenCalled();
    expect(deps.authoritativeLookup).not.toHaveBeenCalled();
    expect(deps.createAdapter).not.toHaveBeenCalled();
  });

  it("reports receipt persistence failure for an already-confirmed case without opening or retaining a browser", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    record.status = BookingCaseStatus.CONFIRMED;
    record.confirmation = {
      confirmationId: "PRIVATE-CONFIRMATION",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T11:59:00.000Z",
      appointmentAt: null,
    };
    record.receipt = {
      status: ReceiptStatus.RETRY_REQUIRED,
      receiptRef: null,
      updatedAt: "2026-07-20T11:59:00.000Z",
    };
    const retainSiteActionSession = vi.fn(async () => undefined);
    const deps = dependencies(record, {
      retainSiteActionSession,
      receiptRecoveryTask: {
        run: vi.fn(async () => ({
          status: ReceiptStatus.RETRY_REQUIRED,
          alreadyComplete: false,
        })),
      },
    });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(result).toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "RECEIPT_SAVE_FAILED",
      browserStarted: false,
      finalSubmitCount: 0,
      submitted: false,
      cleanup: { contextClosed: false, leaseReleased: false },
    });
    expect(deps.receiptRecoveryTask.run).toHaveBeenCalledOnce();
    expect(deps.leases.acquire).not.toHaveBeenCalled();
    expect(deps.createFreshContext).not.toHaveBeenCalled();
    expect(deps.authoritativeLookup).not.toHaveBeenCalled();
    expect(deps.createAdapter).not.toHaveBeenCalled();
    expect(deps.externalSubmit).not.toHaveBeenCalled();
    expect(retainSiteActionSession).not.toHaveBeenCalled();
  });

  it("attempts lease release even when context close fails and reports only a redacted failure", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const deps = dependencies(record);
    const broken = fakeSession(
      deps.events,
      { closeError: new Error(`close exposed ${record.documentNumber}`) },
    );
    Object.assign(deps, { createFreshContext: vi.fn(async () => broken) });

    const result = await new ProductionRunCoordinator(deps).run({});

    expect(deps.leases.release).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      outcome: RunOutcome.FAILED,
      reason: "CLEANUP_FAILED",
      cleanup: { contextClosed: false, leaseReleased: true },
    });
    expect(JSON.stringify(result)).not.toContain(record.documentNumber);
  });
});
