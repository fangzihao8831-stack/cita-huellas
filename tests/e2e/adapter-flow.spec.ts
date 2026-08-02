import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, test, type BrowserContext } from "@playwright/test";
import { errors as playwrightErrors } from "playwright";

import {
  TomaDeHuellasAdapter,
  createDomConfirmationProvider,
  createDomReviewSummaryProvider,
  type AdapterDurabilityRuntime,
} from "../../src/adapters/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  PageState,
  RunOutcome,
  createAuthorizationRecord,
  createBookingCase,
  createBookingRun,
} from "../../src/domain/index.js";
import { SqliteLeaseRepository } from "../../src/lease/index.js";
import type {
  InteractionCheckpointState,
  PersistedInteractionCheckpoint,
} from "../../src/interaction/index.js";
import {
  createTomaDeHuellasHandlers,
  findSemanticControl,
  selectAnyOfficeOrRandomUsableOption,
  selectOptionBySemanticTarget,
  waitForPreferredSemanticControl,
} from "../../src/handlers/index.js";
import {
  BrowserActionSequence,
  ReservedSingleSubmitDispatcher,
  createFreshRunContext,
  type BrowserActionKind,
  type FinalSubmitCommand,
  type FinalSubmitDispatcher,
} from "../../src/runtime/index.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../../src/storage/index.js";
import { SubmitCoordinator } from "../../src/orchestration/index.js";
import {
  CommitReconciler,
  appointmentApplicantHash,
  sanitizeBaseline,
  type AppointmentCandidate,
} from "../../src/booking/index.js";
import {
  applicantReference,
  intentFingerprint,
} from "../../src/security/index.js";
import { SqliteCheckpointStore } from "../../src/workflow/index.js";
import { CapabilityExtractor } from "../../src/recognition/index.js";
import { sanitizedPageFingerprint } from "../../src/privacy/index.js";

const fixtureRoot = resolve(process.cwd(), "fixtures");

async function serveFixtures(context: BrowserContext): Promise<void> {
  await context.route("http://fixture.local/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\//, "");
    try {
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: await readFile(resolve(fixtureRoot, path)),
      });
    } catch {
      await route.fulfill({ status: 404, body: "fixture not found" });
    }
  });
}

function bookingCase(caseId: string, intent = AppointmentIntent.CREATE_NEW) {
  const value = createBookingCase({
    caseId,
    documentType: "NIE",
    documentNumber: "TEST-DOCUMENT",
    fullName: "TEST PERSON",
    nationality: "ES",
    phone: "000000000",
    email: "person@example.test",
    provincePreference: "ASTURIAS",
    procedure: "POLICÍA – TOMA DE HUELLAS",
    acceptableOffices: ["TEST-OFFICE"],
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: intent,
    existingAppointmentLocator: intent === AppointmentIntent.RECOVER_EXISTING
      ? "EXISTING-TEST"
      : null,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  });
  value.authorizationRecord = createAuthorizationRecord({
      schemaVersion: "1",
      authorizationId: `auth-${caseId}`,
      bookingCaseId: caseId,
      applicantRef: applicantReference(value),
      operation: intent,
      intentFingerprint: intentFingerprint(value),
      allowWebsiteNavigation: true,
      allowFinalSubmit: intent === AppointmentIntent.CREATE_NEW,
      issuedAt: "2026-07-20T10:00:00.000Z",
      expiresAt: "2026-07-21T10:00:00.000Z",
      revokedAt: null,
    });
  return value;
}

test("adapter classifies a 403 reached after OPTIONS before postcondition handling", async ({
  browser,
}) => {
  const record = bookingCase("case-post-options-403");
  const runId = "run-post-options-403";
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId,
  });
  const page = await session.page();
  let mainStatus: number | null = null;
  let capturedStatus: number | null = null;
  page.on("response", (response) => {
    if (
      response.request().resourceType() === "document" &&
      response.frame() === page.mainFrame()
    ) mainStatus = response.status();
  });
  await page.route("http://fixture.local/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/options") {
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!doctype html><html><body><main>
          <h1>CITA PREVIA EXTRANJERÍA</h1><h2>Opciones</h2>
          <a role="button" href="/blocked">Solicitar cita</a>
        </main></body></html>`,
      });
      return;
    }
    await route.fulfill({
      status: 403,
      contentType: "text/html",
      body: "<!doctype html><html><body><h1>Request Rejected</h1></body></html>",
    });
  });
  await page.goto("http://fixture.local/options");
  const dispatcher: FinalSubmitDispatcher = {
    binding: { caseId: record.caseId, runId },
    dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
      throw new Error("submit not expected");
    },
  };
  const durability: AdapterDurabilityRuntime = {
    now: () => Date.parse("2026-07-25T10:00:00.000Z"),
    heartbeat: async () => undefined,
    checkpoint: async () => undefined,
    captureErrorEvidence: async () =>
      mainStatus === 403 ? { httpStatus: 403 } : null,
    transitionError: async (evidence) => {
      capturedStatus = evidence.httpStatus ?? null;
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        finalState: PageState.SITE_ERROR,
        transitions: 1,
        lastMarker: null,
        reason: "SITE_ERROR_EVIDENCE",
      };
    },
  };
  try {
    await expect(new TomaDeHuellasAdapter({
      session,
      bookingCase: record,
      finalSubmitDispatcher: dispatcher,
      durability,
    }).run({ maxTransitions: 3 })).resolves.toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      finalState: PageState.SITE_ERROR,
    });
    expect(capturedStatus).toBe(403);
  } finally {
    await session.close();
  }
});

test("identity handler accepts the live form's uppercase name canonicalization", async ({
  browser,
}) => {
  const record = {
    ...bookingCase("case-uppercase-identity"),
    fullName: "Test Person",
  };
  const runId = "run-uppercase-identity";
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId,
  });
  const page = await session.page();
  try {
    await page.setContent(`<!doctype html><html><body><main>
      <label for="txtIdCitado">NIE</label><input id="txtIdCitado" name="txtIdCitado">
      <label for="txtDesCitado">Nombre y apellidos</label>
      <input id="txtDesCitado" name="txtDesCitado" oninput="this.value=this.value.toUpperCase()">
      <input id="btnEnviar" type="button" value="Aceptar" onclick="document.body.dataset.submitted='true'">
    </main></body></html>`);
    const capabilities = await new CapabilityExtractor().extract(page);
    const context = {
      state: PageState.IDENTITY,
      capabilities,
      procedure: record.procedure,
    };
    const handler = createTomaDeHuellasHandlers({
      page,
      bookingCase: record,
      runId,
      selectedSlot: { remember: () => undefined },
      finalSubmitDispatcher: {
        binding: { caseId: record.caseId, runId },
        dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
          throw new Error("submit must not be reached");
        },
      },
    }).find(({ id }) => id === "toma-de-huellas:identity");
    if (!handler) throw new Error("identity handler missing");

    await expect(handler.verifyPrecondition(context)).resolves.toBe(true);
    await expect(handler.execute(context)).resolves.toEqual({
      changed: true,
      marker: "identity-entered",
    });
    await expect(page.locator("#txtDesCitado")).toHaveValue("TEST PERSON");
    await expect(page.locator("body")).toHaveAttribute("data-submitted", "true");
  } finally {
    await session.close();
  }
});

test("adapter diagnoses a proxy that stops responding after OPTIONS", async ({
  browser,
}) => {
  const record = bookingCase("case-post-options-proxy-timeout");
  const runId = "run-post-options-proxy-timeout";
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId,
  });
  const page = await session.page();
  await page.setContent("<main><p>Complete el CAPTCHA</p></main>");
  let capturedProxyCode: string | null = null;
  let diagnosticCalls = 0;
  const durability: AdapterDurabilityRuntime = {
    now: () => Date.parse("2026-07-25T10:00:00.000Z"),
    heartbeat: async () => undefined,
    checkpoint: async () => undefined,
    captureErrorEvidence: async () => null,
    transitionError: async (evidence) => {
      capturedProxyCode = evidence.proxyErrorCode ?? null;
      return {
        outcome: RunOutcome.ACTION_REQUIRED,
        finalState: PageState.SITE_ERROR,
        transitions: 1,
        lastMarker: null,
        reason: "PROXY_TIMEOUT_EVIDENCE",
      };
    },
  };
  try {
    await expect(new TomaDeHuellasAdapter({
      session,
      bookingCase: record,
      finalSubmitDispatcher: {
        binding: { caseId: record.caseId, runId },
        dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
          throw new Error("submit not expected");
        },
      },
      durability,
      verification: async () => {
        throw new playwrightErrors.TimeoutError("fixture browser timeout");
      },
      proxyResponsivenessCheck: async () => {
        diagnosticCalls += 1;
        return false;
      },
    }).run({ maxTransitions: 2 })).resolves.toMatchObject({
      outcome: RunOutcome.ACTION_REQUIRED,
      reason: "PROXY_TIMEOUT_EVIDENCE",
    });
    expect(diagnosticCalls).toBe(1);
    expect(capturedProxyCode).toBe("PROXY_HANDSHAKE_FAILED");
  } finally {
    await session.close();
  }
});

test("adapter drives the sanitized Asturias flow and fences final submit once", async ({
  browser,
}) => {
  const baseEpoch = Date.parse("2026-07-20T10:00:00.000Z");
  const databasePath = join(
    await mkdtemp(join(tmpdir(), "cita-adapter-e2e-")),
    "state.sqlite",
  );
  const key = randomBytes(32);
  const leases = new SqliteLeaseRepository(databasePath);
  const lease = await leases.acquire({
    bookingCaseId: "case-adapter",
    runId: "run-adapter",
    workerId: "worker-adapter",
    now: baseEpoch,
    ttlMs: 600_000,
  });
  const record = bookingCase("case-adapter");
  const repository = new SqliteBookingCaseRepository(databasePath, key);
  const runs = new SqliteBookingRunRepository(databasePath, key);
  const checkpoints = new SqliteCheckpointStore(databasePath);
  const coordinator = new SubmitCoordinator(runs);
  await repository.insert(record, lease, baseEpoch + 1);
  await runs.insert(
    createBookingRun(lease.runId, record.caseId, "2026-07-20T10:00:00.000Z"),
    lease,
    baseEpoch + 2,
  );
  const baselineRecord = await coordinator.recordAuthoritativeEmptyBaseline({
    fence: lease,
    attemptId: "attempt-adapter",
    operation: AppointmentIntent.CREATE_NEW,
    baseline: sanitizeBaseline([], "2026-07-20T10:00:01.000Z"),
    now: baseEpoch + 3,
  });
  const baselineHash = baselineRecord.baselineHash;

  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: lease.runId,
  });
  await serveFixtures(session.browserContext);
  const page = await session.page();
  let externalSubmitRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/asturias/10-confirmed.html") {
      externalSubmitRequests += 1;
    }
  });
  await page.goto("http://fixture.local/asturias/01-province.html");

  const dispatcher = new ReservedSingleSubmitDispatcher({
    coordination: coordinator,
    binding: { caseId: record.caseId, runId: lease.runId },
    permitFactory: (context) => coordinator.issueSubmitPermit({
      fence: lease,
      attemptId: "attempt-adapter",
      baselineHash,
      reviewSummaryHash: context.reviewSummaryHash,
      reviewSummary: context.reviewSummary,
      checkpoint: context.checkpoint,
      issuedAt: "2026-07-20T10:01:00.000Z",
      now: baseEpoch + 60_000,
    }),
    clock: () => ({
      epochMs: Date.parse("2026-07-20T10:01:03.000Z"),
      iso: "2026-07-20T10:01:01.000Z",
    }),
  });
  let runtimeNow = baseEpoch + 10;
  const actionDelays: number[] = [];
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: dispatcher,
    actionDelayMs: 1_000,
    actionSleep: async (_page, milliseconds) => {
      actionDelays.push(milliseconds);
    },
    durability: {
      now: () => runtimeNow,
      heartbeat: async () => {
        runtimeNow += 1;
        await leases.heartbeat({ ...lease, now: runtimeNow, ttlMs: 600_000 });
      },
      checkpoint: async (checkpoint) => {
        runtimeNow += 1;
        await checkpoints.save(lease, checkpoint, runtimeNow);
      },
      captureErrorEvidence: async () => null,
      transitionError: async () => ({
        outcome: RunOutcome.VALIDATION_ERROR,
        finalState: PageState.SITE_ERROR,
        transitions: 0,
        lastMarker: null,
      }),
    },
    reviewSummaryProvider: async () => ({
      applicantHash: appointmentApplicantHash(record),
      procedure: record.procedure,
      office: "TEST-OFFICE",
      date: "2026-08-01",
      time: "09:30",
    }),
    confirmationProvider: async () => {
      const candidate: AppointmentCandidate = {
        locator: "TEST-LOCATOR",
        documentType: record.documentType,
        documentNumber: record.documentNumber,
        procedure: record.procedure,
        office: "TEST-OFFICE",
        date: "2026-08-01",
        time: "09:30",
      };
      const decision = new CommitReconciler().reconcile({
        bookingCase: (await repository.get(record.caseId))!,
        baseline: sanitizeBaseline([], "2026-07-20T10:00:01.000Z"),
        current: [candidate],
        queryAuthoritative: true,
        originalSlotStillValid: false,
      });
      if (decision.kind !== "CONFIRMED") throw new Error("expected unique confirmation");
      return {
        confirmation: {
          locator: candidate.locator,
          procedure: candidate.procedure,
          office: candidate.office,
          date: candidate.date,
          time: candidate.time,
          source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
          confirmedAt: "2026-07-20T10:01:02.000Z",
        },
        proof: { baselineHash, decision },
      };
    },
  });

  const result = await adapter.run({ maxTransitions: 20 });

  expect(result).toMatchObject({
    outcome: "CONFIRMED",
    finalState: "RECEIPT",
  });
  expect(actionDelays.length).toBeGreaterThanOrEqual(8);
  expect(new Set(actionDelays)).toEqual(new Set([1_000]));
  expect(externalSubmitRequests).toBe(1);
  expect((await repository.get(record.caseId))?.submission).toMatchObject({
    count: 1,
    dispatchedByRunId: "run-adapter",
  });
  expect(await repository.get(record.caseId)).toMatchObject({
    status: BookingCaseStatus.CONFIRMED,
    receipt: { status: "PENDING" },
  });
  expect(await runs.get(lease.runId)).toMatchObject({
    status: "FINISHED",
    receiptStatus: "PENDING",
  });
  expect(session.selectedSlot).toBe("selected-in-this-run");
  await session.close();
  checkpoints.close();
  runs.close();
  repository.close();
  leases.close();
});

test("handler workflow randomly selects a concrete second-layer office, fills contact fields, and advances", async ({
  browser,
}) => {
  const record = bookingCase("case-random-office-contact");
  record.acceptableOffices = [];
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-random-office-contact",
  });
  await serveFixtures(session.browserContext);
  await session.browserContext.route(
    "http://fixture.local/asturias/06-office.html",
    async (route) => route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><html lang="es"><body><main>
        <h1>CITA PREVIA EXTRANJERÃA</h1>
        <form action="/asturias/07-contact.html">
          <span>Seleccionar una oficina</span>
          <select id="idSede" name="idSede">
            <option value="">Seleccione</option>
            <option value="OFFICE-A">Office A</option>
            <option value="OFFICE-B">Office B</option>
            <option value="OFFICE-C">Office C</option>
          </select>
          <input id="btnSiguiente" type="button" value="Siguiente"
            onclick="this.form.requestSubmit()">
        </form>
      </main></body></html>`,
    }),
  );
  const page = await session.page();
  const requests: URL[] = [];
  page.on("request", (request) => requests.push(new URL(request.url())));
  await page.goto("http://fixture.local/asturias/05-options.html");

  const randomBounds: number[] = [];
  const actionDelays: number[] = [];
  const completedActions: BrowserActionKind[] = [];
  let finalSubmitCalls = 0;
  const actionSequence = new BrowserActionSequence({
    delayMs: 1_000,
    initialDwellMs: 1_000,
    sleep: async (_page, milliseconds) => {
      actionDelays.push(milliseconds);
    },
    onTimingEvent: (event) => {
      if (event.phase === "ACTION_COMPLETED" && event.outcome === "SUCCEEDED") {
        completedActions.push(event.kind);
      }
    },
  });
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: session.binding.runId },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        finalSubmitCalls += 1;
        throw new Error("dry-run final submit forbidden");
      },
    },
    randomOfficeIndex: (upperExclusive) => {
      randomBounds.push(upperExclusive);
      return 1;
    },
    actionSequence,
    stopAtAvailableSlot: true,
  });

  const result = await adapter.run({ maxTransitions: 10 });
  const officeRequest = requests.find(({ pathname }) =>
    pathname === "/asturias/07-contact.html"
  );
  const contactRequest = requests.find(({ pathname }) =>
    pathname === "/asturias/08-slot.html"
  );

  expect(result).toMatchObject({
    finalState: PageState.SLOT,
    reason: "AVAILABILITY_FOUND_DRY_RUN_STOP",
  });
  expect(randomBounds).toEqual([3]);
  expect(officeRequest?.searchParams.get("idSede")).toBe("OFFICE-B");
  expect(contactRequest?.searchParams.get("txtTelefonoCitado")).toBe(record.phone);
  expect(contactRequest?.searchParams.get("emailUNO")).toBe(record.email);
  expect(contactRequest?.searchParams.get("emailDOS")).toBe(record.email);
  expect(completedActions).toEqual([
    "click",
    "select",
    "click",
    "fill",
    "fill",
    "fill",
    "click",
  ]);
  expect(actionDelays).toEqual(Array(10).fill(1_000));
  expect(finalSubmitCalls).toBe(0);

  await session.close();
});

test("contact handler adapts to pages with or without repeated email", async ({
  page,
}) => {
  const record = bookingCase("case-contact-variants");
  const variants = [
    {
      html: `
        <label for="correo">Correo electrónico</label>
        <input id="correo" name="correo" type="email">
        <label for="movil">Teléfono móvil</label>
        <input id="movil" name="movil">
        <button type="button">Siguiente</button>`,
      repeatId: null,
    },
    {
      html: `
        <label for="txtTelefonoCitado">Teléfono</label>
        <input id="txtTelefonoCitado" name="txtTelefonoCitado">
        <label for="emailUNO">Correo electrónico</label>
        <input id="emailUNO" name="emailUNO" type="email">
        <label for="emailDOS">Repite Correo electrónico</label>
        <input id="emailDOS" name="emailDOS" type="email">
        <button id="btnSiguiente" type="button">Siguiente</button>`,
      repeatId: "emailDOS",
    },
  ] as const;

  for (const variant of variants) {
    await page.setContent(variant.html);
    const capabilities = await new CapabilityExtractor().extract(page);
    const context = {
      state: PageState.CONTACT,
      capabilities,
      procedure: record.procedure,
    };
    const handler = createTomaDeHuellasHandlers({
      page,
      bookingCase: record,
      runId: "run-contact-variants",
      selectedSlot: { remember: () => undefined },
      finalSubmitDispatcher: {
        binding: { caseId: record.caseId, runId: "run-contact-variants" },
        dispatch: async <T>(command: FinalSubmitCommand<T>) => command.perform(),
      },
    }).find(({ id }) => id === "toma-de-huellas:contact")!;

    expect(handler.supports(context)).toBe(true);
    expect(await handler.verifyPrecondition(context)).toBe(true);
    await handler.execute(context);
    await expect(page.locator("input[type=email]").first()).toHaveValue(record.email);
    await expect(page.locator("#txtTelefonoCitado, #movil")).toHaveValue(record.phone);
    if (variant.repeatId) {
      await expect(page.locator(`#${variant.repeatId}`)).toHaveValue(record.email);
    }
  }
});

test("adapter treats the sanitized Barcelona page as terminal no availability", async ({
  browser,
}) => {
  const record = bookingCase("case-no-slots");
  const context = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-no-slots",
  });
  await serveFixtures(context.browserContext);
  const page = await context.page();
  await page.goto("http://fixture.local/barcelona/no-slots.html");
  const adapter = new TomaDeHuellasAdapter({
    session: context,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-no-slots" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
  });

  await expect(adapter.run({ maxTransitions: 3 })).resolves.toMatchObject({
    outcome: "RETRY_SCHEDULED",
    finalState: "NO_SLOTS",
    transitions: 0,
  });
  await context.close();
});

test("availability monitor stops at SLOT before selecting or submitting", async ({
  browser,
}) => {
  const record = bookingCase("case-availability-monitor");
  const context = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-availability-monitor",
  });
  await serveFixtures(context.browserContext);
  const page = await context.page();
  await page.goto("http://fixture.local/asturias/08-slot.html");
  let dispatchCalls = 0;
  const adapter = new TomaDeHuellasAdapter({
    session: context,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-availability-monitor" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        dispatchCalls += 1;
        throw new Error("submit must not be reached");
      },
    },
    stopAtAvailableSlot: true,
  });

  await expect(adapter.run({ maxTransitions: 3 })).resolves.toMatchObject({
    outcome: RunOutcome.ACTION_REQUIRED,
    finalState: PageState.SLOT,
    transitions: 0,
    reason: "AVAILABILITY_FOUND_DRY_RUN_STOP",
  });
  expect(dispatchCalls).toBe(0);
  expect(context.selectedSlot).toBeNull();
  expect(new URL(page.url()).pathname).toBe("/asturias/08-slot.html");
  await context.close();
});

test("adapter reports RECOVER_EXISTING receipt success as CONFIRMED with zero submit", async ({
  browser,
}) => {
  const record = bookingCase(
    "case-recovered-existing",
    AppointmentIntent.RECOVER_EXISTING,
  );
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-recovered-existing",
  });
  await serveFixtures(session.browserContext);
  const page = await session.page();
  await page.goto("http://fixture.local/asturias/10-confirmed.html");
  let finalSubmitCount = 0;
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-recovered-existing" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        finalSubmitCount += 1;
        throw new Error("RECOVER_EXISTING must not dispatch final submit");
      },
    },
  });

  await expect(adapter.run({ maxTransitions: 3 })).resolves.toMatchObject({
    outcome: RunOutcome.CONFIRMED,
    finalState: PageState.RECEIPT,
    transitions: 1,
    reason: "RECOVERY_RECEIPT",
  });
  expect(finalSubmitCount).toBe(0);
  await session.close();
});

test("entry handler fills a combined province/office/group/procedure form and submits once", async ({
  browser,
}) => {
  const record = bookingCase("case-combined");
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-combined",
  });
  await serveFixtures(session.browserContext);
  let entrySubmits = 0;
  await session.browserContext.route("http://fixture.local/combined-entry", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Entrada</title></head><body>
        <main><h1>Cita previa</h1><form action="/asturias/03-information.html">
          <label for="province">Provincia</label><select id="province" name="provincia"><option value="">Seleccione</option><option value="ASTURIAS">Asturias</option></select>
          <label for="office">Oficina</label><select id="office" name="oficina"><option value="TEST-OFFICE">Oficina de prueba Asturias</option></select>
          <label for="group">Grupo</label><select id="group" name="grupo"><option value="POLICIA">Policía</option></select>
          <label for="procedure">Trámite</label><select id="procedure" name="tramite"><option value="HUELLAS">Policía – Toma de Huellas</option></select>
          <button type="submit">Aceptar</button>
        </form></main></body></html>`,
    });
  });
  const page = await session.page();
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/asturias/03-information.html") {
      entrySubmits += 1;
    }
  });
  await page.goto("http://fixture.local/combined-entry");
  const persistedStalls: string[] = [];

  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-combined" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
    durability: {
      now: () => Date.parse("2026-07-20T10:00:00.000Z"),
      heartbeat: async () => undefined,
      checkpoint: async () => undefined,
      captureErrorEvidence: async () => null,
      transitionError: async () => {
        throw new Error("unexpected error transition");
      },
      transitionFlowStalled: async (input) => {
        persistedStalls.push(input.reason);
        return { outcome: RunOutcome.FLOW_STALLED, ...input };
      },
    },
  });

  await expect(adapter.run({ maxTransitions: 1 })).resolves.toMatchObject({
    outcome: "FLOW_STALLED",
    finalState: "INFORMATION",
    transitions: 1,
    lastMarker: "entry-selection-complete",
  });
  expect(entrySubmits).toBe(1);
  expect(persistedStalls).toEqual(["TRANSITION_LIMIT"]);
  expect(new URL(page.url()).pathname).toBe("/asturias/03-information.html");
  await session.close();
});

test("procedure handler resolves an unlabeled office before its dependent procedure", async ({
  browser,
}) => {
  const record = bookingCase("case-dependent-procedure");
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-dependent-procedure",
  });
  await serveFixtures(session.browserContext);
  await session.browserContext.route("http://fixture.local/dependent-procedure", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><html><body><main>
        <h1>Cita previa extranjeria</h1>
        <p>Selecciona Oficina:</p>
        <select id="opaque-a" name="opaque-a" onchange="loadProcedure()">
          <option value="">Seleccione</option><option value="TEST-OFFICE">TEST-OFFICE</option>
        </select>
        <p>Selecciona tramite</p>
        <select id="opaque-b" name="opaque-b"><option value="">Seleccione</option></select>
        <script>function loadProcedure() { document.querySelector('#opaque-b').innerHTML = '<option value="">Seleccione</option><option value="HUELLAS">POLICIA - TOMA DE HUELLAS</option>'; }</script>
        <button onclick="location.href='/asturias/03-information.html'">Aceptar</button>
      </main></body></html>`,
    });
  });
  const page = await session.page();
  await page.goto("http://fixture.local/dependent-procedure");
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-dependent-procedure" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
  });

  await expect(adapter.run({ maxTransitions: 1 })).resolves.toMatchObject({
    outcome: RunOutcome.FLOW_STALLED,
    finalState: PageState.INFORMATION,
    lastMarker: "procedure-selected",
  });
  expect(new URL(page.url()).pathname).toBe("/asturias/03-information.html");
  await session.close();
});

test("procedure handler resolves an unlabeled chained procedure group without a province branch", async ({
  browser,
}) => {
  const record = bookingCase("case-chained-procedure-groups");
  record.procedure = "POLICIA - TOMA DE HUELLAS";
  record.acceptableOffices = [];
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-chained-procedure-groups",
  });
  await serveFixtures(session.browserContext);
  await session.browserContext.route("http://fixture.local/chained-procedure-groups", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><html><body><main>
        <h1>Selección de trámite</h1>
        <label for="office">Oficina</label>
        <select id="office" name="office">
          <option value="ONE">Oficina Uno</option><option value="TWO">Oficina Dos</option>
        </select>
        <label for="group0">Grupo de trámites</label>
        <select id="opaqueGroup0" name="opaqueGroup0" onchange="loadGroup()">
          <option value="">Seleccione</option><option value="POLICIA">Policia Nacional</option>
        </select>
        <label for="group1">Trámites disponibles</label>
        <select id="group1" name="tramiteGrupo[1]" onchange="loadSubprocedure()"><option value="">Seleccione</option></select>
        <label for="subprocedure">Subtrámite</label>
        <select id="subprocedure" name="subtramite">
          <option value="">Seleccione</option><option value="HUELLAS">Toma de Huellas</option>
        </select>
        <button onclick="continueFlow()">Aceptar</button>
        <script>
          function loadGroup() {
            document.querySelector('#group1').innerHTML =
              '<option value="">Seleccione</option><option value="HUELLAS">Policía - Toma de Huellas</option>';
          }
          function loadSubprocedure() {
            document.querySelector('#subprocedure').innerHTML =
              '<option value="">Seleccione</option><option value="HUELLAS">Toma de Huellas</option>';
          }
          function continueFlow() {
            if (document.querySelector('#office').value === 'TWO' &&
                document.querySelector('#opaqueGroup0').value === 'POLICIA' &&
                document.querySelector('#group1').value === 'HUELLAS' &&
                document.querySelector('#subprocedure').value === 'HUELLAS') {
              location.href = '/asturias/03-information.html';
            }
          }
        </script>
      </main></body></html>`,
    });
  });
  const page = await session.page();
  await page.goto("http://fixture.local/chained-procedure-groups");
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-chained-procedure-groups" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
    randomOfficeIndex: (upperExclusive) => upperExclusive - 1,
  });

  await expect(adapter.run({ maxTransitions: 1 })).resolves.toMatchObject({
    outcome: RunOutcome.FLOW_STALLED,
    finalState: PageState.INFORMATION,
    lastMarker: "procedure-selected",
  });
  expect(new URL(page.url()).pathname).toBe("/asturias/03-information.html");
  await session.close();
});

test("deadline, dwell and no-progress guards all invoke the durable stall transition", async ({
  browser,
}) => {
  const scenarios = [
    { reason: "DEADLINE_EXCEEDED", mode: "deadline" as const },
    { reason: "STATE_DWELL_LIMIT", mode: "dwell" as const },
    { reason: "NO_PROGRESS_LIMIT", mode: "no-progress" as const },
  ];
  for (const scenario of scenarios) {
    const record = bookingCase(`case-stall-${scenario.mode}`);
    const runId = `run-stall-${scenario.mode}`;
    const session = await createFreshRunContext(browser, {
      caseId: record.caseId,
      runId,
    });
    await serveFixtures(session.browserContext);
    if (scenario.mode === "no-progress") {
      await session.browserContext.route("http://fixture.local/no-progress", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: `<!doctype html><html><head><title>Informacion</title></head><body>
            <main><h1>Informacion</h1><p>Informacion del tramite</p>
            <a role="button" href="/no-progress">Entrar</a></main></body></html>`,
        });
      });
    }
    const page = await session.page();
    await page.goto(
      scenario.mode === "no-progress"
        ? "http://fixture.local/no-progress"
        : "http://fixture.local/asturias/03-information.html",
    );
    const base = Date.parse("2026-07-20T10:00:00.000Z");
    const readings = scenario.mode === "deadline"
      ? [base, base + 10]
      : scenario.mode === "dwell"
        ? [base, base, base, base + 10]
        : [base, base, base];
    let lastReading = readings.at(-1)!;
    const persisted: string[] = [];
    const adapter = new TomaDeHuellasAdapter({
      session,
      bookingCase: record,
      finalSubmitDispatcher: {
        binding: { caseId: record.caseId, runId },
        dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
          throw new Error("submit must not be reached");
        },
      },
      durability: {
        now: () => {
          const next = readings.shift();
          if (next !== undefined) lastReading = next;
          return lastReading;
        },
        heartbeat: async () => undefined,
        checkpoint: async () => undefined,
        captureErrorEvidence: async () => null,
        transitionError: async () => {
          throw new Error("unexpected error transition");
        },
        transitionFlowStalled: async (input) => {
          persisted.push(input.reason);
          return { outcome: RunOutcome.FLOW_STALLED, ...input };
        },
      },
    });

    const result = await adapter.run({
      maxTransitions: 4,
      deadlineMs: scenario.mode === "deadline" ? 1 : 10_000,
      maxStateDwellMs: scenario.mode === "dwell" ? 1 : 10_000,
      maxNoProgress: scenario.mode === "no-progress" ? 1 : 3,
    });
    expect(result).toMatchObject({
      outcome: RunOutcome.FLOW_STALLED,
      reason: scenario.reason,
    });
    expect(persisted).toEqual([scenario.reason]);
    await session.close();
  }
});

test("semantic controls prefer role and labels before name/id/text fallbacks", async ({
  page,
}) => {
  await page.setContent(`
    <button id="fallback-id">Wrong id fallback</button>
    <button aria-label="Continuar" data-picked="role">Role target</button>
    <select id="office"><option value="">Seleccione</option><option value="A">Office A</option></select>
  `);

  const button = await findSemanticControl(page, {
    role: "button",
    roleNames: ["Continuar"],
    ids: ["fallback-id"],
    texts: ["Wrong id fallback"],
  });
  expect(await button?.getAttribute("data-picked")).toBe("role");

  const office = page.locator("#office");
  await selectOptionBySemanticTarget(office, [], true);
  expect(await office.inputValue()).toBe("A");
});

test("semantic option selection prioritizes a unique procedure label over shared values", async ({
  page,
}) => {
  await page.setContent(`
    <select id="procedure" onchange="document.body.dataset.selected = this.selectedOptions[0].textContent">
      <option value="">Seleccione</option>
      <option value="POLICIA">POLICIA - CARTA DE INVITACIÓN</option>
      <option value="POLICIA">POLICIA - CERTIFICADOS</option>
      <option value="POLICIA">POLICÍA-TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA)</option>
    </select>
  `);

  await selectOptionBySemanticTarget(page.locator("#procedure"), [
    "POLICÍA-TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA)",
    "POLICIA TOMA DE HUELLAS",
    "TOMA DE HUELLAS",
    "HUELLAS",
  ]);

  expect(await page.locator("body").getAttribute("data-selected"))
    .toContain("TOMA DE HUELLAS");
});

test("second-layer office preference chooses the generic entry without using random fallback", async ({ page }) => {
  await page.setContent(`
    <select id="office">
      <option value="">Seleccione</option>
      <option value="A">Office A</option>
      <option value="ANY">Cualquier oficina</option>
    </select>
  `);

  const office = page.locator("#office");
  let randomCalls = 0;
  await selectAnyOfficeOrRandomUsableOption(office, () => {
    randomCalls += 1;
    return 0;
  });
  expect(await office.inputValue()).toBe("ANY");
  expect(randomCalls).toBe(0);
});

test("a late sin Cl@ve control wins over an early generic Entrar fallback", async ({
  page,
}) => {
  await page.setContent(`
    <button id="generic">Entrar</button>
    <div id="mount"></div>
    <script>
      setTimeout(() => {
        document.querySelector('#mount').innerHTML =
          '<p id="direct">Presentación sin Cl@ve</p>';
      }, 100);
    </script>
  `);

  const selected = await waitForPreferredSemanticControl(
    page,
    { texts: ["Presentación sin Cl@ve"], textSelector: "p" },
    { role: "button", roleNames: ["Entrar"] },
    "information continue",
    2_000,
    300,
  );
  expect(await selected.getAttribute("id")).toBe("direct");
});

test("adapter DOM provider factories observe only the current page in the run context", async ({
  browser,
}) => {
  const record = bookingCase("case-dom-providers");
  record.documentNumber = "BOOKING-CASE-MUST-NOT-BACKFILL";
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-dom-providers",
  });
  const page = await session.page();
  await page.setContent(`
    <main data-review-summary>
      <span data-field="tipo de documento">NIE</span>
      <span data-field="numero de documento">DOM-DOCUMENT</span>
      <span data-field="tramite">DOM-PROCEDURE</span>
      <span data-field="oficina">DOM-OFFICE</span>
      <span data-field="fecha">2026-08-01</span>
      <span data-field="hora">09:30</span>
    </main>
  `);
  const review = await createDomReviewSummaryProvider()(page, record);
  expect(review).toMatchObject({
    procedure: "DOM-PROCEDURE",
    office: "DOM-OFFICE",
  });
  expect(review.applicantHash).not.toBe(appointmentApplicantHash(record));

  await page.setContent(`
    <main data-confirmation-record>
      <span data-field="localizador">DOM-CONFIRMATION</span>
      <span data-field="tramite">DOM-PROCEDURE</span>
      <span data-field="oficina">DOM-OFFICE</span>
      <span data-field="fecha">2026-08-01</span>
      <span data-field="hora">09:30</span>
      <span data-field="estado">Cita confirmada</span>
    </main>
  `);
  const confirmationProvider = createDomConfirmationProvider({
    metadata: () => ({
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T10:01:00.000Z",
    }),
    proof: async ({ confirmation, observedPage }) => {
      expect(observedPage).toBe(page);
      return {
        baselineHash: `sha256:${"a".repeat(64)}`,
        decision: {
          kind: "CONFIRMED",
          locator: confirmation.locator,
          candidate: {
            locator: confirmation.locator,
            documentType: "NIE",
            documentNumber: "DOM-DOCUMENT",
            procedure: confirmation.procedure,
            office: confirmation.office,
            date: confirmation.date,
            time: confirmation.time,
          },
          finalSubmitCount: 0,
        },
      };
    },
  });
  const confirmed = await confirmationProvider(page, record);
  expect(confirmed.confirmation).toMatchObject({
    locator: "DOM-CONFIRMATION",
    procedure: "DOM-PROCEDURE",
  });
  await session.close();
});

test("interaction completion is verified and continues on the same Page and BrowserContext", async ({
  browser,
}) => {
  const record = bookingCase("case-interaction-page");
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-interaction-page",
  });
  const page = await session.page();
  await page.setContent("<main><h1>VerificaciÃ³n humana</h1><p>Complete el CAPTCHA</p></main>");
  let checkpointState: InteractionCheckpointState = "WAITING";
  let beginInteractionCalls = 0;
  let verificationCalls = 0;
  const checkpoint: PersistedInteractionCheckpoint = {
    checkpointId: "checkpoint-page",
    runId: "run-interaction-page",
    workerId: "worker-page",
    leaseVersion: 1,
    deadlineAt: "2026-07-20T10:05:00.000Z",
    pageState: PageState.INTERACTION_GATE,
    state: "WAITING",
    fingerprint: `sha256:${"a".repeat(64)}`,
  };
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-interaction-page" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
    interactionProvider: {
      kind: "PRODUCTION",
      wait: async (observed, options) => {
        expect(options).toEqual({ live: true });
        expect(observed).toMatchObject({
          checkpointId: checkpoint.checkpointId,
          runId: "run-interaction-page",
          workerId: "worker-page",
        });
        expect(await session.page()).toBe(page);
        expect(session.browserContext.pages()).toEqual([page]);
        await page.setContent("<main><h1>No hay citas disponibles</h1></main>");
        checkpointState = "COMPLETED";
        return "COMPLETED";
      },
    },
    verification: async (observedPage) => {
      expect(observedPage).toBe(page);
      verificationCalls += 1;
    },
    durability: {
      now: () => Date.parse("2026-07-20T10:00:00.000Z"),
      heartbeat: async () => undefined,
      checkpoint: async () => undefined,
      captureErrorEvidence: async () => null,
      transitionError: async () => ({
        outcome: RunOutcome.VALIDATION_ERROR,
        finalState: PageState.SITE_ERROR,
        transitions: 0,
        lastMarker: null,
      }),
      beginInteraction: async (input) => {
        beginInteractionCalls += 1;
        return {
          ...checkpoint,
          fingerprint: input.fingerprint,
          deadlineAt: input.deadlineAt,
        };
      },
      interactionCheckpointState: async () => checkpointState,
      settleInteraction: async () => undefined,
      transitionAdapterActionRequired: async (input) => ({
        outcome: RunOutcome.ACTION_REQUIRED,
        finalState: input.finalState,
        transitions: input.transitions,
        lastMarker: input.lastMarker,
        reason: input.reason,
      }),
      transitionFlowStalled: async (input) => ({
        outcome: RunOutcome.FLOW_STALLED,
        finalState: input.finalState,
        transitions: input.transitions,
        lastMarker: input.lastMarker,
        reason: input.reason,
      }),
    },
  });

  await expect(adapter.run({ maxTransitions: 3 })).resolves.toMatchObject({
    outcome: RunOutcome.RETRY_SCHEDULED,
    finalState: PageState.NO_SLOTS,
  });
  expect(checkpointState).toBe("COMPLETED");
  expect(beginInteractionCalls).toBe(1);
  expect(verificationCalls).toBe(1);
  expect(session.browserContext.pages()).toEqual([page]);
  await session.close();
});

test("a slot page selects the earliest appointment before verification capture", async ({
  browser,
}) => {
  const record = bookingCase("case-slot-verification");
  const runId = "run-slot-verification";
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId,
  });
  const page = await session.page();
  await page.setContent(`
    <main>
      <h1>Elija una de las siguientes citas</h1>
      <fieldset>
        <legend>Citas disponibles</legend>
        <article>
          <p>Dia: 17/09/2026</p><p>Hora: 09:45</p>
          <input id="cita-2" name="rdbCita" type="radio" value="SLOT-2">
        </article>
        <article>
          <p>Dia: 16/09/2026</p><p>Hora: 10:45</p>
          <input id="cita-1" name="rdbCita" type="radio" value="SLOT-1">
        </article>
        <article>
          <p>Dia: 18/09/2026</p><p>Hora: 09:30</p>
          <input id="cita-3" name="rdbCita" type="radio" value="SLOT-3">
        </article>
      </fieldset>
      <p>Complete el CAPTCHA</p>
      <input id="captcha" name="txtCaptcha">
      <input id="btnSiguiente" type="button" value="Siguiente">
    </main>
  `);
  const settled: string[] = [];
  const durability: AdapterDurabilityRuntime = {
    now: () => Date.parse("2026-07-20T10:00:00.000Z"),
    heartbeat: async () => undefined,
    checkpoint: async () => undefined,
    captureErrorEvidence: async () => null,
    transitionError: async () => {
      throw new Error("unexpected error transition");
    },
    beginInteraction: async (input) => ({
      ...input,
      runId,
      workerId: "worker-slot-verification",
      leaseVersion: 1,
      state: "WAITING",
    }),
    interactionCheckpointState: async () => "WAITING",
    settleInteraction: async (_checkpoint, result) => {
      settled.push(result);
    },
    transitionAdapterActionRequired: async (input) => ({
      outcome: RunOutcome.ACTION_REQUIRED,
      ...input,
    }),
  };
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
    durability,
    interactionProvider: {
      kind: "PRODUCTION",
      wait: async () => {
        expect(await page.locator("#cita-1").isChecked()).toBe(true);
        expect(await page.locator("#cita-2").isChecked()).toBe(false);
        expect(await page.locator("#cita-3").isChecked()).toBe(false);
        return "TIMEOUT";
      },
    },
    verification: async () => {
      expect(await page.locator("#cita-1").isChecked()).toBe(true);
    },
  });

  await expect(adapter.run({ maxTransitions: 2 })).resolves.toMatchObject({
    outcome: RunOutcome.ACTION_REQUIRED,
    finalState: PageState.INTERACTION_GATE,
    reason: "INTERACTION_TIMEOUT",
  });
  expect(session.selectedSlot).toBe("selected-in-this-run");
  expect(settled).toEqual(["TIMEOUT"]);
  await session.close();
});

test("dry availability checks stop at an interaction gate without selecting a slot", async ({
  browser,
}) => {
  const record = bookingCase("case-dry-interaction-gate");
  const runId = "run-dry-interaction-gate";
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId,
  });
  const page = await session.page();
  await page.setContent(`
    <main>
      <h1>Elija una de las siguientes citas</h1>
      <p>Complete el CAPTCHA</p>
      <input id="cita-1" name="rdbCita" type="radio" value="SLOT-1">
      <input id="captcha" name="txtCaptcha">
      <input id="btnSiguiente" type="button" value="Siguiente">
    </main>
  `);
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    stopAtAvailableSlot: true,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
  });

  await expect(adapter.run({ maxTransitions: 2 })).resolves.toMatchObject({
    outcome: RunOutcome.ACTION_REQUIRED,
    finalState: PageState.INTERACTION_GATE,
    reason: "INTERACTION_GATE_DRY_RUN_STOP",
  });
  expect(await page.locator("#cita-1").isChecked()).toBe(false);
  expect(session.selectedSlot).toBeNull();
  await session.close();
});

test("CONTACT interaction checkpoint resumes through SLOT, REVIEW, CONFIRMED and RECEIPT on the same page", async ({
  browser,
}) => {
  const record = bookingCase("case-post-interaction-handlers");
  const runId = "run-post-interaction-handlers";
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId,
  });
  const pages = {
    "/post-captcha/contact": `
      <main><h1>Informacion complementaria</h1>
        <form action="/post-captcha/gate">
          <label for="txtTelefonoCitado">Telefono</label>
          <input id="txtTelefonoCitado" name="txtTelefonoCitado">
          <label for="emailUNO">Correo electronico</label>
          <input id="emailUNO" name="emailUNO" type="email">
          <label for="emailDOS">Repite correo electronico</label>
          <input id="emailDOS" name="emailDOS" type="email">
          <input id="btnSiguiente" type="submit" value="Siguiente">
        </form>
      </main>`,
    "/post-captcha/gate": `
      <main><h1>Verificacion humana</h1><p>Complete el CAPTCHA</p></main>`,
    "/post-captcha/slot": `
      <main><h1>Seleccion de cita</h1>
        <form id="slot-form">
          <fieldset><legend>Horario disponible</legend>
            <article class="cita">
              <h2>CITA 2</h2>
              <p>Dia: 17/09/2026</p>
              <p>Hora: 09:45</p>
              <input id="cita-2" name="rdbCita" type="radio" value="SLOT-2">
            </article>
            <article class="cita">
              <h2>CITA 1</h2>
              <p>Dia: 16/09/2026</p>
              <p>Hora: 10:45</p>
              <input id="cita-1" name="rdbCita" type="radio" value="SLOT-1">
            </article>
            <article class="cita">
              <h2>CITA 3</h2>
              <p>Dia: 18/09/2026</p>
              <p>Hora: 09:30</p>
              <input id="cita-3" name="rdbCita" type="radio" value="SLOT-3">
            </article>
          </fieldset>
          <input id="btnSiguiente" type="button" value="Siguiente">
        </form>
        <section id="slot-confirmation" hidden>
          <h2>VAS A RESERVAR LA CITA SELECCIONADA</h2>
          <p>¿Estás seguro?</p>
          <button type="button">Sí</button>
          <button type="button">No</button>
        </section>
        <script>
          const form = document.querySelector("#slot-form");
          document.querySelector("#btnSiguiente").addEventListener("click", () => {
            document.querySelector("#slot-confirmation").hidden = false;
          });
          document.querySelector("#slot-confirmation button").addEventListener("click", () => {
            const query = new URLSearchParams(new FormData(form));
            location.href = "/post-captcha/review?" + query.toString();
          });
        </script>
      </main>`,
    "/post-captcha/review": `
      <main><h1>Confirmacion de cita</h1>
        <dl>
          <dt>Tipo de documento</dt><dd>${record.documentType}</dd>
          <dt>Numero de documento</dt><dd>${record.documentNumber}</dd>
          <dt>Tramite</dt><dd>POLICIA - TOMA DE HUELLAS</dd>
          <dt>Oficina</dt><dd>TEST-OFFICE</dd>
          <dt>Fecha</dt><dd>01/08/2026</dd>
          <dt>Hora</dt><dd>09:30</dd>
        </dl>
        <form action="/post-captcha/confirmed">
          <label>
            <input name="confirmData" type="checkbox" value="1">
            Estoy conforme con la información mostrada en pantalla.
          </label>
          <label>
            <input name="emailNotice" type="checkbox" value="1">
            Acepto recibir información sobre mi cita.
          </label>
          <label>
            <input name="terms" type="checkbox" value="1" required>
            Confirmo que los datos de la cita son correctos.
          </label>
          <input id="btnConfirmar" name="btnConfirmar" type="submit" value="Confirmar">
        </form>
      </main>`,
    "/post-captcha/confirmed": `
      <main>
        <h2>POLICIA - TOMA DE HUELLAS</h2>
        <h3>CITA CONFIRMADA</h3>
        <a id="descargarCodigo"></a>
        <table class="fld mf-nocompl--container"><tbody><tr>
          <td class="tituloTabla">
            Nº de Justificante de cita: POST-GATE-LOCATOR<br>
            DATOS DE LA CITA<br>
            Dirección TEST-OFFICE<br>
            Día de la cita 01/08/2026<br>
            Hora cita 09:30
          </td>
        </tr></tbody></table>
        <input id="btnImprimir" type="button" value="Imprimir">
        <input id="btnSalir" type="button" value="Salir">
      </main>`,
    "/post-captcha/receipt": `
      <main><h1>Justificante de cita</h1><p>Documento sintetico.</p></main>`,
  } as const;
  const gateRequests: URL[] = [];
  const slotRequests: URL[] = [];
  const reviewRequests: URL[] = [];
  await session.browserContext.route("http://fixture.local/post-captcha/**", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.pathname === "/post-captcha/gate") gateRequests.push(requestUrl);
    if (requestUrl.pathname === "/post-captcha/review") slotRequests.push(requestUrl);
    if (requestUrl.pathname === "/post-captcha/confirmed") reviewRequests.push(requestUrl);
    const html = pages[requestUrl.pathname as keyof typeof pages];
    await route.fulfill(
      html === undefined
        ? { status: 404, body: "fixture not found" }
        : { status: 200, contentType: "text/html; charset=utf-8", body: html },
    );
  });
  const page = await session.page();
  await page.goto("http://fixture.local/post-captcha/contact");

  let checkpointState: InteractionCheckpointState = "WAITING";
  let prepareReviewCalls = 0;
  let finalSubmitCalls = 0;
  let committedLocator: string | null = null;
  const dispatcher: FinalSubmitDispatcher = {
    binding: { caseId: record.caseId, runId },
    prepareReview: async () => {
      prepareReviewCalls += 1;
    },
    dispatch: async <T>(command: FinalSubmitCommand<T>) => {
      finalSubmitCalls += 1;
      return command.perform();
    },
    commitConfirmation: async (input) => {
      committedLocator = input.confirmation.locator;
    },
  };
  const durability: AdapterDurabilityRuntime = {
    now: () => Date.parse("2026-07-20T10:00:00.000Z"),
    heartbeat: async () => undefined,
    checkpoint: async () => undefined,
    captureErrorEvidence: async () => null,
    transitionError: async () => ({
      outcome: RunOutcome.VALIDATION_ERROR,
      finalState: PageState.SITE_ERROR,
      transitions: 0,
      lastMarker: null,
    }),
    beginInteraction: async (input) => ({
      ...input,
      runId,
      workerId: "worker-post-interaction-handlers",
      leaseVersion: 1,
      state: "WAITING",
    }),
    interactionCheckpointState: async () => checkpointState,
    settleInteraction: async () => undefined,
  };
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: dispatcher,
    durability,
    interactionProvider: {
      kind: "PRODUCTION",
      wait: async () => {
        expect(await session.page()).toBe(page);
        expect(session.browserContext.pages()).toEqual([page]);
        await page.goto("http://fixture.local/post-captcha/slot");
        checkpointState = "COMPLETED";
        return "COMPLETED";
      },
    },
    confirmationProvider: createDomConfirmationProvider({
      metadata: () => ({
        source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
        confirmedAt: "2026-07-20T10:01:00.000Z",
      }),
      proof: ({ confirmation }) => ({
        baselineHash: `sha256:${"c".repeat(64)}`,
        decision: {
          kind: "CONFIRMED",
          locator: confirmation.locator,
          candidate: {
            locator: confirmation.locator,
            documentType: record.documentType,
            documentNumber: record.documentNumber,
            procedure: confirmation.procedure,
            office: confirmation.office,
            date: confirmation.date,
            time: confirmation.time,
          },
          finalSubmitCount: 0,
        },
      }),
    }),
  });

  await expect(adapter.run({ maxTransitions: 8 })).resolves.toMatchObject({
    outcome: RunOutcome.CONFIRMED,
    finalState: PageState.RECEIPT,
    reason: "CONFIRMATION_PERSISTED",
  });
  expect(prepareReviewCalls).toBe(1);
  expect(finalSubmitCalls).toBe(1);
  expect(committedLocator).toBe("POST-GATE-LOCATOR");
  expect(gateRequests).toHaveLength(1);
  expect(gateRequests[0]!.searchParams.get("txtTelefonoCitado")).toBe(record.phone);
  expect(gateRequests[0]!.searchParams.get("emailUNO")).toBe(record.email);
  expect(gateRequests[0]!.searchParams.get("emailDOS")).toBe(record.email);
  expect(slotRequests).toHaveLength(1);
  expect(slotRequests[0]!.searchParams.get("rdbCita")).toBe("SLOT-1");
  expect(reviewRequests).toHaveLength(1);
  expect(reviewRequests[0]!.searchParams.get("confirmData")).toBe("1");
  expect(reviewRequests[0]!.searchParams.get("emailNotice")).toBeNull();
  expect(reviewRequests[0]!.searchParams.get("terms")).toBe("1");
  expect(session.selectedSlot).toBe("selected-in-this-run");
  expect(session.browserContext.pages()).toEqual([page]);
  await session.close();
});

test("a forged COMPLETED result cannot leave an unconsumed interaction checkpoint", async ({
  browser,
}) => {
  const record = bookingCase("case-forged-interaction");
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-forged-interaction",
  });
  const page = await session.page();
  await page.setContent("<main><p>Complete el CAPTCHA</p></main>");
  let durableFailure: string | null = null;
  const checkpoint: PersistedInteractionCheckpoint = {
    checkpointId: "checkpoint-forged",
    runId: "run-forged-interaction",
    workerId: "worker-forged",
    leaseVersion: 1,
    deadlineAt: "2026-07-20T10:05:00.000Z",
    pageState: PageState.INTERACTION_GATE,
    state: "WAITING",
    fingerprint: `sha256:${"b".repeat(64)}`,
  };
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-forged-interaction" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
    interactionProvider: {
      kind: "PRODUCTION",
      wait: async () => "COMPLETED",
    },
    durability: {
      now: () => Date.parse("2026-07-20T10:00:00.000Z"),
      heartbeat: async () => undefined,
      checkpoint: async () => undefined,
      captureErrorEvidence: async () => null,
      transitionError: async () => {
        throw new Error("unexpected error transition");
      },
      beginInteraction: async (input) => ({
        ...checkpoint,
        fingerprint: input.fingerprint,
        deadlineAt: input.deadlineAt,
      }),
      interactionCheckpointState: async () => "WAITING",
      settleInteraction: async () => undefined,
      transitionAdapterActionRequired: async (input) => {
        durableFailure = input.reason;
        return {
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: input.finalState,
          transitions: input.transitions,
          lastMarker: input.lastMarker,
          reason: input.reason,
        };
      },
      transitionFlowStalled: async (input) => ({
        outcome: RunOutcome.FLOW_STALLED,
        finalState: input.finalState,
        transitions: input.transitions,
        lastMarker: input.lastMarker,
        reason: input.reason,
      }),
    },
  });

  await expect(adapter.run({ maxTransitions: 2 })).resolves.toMatchObject({
    outcome: RunOutcome.ACTION_REQUIRED,
    finalState: PageState.INTERACTION_GATE,
    reason: "INTERACTION_COMPLETION_UNVERIFIED",
  });
  expect(durableFailure).toBe("INTERACTION_COMPLETION_UNVERIFIED");
  await session.close();
});

test("interaction provider failure is durably cancelled with zero submit", async ({
  browser,
}) => {
  const record = bookingCase("case-interaction-provider-failure");
  const runId = "run-interaction-provider-failure";
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId,
  });
  const page = await session.page();
  await page.setContent("<main><p>Complete el CAPTCHA</p></main>");
  const settled: string[] = [];
  const durableReasons: string[] = [];
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
    interactionProvider: {
      kind: "PRODUCTION",
      wait: async () => {
        throw new Error("provider unavailable");
      },
    },
    durability: {
      now: () => Date.parse("2026-07-20T10:00:00.000Z"),
      heartbeat: async () => undefined,
      checkpoint: async () => undefined,
      captureErrorEvidence: async () => null,
      transitionError: async () => {
        throw new Error("unexpected error transition");
      },
      beginInteraction: async (input) => ({
        runId,
        workerId: "worker-interaction-provider-failure",
        leaseVersion: 1,
        checkpointId: input.checkpointId,
        deadlineAt: input.deadlineAt,
        pageState: input.pageState,
        state: "WAITING",
        fingerprint: input.fingerprint,
      }),
      interactionCheckpointState: async () => "WAITING",
      settleInteraction: async (_checkpoint, result) => {
        settled.push(result);
      },
      transitionAdapterActionRequired: async (input) => {
        durableReasons.push(input.reason);
        return { outcome: RunOutcome.ACTION_REQUIRED, ...input };
      },
    },
  });

  await expect(adapter.run({ maxTransitions: 2 })).resolves.toMatchObject({
    outcome: RunOutcome.ACTION_REQUIRED,
    reason: "INTERACTION_PROVIDER_FAILED",
  });
  expect(settled).toEqual(["CANCELLED"]);
  expect(durableReasons).toEqual(["INTERACTION_PROVIDER_FAILED"]);
  await session.close();
});

test("adapter resumes only an exact DOM checkpoint and never repeats its verified handler", async ({
  browser,
}) => {
  const record = bookingCase("case-checkpoint-resume");
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-checkpoint-resume",
  });
  await serveFixtures(session.browserContext);
  const page = await session.page();
  await page.goto("http://fixture.local/asturias/03-information.html");
  const fingerprint = sanitizedPageFingerprint(
    await new CapabilityExtractor().extract(page),
  );
  let mismatchTransition = 0;
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-checkpoint-resume" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
    durability: {
      now: () => Date.parse("2026-07-20T10:00:00.000Z"),
      heartbeat: async () => undefined,
      checkpoint: async () => undefined,
      loadCheckpoint: async () => ({
        state: PageState.INFORMATION,
        handlerId: "toma-de-huellas:province",
        marker: "entry-selection-complete",
        fingerprint,
        transition: 1,
      }),
      captureErrorEvidence: async () => null,
      transitionError: async () => {
        throw new Error("unexpected error transition");
      },
      transitionAdapterActionRequired: async (input) => {
        mismatchTransition += 1;
        return {
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: input.finalState,
          transitions: input.transitions,
          lastMarker: input.lastMarker,
          reason: input.reason,
        };
      },
      transitionFlowStalled: async (input) => ({
        outcome: RunOutcome.FLOW_STALLED,
        finalState: input.finalState,
        transitions: input.transitions,
        lastMarker: input.lastMarker,
        reason: input.reason,
      }),
    },
  });

  await expect(adapter.run({ maxTransitions: 2 })).resolves.toMatchObject({
    outcome: RunOutcome.FLOW_STALLED,
    finalState: PageState.IDENTITY,
    transitions: 2,
    lastMarker: "information-accepted",
  });
  expect(mismatchTransition).toBe(0);
  expect(new URL(page.url()).pathname).toBe("/asturias/04-identity.html");
  await session.close();
});

test("adapter conservatively terminates a mismatched or replay-risk checkpoint", async ({
  browser,
}) => {
  const record = bookingCase("case-checkpoint-mismatch");
  const session = await createFreshRunContext(browser, {
    caseId: record.caseId,
    runId: "run-checkpoint-mismatch",
  });
  await serveFixtures(session.browserContext);
  const page = await session.page();
  await page.goto("http://fixture.local/asturias/03-information.html");
  const initialUrl = page.url();
  let reason: string | null = null;
  const adapter = new TomaDeHuellasAdapter({
    session,
    bookingCase: record,
    finalSubmitDispatcher: {
      binding: { caseId: record.caseId, runId: "run-checkpoint-mismatch" },
      dispatch: async <T>(_command: FinalSubmitCommand<T>) => {
        throw new Error("submit must not be reached");
      },
    },
    durability: {
      now: () => Date.parse("2026-07-20T10:00:00.000Z"),
      heartbeat: async () => undefined,
      checkpoint: async () => undefined,
      loadCheckpoint: async () => ({
        state: PageState.INFORMATION,
        handlerId: "toma-de-huellas:information",
        marker: "information-accepted",
        fingerprint: `sha256:${"0".repeat(64)}`,
        transition: 1,
      }),
      captureErrorEvidence: async () => null,
      transitionError: async () => {
        throw new Error("unexpected error transition");
      },
      transitionAdapterActionRequired: async (input) => {
        reason = input.reason;
        return {
          outcome: RunOutcome.ACTION_REQUIRED,
          finalState: input.finalState,
          transitions: input.transitions,
          lastMarker: input.lastMarker,
          reason: input.reason,
        };
      },
    },
  });

  await expect(adapter.run({ maxTransitions: 3 })).resolves.toMatchObject({
    outcome: RunOutcome.ACTION_REQUIRED,
    finalState: PageState.INFORMATION,
    reason: "CHECKPOINT_STATE_MISMATCH",
  });
  expect(reason).toBe("CHECKPOINT_STATE_MISMATCH");
  expect(page.url()).toBe(initialUrl);
  await session.close();
});
