import { createServer, type Server } from "node:http";

import { expect, test } from "@playwright/test";

import { CancellationPreparer } from "../../src/cancellation/cancellation-preparer.js";
import { LiveAppointmentNavigator } from "../../src/browser/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  createBookingCase,
} from "../../src/domain/index.js";
import {
  BrowserActionSequence,
} from "../../src/runtime/index.js";
import { bindFreshRunContext } from "../../src/runtime/index.js";

interface CancellationFixture {
  readonly origin: string;
  readonly server: Server;
  readonly counts: { lookup: number; finalCancellation: number };
}

async function createFreshTestRunContext(
  browser: import("playwright").Browser,
  binding: { caseId: string; runId: string },
) {
  // The production runtime only adopts AdsPower's CDP context. This fixture
  // creates an isolated Playwright context locally for pure cancellation
  // workflow coverage; it is never used by production code.
  return bindFreshRunContext(await browser.newContext(), binding);
}

test("从入口到取消表单，填写预约号和 NIE，但不执行最终取消", async ({
  browser,
}) => {
  const fixture = await cancellationFixture();
  const bookingCase = testBookingCase();
  const runId = "cancel-prepare-success";
  const session = await createFreshTestRunContext(browser, {
    caseId: bookingCase.caseId,
    runId,
  });
  try {
    const result = await preparer(fixture.origin).prepare({
      session,
      bookingCase,
      runId,
      appointmentLocator: "FIX-LOC-1",
    });
    const page = await session.page();

    expect(result).toEqual({
      kind: "CANCELLATION_PREPARED",
      optionsReached: true,
      cancelOptionClicked: true,
      appointmentLocatorVerified: true,
      documentNumberVerified: true,
      finalCancellationClicked: false,
      observedAt: "2026-07-25T16:00:00.000Z",
    });
    expect(new URL(page.url()).pathname).toBe("/acVerAnularCita");
    expect(fixture.counts.lookup).toBe(1);
    expect(fixture.counts.finalCancellation).toBe(0);
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

test("网页在填写后清空预约号时明确失败，且不执行最终取消", async ({
  browser,
}) => {
  const fixture = await cancellationFixture({ clearLocatorAfterFill: true });
  const bookingCase = testBookingCase();
  const runId = "cancel-prepare-cleared";
  const session = await createFreshTestRunContext(browser, {
    caseId: bookingCase.caseId,
    runId,
  });
  try {
    await expect(
      preparer(fixture.origin, { verificationDelayMs: 250 }).prepare({
        session,
        bookingCase,
        runId,
        appointmentLocator: "FIX-LOC-1",
      }),
    ).rejects.toMatchObject({
      code: "VALUE_CLEARED",
    });
    expect(fixture.counts.finalCancellation).toBe(0);
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

test("取消表单缺少预约号输入框时停止，不执行最终取消", async ({
  browser,
}) => {
  const fixture = await cancellationFixture({ missingAppointmentField: true });
  const bookingCase = testBookingCase();
  const runId = "cancel-prepare-missing-document";
  const session = await createFreshTestRunContext(browser, {
    caseId: bookingCase.caseId,
    runId,
  });
  try {
    await expect(
      preparer(fixture.origin, { controlTimeoutMs: 1_000 }).prepare({
        session,
        bookingCase,
        runId,
        appointmentLocator: "FIX-LOC-1",
      }),
    ).rejects.toMatchObject({ code: "APPOINTMENT_FIELD_NOT_FOUND" });
    expect(fixture.counts.finalCancellation).toBe(0);
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

test("点击最终取消后，网页显示预约已取消", async ({ browser }) => {
  const fixture = await cancellationFixture();
  const bookingCase = testBookingCase();
  const runId = "cancel-confirm-success";
  const session = await createFreshTestRunContext(browser, { caseId: bookingCase.caseId, runId });
  try {
    const cancellation = preparer(fixture.origin);
    const input = {
      session,
      bookingCase,
      runId,
      appointmentLocator: "FIX-LOC-1",
    };
    const prepared = await cancellation.prepare(input);
    expect(fixture.counts.finalCancellation).toBe(0);
    const result = await cancellation.confirmPrepared(input, prepared);
    const page = await session.page();
    expect(result.finalCancellationClicked).toBe(true);
    expect(new URL(page.url()).pathname).toBe("/cancel/confirm");
    await expect(page.locator("body")).toContainText("Cita anulada");
    expect(fixture.counts.finalCancellation).toBe(1);
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

test("accepts a native cancellation confirmation before verifying cancellation", async ({
  browser,
}) => {
  const fixture = await cancellationFixture({ nativeFinalConfirmation: true });
  const bookingCase = testBookingCase();
  const runId = "cancel-confirm-native";
  const session = await createFreshTestRunContext(browser, { caseId: bookingCase.caseId, runId });
  try {
    const result = await preparer(fixture.origin).confirm({
      session,
      bookingCase,
      runId,
      appointmentLocator: "FIX-LOC-1",
    });

    expect(result.finalCancellationClicked).toBe(true);
    expect(fixture.counts.finalCancellation).toBe(1);
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

test("checks the real cancellation checkbox and accepts the HTML confirmation", async ({
  browser,
}) => {
  const fixture = await cancellationFixture({ checkboxAndHtmlConfirmation: true });
  const bookingCase = testBookingCase();
  const runId = "cancel-confirm-real-page";
  const session = await createFreshTestRunContext(browser, { caseId: bookingCase.caseId, runId });
  try {
    const result = await preparer(fixture.origin).confirm({
      session,
      bookingCase,
      runId,
      appointmentLocator: "FIX-LOC-1",
    });

    expect(result.finalCancellationClicked).toBe(true);
    expect(fixture.counts.finalCancellation).toBe(1);
    await expect((await session.page()).locator("body")).toContainText("Cita anulada");
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

test("does not mistake an unrelated Aceptar button for the cancellation button", async ({
  browser,
}) => {
  const fixture = await cancellationFixture({ distractingAcceptButton: true });
  const bookingCase = testBookingCase();
  const runId = "cancel-ignore-unrelated-accept";
  const session = await createFreshTestRunContext(browser, { caseId: bookingCase.caseId, runId });
  try {
    const result = await preparer(fixture.origin).confirm({
      session,
      bookingCase,
      runId,
      appointmentLocator: "FIX-LOC-1",
    });

    expect(result.finalCancellationClicked).toBe(true);
    expect(fixture.counts.finalCancellation).toBe(1);
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

test("requires chkTotal before clicking the real cancellation button", async ({ browser }) => {
  const fixture = await cancellationFixture({ missingCancellationCheckbox: true });
  const bookingCase = testBookingCase();
  const runId = "cancel-requires-checkbox";
  const session = await createFreshTestRunContext(browser, { caseId: bookingCase.caseId, runId });
  try {
    const cancellation = preparer(fixture.origin);
    const input = { session, bookingCase, runId, appointmentLocator: "FIX-LOC-1" };
    const prepared = await cancellation.prepare(input);

    await expect(cancellation.confirmPrepared(input, prepared)).rejects.toMatchObject({
      code: "CANCELLATION_CHECKBOX_NOT_FOUND",
    });
    expect(fixture.counts.finalCancellation).toBe(0);
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

test("native confirmation does not click an HTML Aceptar afterward", async ({ browser }) => {
  const fixture = await cancellationFixture({
    nativeFinalConfirmation: true,
    acceptButtonOnSuccessPage: true,
  });
  const bookingCase = testBookingCase();
  const runId = "cancel-native-is-exclusive";
  const session = await createFreshTestRunContext(browser, { caseId: bookingCase.caseId, runId });
  try {
    const result = await preparer(fixture.origin).confirm({
      session,
      bookingCase,
      runId,
      appointmentLocator: "FIX-LOC-1",
    });

    expect(result.finalCancellationClicked).toBe(true);
    expect(new URL((await session.page()).url()).pathname).toBe("/cancel/confirm");
    expect(fixture.counts.finalCancellation).toBe(1);
  } finally {
    await session.close();
    await closeServer(fixture.server);
  }
});

function preparer(
  origin: string,
  overrides: {
    readonly controlTimeoutMs?: number;
    readonly verificationDelayMs?: number;
  } = {},
): CancellationPreparer {
  const actions = new BrowserActionSequence({
    delayMs: 0,
    initialDwellMs: 0,
    targetSettleMs: 0,
  });
  const navigator = new LiveAppointmentNavigator({
    publicEntryUrl: `${origin}/entry`,
    actionSequence: actions,
    deadlineMs: 5_000,
    transitionDwellMs: 1_000,
    pollIntervalMs: 10,
    maxTransitions: 6,
    maxNoProgressPolls: 20,
  });
  return new CancellationPreparer({
    navigator,
    actionSequence: actions,
    controlTimeoutMs: overrides.controlTimeoutMs ?? 1_000,
    verificationDelayMs: overrides.verificationDelayMs ?? 50,
    clock: () => new Date("2026-07-25T16:00:00.000Z"),
  });
}

function testBookingCase() {
  return createBookingCase({
    caseId: "cancel-case",
    documentType: "NIE",
    documentNumber: "X0000000T",
    fullName: "FIXTURE USER",
    nationality: "ESPAÑA",
    phone: "FIXTURE_PHONE",
    email: "fixture@example.test",
    provincePreference: "ASTURIAS",
    procedure: "POLICÍA-TOMA DE HUELLAS",
    acceptableOffices: [],
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentIntent: AppointmentIntent.CREATE_NEW,
    existingAppointmentLocator: null,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-25T15:00:00.000Z",
  });
}

async function cancellationFixture(
  options: {
    readonly clearLocatorAfterFill?: boolean;
    readonly missingAppointmentField?: boolean;
    readonly nativeFinalConfirmation?: boolean;
    readonly checkboxAndHtmlConfirmation?: boolean;
    readonly distractingAcceptButton?: boolean;
    readonly missingCancellationCheckbox?: boolean;
    readonly acceptButtonOnSuccessPage?: boolean;
  } = {},
): Promise<CancellationFixture> {
  const counts = { lookup: 0, finalCancellation: 0 };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (url.pathname === "/entry") {
      response.end(`
        <main>
          <h1>Cita previa</h1>
          <label for="province">Seleccione provincia</label>
          <select id="province" name="province">
            <option value="">Seleccione</option>
            <option value="ASTURIAS">ASTURIAS</option>
          </select>
          <button type="button" onclick="location.href='/identity'">Aceptar</button>
        </main>
      `);
      return;
    }
    if (url.pathname === "/identity") {
      response.end(`
        <main>
          <h1>Identidad</h1>
          <label for="documentType">Tipo de documento</label>
          <select id="documentType"><option value="NIE">NIE</option></select>
          <label for="documentNumber">Número de documento</label>
          <input id="documentNumber" name="documentNumber">
          <label for="fullName">Nombre completo</label>
          <input id="fullName" name="fullName">
          <button type="button" onclick="location.href='/options'">Aceptar</button>
        </main>
      `);
      return;
    }
    if (url.pathname === "/options") {
      response.end(`
        <main>
          <h1>Opciones de la cita</h1>
          <input id="btnEnviar" type="button" value="Solicitar Cita">
          <input id="btnConsultar" type="button" value="Consultar Citas Confirmadas">
          <input id="btnAnular" type="button" value="Anular Cita"
            onclick="location.href='/cancel'">
        </main>
      `);
      return;
    }
    if (url.pathname === "/cancel") {
      response.end(`
        <main>
          <h1>Anular Cita</h1>
          <section>
            ${options.missingAppointmentField
              ? ""
              : `<label for="txtIdLoca">JUSTIFICANTE DE CITA PREVIA:</label>
                 <input id="txtIdLoca" name="txtIdLoca"
                   ${options.clearLocatorAfterFill
                     ? `oninput="if(this.value==='FIX-LOC-1') setTimeout(() => this.value='', 120)"`
                     : ""}>`}
            <input id="btnConsultar" type="button" value="Consultar"
              onclick="if(document.querySelector('#txtIdLoca')?.value==='FIX-LOC-1') location.href='/acVerAnularCita'">
          </section>
        </main>
      `);
      return;
    }
    if (url.pathname === "/acVerAnularCita") {
      counts.lookup += 1;
      if (options.checkboxAndHtmlConfirmation) {
        response.end(`
          <main>
            <h1>Información</h1>
            <label><input id="chkTotal" name="chkTotal" type="checkbox"> Confirmar anulación</label>
            <input id="btnAnular" type="button" value="Anular Cita"
              onclick="if(document.querySelector('#chkTotal').checked) document.querySelector('#confirmacion').hidden=false">
            <section id="confirmacion" hidden>
              <button type="button"
                onclick="location.href='/cancel/confirm?checked='+document.querySelector('#chkTotal').checked">aceptar</button>
            </section>
          </main>
        `);
        return;
      }
      response.end(`
        <main>
          <h1>Información</h1>
          ${options.distractingAcceptButton
            ? `<button type="button" onclick="location.href='/unexpected'">Aceptar</button>`
            : ""}
          ${options.missingCancellationCheckbox
            ? ""
            : `<label><input id="chkTotal" name="chkTotal" type="checkbox"> Confirmar anulación</label>`}
          <input id="btnAnular" type="button" value="Anular Cita"
            onclick="${options.nativeFinalConfirmation
              ? "if (!window.confirm('¿Desea anular la cita seleccionada?')) return; "
              : ""}location.href='/cancel/confirm'">
        </main>
      `);
      return;
    }
    if (url.pathname === "/cancel/confirm") {
      if (options.checkboxAndHtmlConfirmation && url.searchParams.get("checked") !== "true") {
        response.end("<h1>No cancellation</h1>");
        return;
      }
      counts.finalCancellation += 1;
      response.end(`<h1>Cita anulada</h1>${
        options.acceptButtonOnSuccessPage
          ? `<button type="button" onclick="location.href='/unexpected'">Aceptar</button>`
          : ""
      }`);
      return;
    }
    if (url.pathname === "/unexpected") {
      response.end("<h1>Unexpected click</h1>");
      return;
    }
    response.statusCode = 404;
    response.end("not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer(server);
    throw new Error("fixture server address is unavailable");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    server,
    counts,
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve())
  );
}
