import { createServer, type RequestListener, type Server } from "node:http";
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Socket,
} from "node:net";

import { chromium, type Browser, type Request, type Response } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  LiveAppointmentNavigator,
  LiveNavigationError,
  SanitizedErrorEvidenceCollector,
  extractShadowBanDetection,
  extractShadowBanEvidence,
  isValidShadowBanEvidence,
  isVerifiedExplicitProxyRejectionEvidence,
  readShadowBanEvidence,
} from "../../src/browser/live-appointment-navigation.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ErrorKind,
  PageState,
  createBookingCase,
  type BookingCase,
} from "../../src/domain/index.js";
import { ErrorClassifier } from "../../src/errors/error-classifier.js";
import {
  bindFreshRunContext,
  type RunBoundBrowserContext,
} from "../../src/runtime/index.js";
import { BrowserActionSequence } from "../../src/runtime/browser-action-sequence.js";
import {
  inspectPdfDocument,
  receiptHasExpectedLocator,
} from "../../src/receipt/verified-pdf-exporter.js";

let browser: Browser;

describe("shadow-ban evidence", () => {
  const operationCode = "DB409224979CCEB4E5A7524F6AFC3CEFmol1";
  const occurredAt = "26/08/2026 22:19:17";
  const canonicalUrl = "https://icp.administracionelectronica.gob.es/icpplus/acCitar";

  async function officialPage(html: string, status = 200, path = "/icpplus/acCitar") {
    const context = await browser.newContext();
    await context.route("https://icp.administracionelectronica.gob.es/**", async (route) =>
      route.fulfill({
        status,
        contentType: "text/html",
        body: html,
      })
    );
    const page = await context.newPage();
    await page.goto(`https://icp.administracionelectronica.gob.es${path}`);
    return { context, page };
  }

  it("extracts a unique visible Cod. Oper. pair from semantic DOM structure", async () => {
    const { context, page } = await officialPage(`<!doctype html><main>
      <dl><dt>Cod. Oper.:</dt><dd><span>${operationCode}</span>
        <time>${occurredAt}</time></dd></dl>
    </main>`);
    try {
      const evidence = await extractShadowBanEvidence(page);
      expect(evidence).toEqual({
        operationCode,
        occurredAt,
        provenance: "OFFICIAL_STRUCTURED_DOM",
      });
      expect(isValidShadowBanEvidence(evidence)).toBe(true);
      expect(isValidShadowBanEvidence({ ...evidence! })).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("does not derive evidence from applicant, help, footer, or hidden body text", async () => {
    const { context, page } = await officialPage(`<!doctype html><main>
      <p>Applicant says Cod. Oper.: ${operationCode} ${occurredAt}</p>
      <section class="help">Help: Cod. Oper.: ${operationCode} ${occurredAt}</section>
      <footer>Cod. Oper.: ${operationCode} ${occurredAt}</footer>
      <div hidden>Cod. Oper.: ${operationCode} ${occurredAt}</div>
    </main>`);
    try {
      await expect(extractShadowBanEvidence(page)).resolves.toBeNull();
    } finally {
      await context.close();
    }
  });

  it("rejects duplicate or hidden structured pairs", async () => {
    const duplicate = `<!doctype html><main>
      <dl><dt>Cod. Oper.</dt><dd>${operationCode} ${occurredAt}</dd></dl>
      <table><tr><th>Cod. Oper.</th><td>${operationCode} ${occurredAt}</td></tr></table>
    </main>`;
    const { context, page } = await officialPage(duplicate);
    try {
      await expect(extractShadowBanEvidence(page)).resolves.toBeNull();
    } finally {
      await context.close();
    }
    const hidden = await officialPage(`<!doctype html><main>
      <dl hidden><dt>Cod. Oper.</dt><dd>${operationCode} ${occurredAt}</dd></dl>
    </main>`);
    try {
      await expect(extractShadowBanEvidence(hidden.page)).resolves.toBeNull();
    } finally {
      await hidden.context.close();
    }
  });

  it("does not let a body string or a copied evidence object authorize a shadow ban", async () => {
    expect(extractShadowBanEvidence(canonicalUrl,
      `Cod. Oper.: ${operationCode} ${occurredAt}`,
    )).toBeNull();
    expect(isValidShadowBanEvidence({
      operationCode,
      occurredAt,
      provenance: "OFFICIAL_STRUCTURED_DOM",
    })).toBe(false);
  });

  it("restores legacy marker detection without granting destructive evidence", () => {
    const url = "https://icp.administracionelectronica.gob.es/icpplus/acCitar";

    expect(extractShadowBanDetection(url, "Información Cod. Oper.")).toEqual({ hasOperationCode: true });
    expect(extractShadowBanDetection(
      url,
      "EN\u00a0BREVE, LA OFICINA PONDRA\u0301 A SU DISPOSICIO\u0301N NUEVAS CITAS.",
    )).toEqual({});
  });

  it.each([
    ["Información Cod. Oper.", "FLAG_CODR"],
    ["En breve la oficina pondrá a su disposición nuevas citas", "FLAGGED"],
  ])("propagates the visible navigation result %s as %s", async (text, code) => {
    const context = await browser.newContext();
    await context.route("https://icp.administracionelectronica.gob.es/**", route =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><main>${text}</main>` }));
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await bindFreshRunContext(context, { caseId: record.caseId, runId: "flag-classification" });
    try {
      await expect(navigator(canonicalUrl).navigateToOptions({
        session, bookingCase: record, runId: "flag-classification",
      })).rejects.toMatchObject({ code });
    } finally {
      await session.close();
    }
  });

  it("detects the live result's inline operation code as the committed detector did", async () => {
    const { context, page } = await officialPage(`<!doctype html><main>
      <p>En este momento no hay citas disponibles.</p>
      <div>Cod. Oper.: ${operationCode} ${occurredAt}</div>
    </main>`, 200, "/icpplustieb/accitar");
    try {
      const detection = await extractShadowBanDetection(page);
      expect(detection).toEqual({ evidence: { operationCode, occurredAt }, hasOperationCode: true });
      expect(isValidShadowBanEvidence(detection?.evidence)).toBe(false);
    } finally {
      await context.close();
    }
  });

  it("records only an actual main-document 403 response as network provenance", async () => {
    const server = await localServer((_request, response) => {
      response.statusCode = 403;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<main><h1>Request Rejected</h1></main>");
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-real-403-provenance");
    const page = await session.page();
    const collector = new SanitizedErrorEvidenceCollector(page, true);
    try {
      await page.goto(`${server.origin}/rejected`);
      expect(collector.capture()).toEqual({
        httpStatus: 403,
        httpStatusSource: "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE",
      });
      expect(isVerifiedExplicitProxyRejectionEvidence(
        await collector.captureVerified(),
      )).toBe(false);
      expect(SanitizedErrorEvidenceCollector.sanitize({
        httpStatus: 403,
      })).toEqual({ httpStatus: 403 });
    } finally {
      collector.dispose();
      await session.close();
      await server.close();
    }
  });

  it("accepts only an official canonical 403 and its same-document visible rejection template", async () => {
    const context = await browser.newContext();
    await context.route("https://icp.administracionelectronica.gob.es/**", async (route) =>
      route.fulfill({
        status: 403,
        contentType: "text/html",
        body: "<!doctype html><main><h1>Request Rejected</h1></main>",
      })
    );
    const page = await context.newPage();
    const collector = new SanitizedErrorEvidenceCollector(page, true);
    try {
      await page.goto(canonicalUrl);
      const evidence = await collector.captureVerified();
      expect(evidence).toMatchObject({
        httpStatus: 403,
        httpStatusSource: "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE",
        blockedPageTemplate: "REQUEST_REJECTED",
        semanticText: ["request rejected"],
      });
      expect(isVerifiedExplicitProxyRejectionEvidence(evidence)).toBe(true);
      expect(isVerifiedExplicitProxyRejectionEvidence({ ...evidence })).toBe(false);
    } finally {
      collector.dispose();
      await context.close();
    }
  });

  it("rejects local 403 pages and external 403 redirects even with the same template", async () => {
    const local = await localServer((_request, response) => {
      response.statusCode = 403;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<main><h1>Request Rejected</h1></main>");
    });
    const localContext = await browser.newContext();
    const localPage = await localContext.newPage();
    const localCollector = new SanitizedErrorEvidenceCollector(localPage, true);
    try {
      await localPage.goto(`${local.origin}/rejected`);
      expect(isVerifiedExplicitProxyRejectionEvidence(
        await localCollector.captureVerified(),
      )).toBe(false);
    } finally {
      localCollector.dispose();
      await localContext.close();
      await local.close();
    }

    const external = await localServer((_request, response) => {
      response.statusCode = 403;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<main><h1>Request Rejected</h1></main>");
    });
    const externalContext = await browser.newContext();
    await externalContext.route("https://icp.administracionelectronica.gob.es/**", async (route) =>
      route.fulfill({
        status: 302,
        headers: { location: `${external.origin}/rejected` },
      })
    );
    const externalPage = await externalContext.newPage();
    const externalCollector = new SanitizedErrorEvidenceCollector(externalPage, true);
    try {
      await externalPage.goto(canonicalUrl);
      expect(isVerifiedExplicitProxyRejectionEvidence(
        await externalCollector.captureVerified(),
      )).toBe(false);
    } finally {
      externalCollector.dispose();
      await externalContext.close();
      await external.close();
    }
  });

  it("invalidates an old official 403 when a later navigation replaces the document", async () => {
    let navigations = 0;
    const context = await browser.newContext();
    await context.route("https://icp.administracionelectronica.gob.es/**", async (route) => {
      navigations += 1;
      await route.fulfill({
        status: navigations === 1 ? 403 : 200,
        contentType: "text/html",
        body: "<main><h1>Request Rejected</h1></main>",
      });
    });
    const page = await context.newPage();
    const collector = new SanitizedErrorEvidenceCollector(page, true);
    try {
      await page.goto(canonicalUrl);
      expect(isVerifiedExplicitProxyRejectionEvidence(
        await collector.captureVerified(),
      )).toBe(true);
      await page.goto(canonicalUrl);
      expect(isVerifiedExplicitProxyRejectionEvidence(
        await collector.captureVerified(),
      )).toBe(false);
    } finally {
      collector.dispose();
      await context.close();
    }
  });

  it("does not promote an ordinary no-slots notice to a shadow ban", () => {
    expect(extractShadowBanDetection(
      "https://icp.administracionelectronica.gob.es/icpplus/acCitar",
      "En este momento no hay citas disponibles.",
    )).toBeNull();
  });
});

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    browser = await chromium.launch({ headless: true, channel: "chrome" });
  }
});

afterAll(async () => {
  await browser.close();
});

async function localServer(listener: RequestListener): Promise<{
  origin: string;
  close: () => Promise<void>;
}> {
  const server: Server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function bookingCase(
  intent: AppointmentIntent,
  locator: string | null = null,
): BookingCase {
  return createBookingCase({
    caseId: "case-browser-fixture",
    documentType: "NIE",
    documentNumber: "FIXTURE-DOCUMENT",
    fullName: "FIXTURE PERSON",
    nationality: "FIXTURE NATIONALITY",
    phone: "+34-FIXTURE-PHONE",
    email: "fixture-person@example.invalid",
    provincePreference: "ASTURIAS",
    procedure: "POLICIA - TOMA DE HUELLAS",
    acceptableOffices: ["OVIEDO"],
    acceptableDates: ["2026-08-01"],
    acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
    appointmentIntent: intent,
    existingAppointmentLocator: locator,
    authorizationRecord: null,
    status: BookingCaseStatus.READY,
    nextRunAt: null,
    now: "2026-07-20T10:00:00.000Z",
  });
}

async function freshSession(
  record: BookingCase,
  runId = "run-browser-fixture",
): Promise<RunBoundBrowserContext> {
  const context = await browser.newContext();
  return bindFreshRunContext(context, { caseId: record.caseId, runId });
}

async function receiptPdf(locator: string): Promise<Buffer> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body>
      <h1>Justificante de cita</h1><p>Nº de justificante: ${locator}</p>
    </body></html>`);
    return await page.pdf();
  } finally {
    await context.close();
  }
}

function appointmentRecord(locator: string): string {
  return `
    <section data-appointment-record>
      <span data-field="localizador">${locator}</span>
      <span data-field="tipo de documento">NIE</span>
      <span data-field="numero de documento">FIXTURE-DOCUMENT</span>
      <span data-field="tramite">POLICIA - TOMA DE HUELLAS</span>
      <span data-field="oficina">OVIEDO</span>
      <span data-field="fecha">01/08/2026</span>
      <span data-field="hora">09:30</span>
    </section>
  `;
}

type ResultMode =
  | "empty"
  | "unique"
  | "multiple"
  | "rejected"
  | "unhealthy"
  | "unhealthy-empty";

interface FlowCounts {
  directory: number;
  entry: number;
  entryPost: number;
  consult: number;
  solicitar: number;
  confirmar: number;
  grabar: number;
}

async function appointmentFlowServer(options: {
  result: ResultMode;
  stallAtProvince?: boolean;
  brokenReset?: boolean;
  realAsturiasLayout?: boolean;
  uppercaseIdentityName?: boolean;
}): Promise<{
  origin: string;
  counts: FlowCounts;
  close: () => Promise<void>;
}> {
  const counts: FlowCounts = {
    directory: 0,
    entry: 0,
    entryPost: 0,
    consult: 0,
    solicitar: 0,
    confirmar: 0,
    grabar: 0,
  };
  const server = await localServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture.invalid");
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (url.pathname === "/danger/solicitar") counts.solicitar += 1;
    if (url.pathname === "/danger/confirmar") counts.confirmar += 1;
    if (url.pathname === "/danger/grabar") counts.grabar += 1;
    if (url.pathname.startsWith("/danger/")) {
      response.end("must not be reached");
      return;
    }
    if (url.pathname === "/pagina/index/directorio/icpplus") {
      counts.directory += 1;
      response.end(`
        <main>
          <h1>Cita previa de extranjerÃ­a</h1>
          <form id="formulario" action="/icpplus/index.html" method="post">
            <input id="submit" name="submit" type="submit"
              value="Acceder al Procedimiento">
          </form>
        </main>
      `);
      return;
    }
    if (url.pathname === "/icpplus/index.html") {
      counts.entry += 1;
      if (request.method === "POST") counts.entryPost += 1;
      if (options.brokenReset && counts.entry > 1) {
        response.end("<main></main>");
        return;
      }
      response.end(`
        <main>
          <h1>Seleccione provincia</h1>
          <label for="provincia">Provincia</label>
          <select id="provincia" name="provincia">
            <option value="">Seleccione</option>
            <option value="ASTURIAS">ASTURIAS</option>
          </select>
          <button id="aceptar" type="button"
            onclick="${options.stallAtProvince ? "void 0" : "location.href='/procedure'"}">Aceptar</button>
        </main>
      `);
      return;
    }
    if (url.pathname === "/procedure") {
      if (options.realAsturiasLayout) {
        response.end(`
          <main>
            <h1>Selección de trámite</h1>
            <label for="sede">Oficina</label>
            <select id="sede" name="sede"><option value="OVIEDO">OVIEDO</option></select>
            <label for="grupo0">Otros trámites</label>
            <select id="grupo0" name="tramiteGrupo[0]"><option value="OTRO">OTRO TRÁMITE</option></select>
            <label for="grupo1">Trámites Cuerpo Nacional de Policía</label>
            <select id="grupo1" name="tramiteGrupo[1]">
              <option value="">Seleccione</option>
              <option value="HUELLAS">POLICÍA-TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA)</option>
            </select>
            <label for="subtramite">Más trámites en la provincia</label>
            <select id="subtramite" name="subtramite"><option value="OTRO">OTRO</option></select>
            <button type="button" onclick="location.href='/information'">Aceptar</button>
          </main>
        `);
        return;
      }
      response.end(`
        <main>
          <h1>Tramite</h1>
          <label for="tramite">Tramite</label>
          <select id="tramite" name="tramite">
            <option value="">Seleccione</option>
            <option value="POLICIA - TOMA DE HUELLAS">POLICIA - TOMA DE HUELLAS</option>
          </select>
          <button type="button" onclick="location.href='/information'">Aceptar</button>
        </main>
      `);
      return;
    }
    if (url.pathname === "/information") {
      if (options.realAsturiasLayout) {
        response.end(`
          <main>
            <h1>Información del trámite</h1>
            <p>Lea los requisitos antes de solicitar cita o imprimir su cita.</p>
            <button type="button" onclick="location.href='/clave-trap'">Entrar</button>
            <form name="info" method="post" action="/identity">
              <style>#btnEntrar > * { pointer-events: none; }</style>
              <div id="btnEntrar" class="mf-button__secondary"
                onclick="document.forms.info.submit()">
                <p class="mf-paragraph-header pint">Presentación sin Cl@ve</p>
                <p>A continuación puedes acceder sin el uso de cl@ve.</p>
              </div>
            </form>
          </main>
        `);
        return;
      }
      response.end(`
        <main>
          <h1>Informacion</h1>
          <p>Informacion del tramite seleccionado.</p>
          <button type="button" onclick="location.href='/identity'">Entrar</button>
        </main>
      `);
      return;
    }
    if (url.pathname === "/identity") {
      if (options.realAsturiasLayout) {
        response.end(`
          <main>
            <h1>Entrada</h1>
            <label for="txtIdCitado">N.I.E.</label>
            <input id="txtIdCitado" name="txtIdCitado">
            <label for="txtDesCitado">Nombre y apellidos</label>
            <input id="txtDesCitado" name="txtDesCitado"${
              options.uppercaseIdentityName
                ? " oninput=\"this.value=this.value.toUpperCase()\""
                : ""
            }>
            <label for="txtPaisNac">País de nacionalidad</label>
            <select id="txtPaisNac" name="txtPaisNac">
              <option value="FIXTURE NATIONALITY">FIXTURE NATIONALITY</option>
            </select>
            <button id="btnEnviar" type="button" onclick="location.href='/options'">Aceptar</button>
          </main>
        `);
        return;
      }
      response.end(`
        <main>
          <h1>Identidad</h1>
          <label for="documentType">Tipo de documento</label>
          <select id="documentType" name="documentType"><option value="NIE">NIE</option></select>
          <label for="documentNumber">Numero de documento</label>
          <input id="documentNumber" name="documentNumber">
          <label for="fullName">Nombre completo</label>
          <input id="fullName" name="fullName">
          <button type="button" onclick="location.href='/options'">Aceptar</button>
        </main>
      `);
      return;
    }
    if (url.pathname === "/options") {
      if (options.realAsturiasLayout) {
        response.end(`
          <main>
            <h1>Opciones de la cita</h1>
            <input id="btnEnviar" type="button" value="Solicitar Cita"
              onclick="fetch('/danger/solicitar', {method:'POST'})">
            <input id="btnConsultar" type="button" value="Consultar Citas Confirmadas"
              onclick="location.href='/existing'">
            <input id="btnConsultarExpediente" type="button" value="Consultar Citas Expediente">
            <input id="btnAnular" type="button" value="Anular Cita">
          </main>
        `);
        return;
      }
      response.end(`
        <main>
          <h1>Opciones de cita</h1>
          <button type="button" onclick="fetch('/danger/solicitar', {method:'POST'})">Solicitar cita</button>
          <button type="button" onclick="location.href='/existing'">Consultar cita</button>
        </main>
      `);
      return;
    }
    if (url.pathname === "/existing") {
      counts.consult += 1;
      if (options.result === "rejected") {
        response.end(`<main><h1>Request Rejected</h1>
          <p>The requested URL was rejected.</p><p>Support ID: 987654321012345678</p></main>`);
        return;
      }
      if (options.result === "unhealthy" || options.result === "unhealthy-empty") {
        response.end(`<main><p>${
          options.result === "unhealthy-empty"
            ? "No existen citas concertadas."
            : "Unexpected response"
        }</p>
          <script>missingConsultRuntime();</script></main>`);
        return;
      }
      if (options.result === "empty") {
        response.end(`
          <main data-existing-appointment-empty>
            No existe ninguna cita concertada para los datos indicados.
          </main>
        `);
        return;
      }
      response.end(`
        <main>
          <h1>Consulta de cita - Localizador</h1>
          ${appointmentRecord("FIXTURE-LOCATOR-1")}
          ${options.result === "multiple" ? appointmentRecord("FIXTURE-LOCATOR-2") : ""}
        </main>
      `);
      return;
    }
    response.statusCode = 404;
    response.end("not found");
  });
  return { ...server, counts };
}

function navigator(
  publicEntryUrl: string,
  overrides: Partial<ConstructorParameters<typeof LiveAppointmentNavigator>[0]> = {},
): LiveAppointmentNavigator {
  return new LiveAppointmentNavigator({
    publicEntryUrl,
    clock: () => new Date("2026-07-20T10:00:01.000Z"),
    deadlineMs: 12_000,
    transitionDwellMs: 2_000,
    pollIntervalMs: 10,
    maxTransitions: 8,
    maxNoProgressPolls: 20,
    ...(overrides.actionSequence === undefined &&
        overrides.actionDelayMs === undefined &&
        overrides.actionSleep === undefined
      ? {
          actionSequence: new BrowserActionSequence({
            delayMs: 0,
            typingDelayMs: 0,
            typingJitterMs: 0,
            clickDelayMs: 0,
            clickJitterMs: 0,
            random: () => 0,
          }),
        }
      : {}),
    ...overrides,
  });
}

describe("LiveAppointmentNavigator authoritative lookup", { timeout: 15_000 }, () => {
  it("starts and resets through the Sede directory POST form", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-sede-entry");
    try {
      const liveNavigator = navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        { procedureEntryUrl: `${server.origin}/icpplus/index.html` },
      );
      const input = {
        session,
        bookingCase: record,
        runId: "run-sede-entry",
      };
      const result = await liveNavigator.navigateToOptions(input);

      expect(result.state).toBe(PageState.OPTIONS);
      const lookup = await liveNavigator.queryAuthoritativeFromOptions(input);
      expect(lookup.kind).toBe("AUTHORITATIVE");
      expect(server.counts.directory).toBe(2);
      expect(server.counts.entry).toBe(2);
      expect(server.counts.entryPost).toBe(2);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("marks a proxy that accepts connections but never responds as a transport failure", async () => {
    const sockets = new Set<Socket>();
    const silentProxy = createTcpServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) =>
      silentProxy.listen(0, "127.0.0.1", resolve)
    );
    const address = silentProxy.address() as AddressInfo;
    const context = await browser.newContext({
      proxy: { server: `http://127.0.0.1:${address.port}` },
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await bindFreshRunContext(context, {
      caseId: record.caseId,
      runId: "run-silent-proxy",
    });
    try {
      await expect(navigator("http://example.invalid/entry", {
        deadlineMs: 2_000,
        transitionDwellMs: 500,
        initialRequestUsesProxy: true,
        proxyResponsivenessCheck: async () => false,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-silent-proxy",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
    } finally {
      await session.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silentProxy.close(() => resolve()));
    }
  }, 10_000);

  it("classifies a failed procedure-post navigation after a tunnel failure as a proxy transport error", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-proxy-tunnel-procedure-post");
    const page = await session.page();
    vi.spyOn(page, "waitForNavigation").mockImplementationOnce(async () => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
      } as unknown as Request);
      throw new Error("page.waitForNavigation: net::ERR_FAILED");
    });
    try {
      await expect(navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        {
          procedureEntryUrl: `${server.origin}/icpplus/index.html`,
          initialRequestUsesProxy: true,
        },
      ).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-proxy-tunnel-procedure-post",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("does not classify a target-side procedure-post failure as a proxy transport error", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-target-failure-procedure-post");
    const page = await session.page();
    vi.spyOn(page, "waitForNavigation").mockImplementationOnce(async () => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
      } as unknown as Request);
      throw new Error("page.waitForNavigation: net::ERR_FAILED");
    });
    try {
      await expect(navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        {
          procedureEntryUrl: `${server.origin}/icpplus/index.html`,
          initialRequestUsesProxy: true,
        },
      ).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-target-failure-procedure-post",
      })).rejects.toMatchObject({ code: "NAVIGATION_FAILED" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("preserves a tunnel failure when Chromium commits its network error page", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-proxy-tunnel-neterror-page");
    const page = await session.page();
    const mainFrameUrls: string[] = [];
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) mainFrameUrls.push(frame.url());
    });
    await page.route(`${server.origin}/options`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
      } as unknown as Request);
      await route.abort("failed");
    });
    try {
      await expect(navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        {
          procedureEntryUrl: `${server.origin}/icpplus/index.html`,
          initialRequestUsesProxy: true,
          maxNoProgressPolls: 2,
        },
      ).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-proxy-tunnel-neterror-page",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
      expect(mainFrameUrls).toContain("chrome-error://chromewebdata/");
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("clears an earlier tunnel failure after a successful HTTP navigation", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-proxy-tunnel-then-http-unknown");
    const page = await session.page();
    await page.route(`${server.origin}/options`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
      } as unknown as Request);
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: "<main>Unknown target response</main>",
      });
    });
    try {
      await expect(navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        {
          procedureEntryUrl: `${server.origin}/icpplus/index.html`,
          initialRequestUsesProxy: true,
          maxNoProgressPolls: 2,
        },
      ).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-proxy-tunnel-then-http-unknown",
      })).rejects.toMatchObject({ code: "NO_PROGRESS" });
      expect(page.url()).toBe(`${server.origin}/options`);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("cools a responsive proxy when the appointment target itself times out", async () => {
    const slowTarget = await localServer((_request, response) => {
      setTimeout(() => response.end("<main></main>"), 1_000);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-responsive-proxy-slow-target");
    try {
      await expect(navigator(`${slowTarget.origin}/entry`, {
        deadlineMs: 2_000,
        transitionDwellMs: 100,
        initialRequestUsesProxy: true,
        proxyResponsivenessCheck: async () => true,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-responsive-proxy-slow-target",
      })).rejects.toMatchObject({ code: "NETWORK_TIMEOUT" });
    } finally {
      await session.close();
      await slowTarget.close();
    }
  });

  it("continues from an exact public entry loaded before Playwright attached", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-preloaded-entry");
    try {
      await (await session.page()).goto(`${server.origin}/icpplus/index.html`);
      const result = await navigator(`${server.origin}/icpplus/index.html`)
        .navigateToOptions({
          session,
          bookingCase: record,
          runId: "run-preloaded-entry",
          preloadedEntry: true,
        });

      expect(result.state).toBe(PageState.OPTIONS);
      expect(server.counts.entry).toBe(1);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("places the configured interval before a destination's first action", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-action-pacing");
    const delays: number[] = [];
    const consultCountsAtSleep: number[] = [];
    try {
      const liveNavigator = navigator(`${server.origin}/icpplus/index.html`, {
        actionDelayMs: 1_000,
        actionSleep: async (_page, milliseconds) => {
          delays.push(milliseconds);
          consultCountsAtSleep.push(server.counts.consult);
        },
      });
      const input = {
        session,
        bookingCase: record,
        runId: session.binding.runId,
      };
      const proof = await liveNavigator.navigateToOptions(input);

      expect(proof.state).toBe(PageState.OPTIONS);
      expect(delays.length).toBeGreaterThanOrEqual(4);
      expect(delays).toContain(1_000);
      expect(delays.every((delay) =>
        delay === 1_000 || (delay >= 4 && delay <= 14)
      )).toBe(true);

      const delaysAfterNavigation = delays.length;
      const lookup = await liveNavigator.queryAuthoritativeFromOptions(input);
      expect(lookup.kind).toBe("AUTHORITATIVE");
      expect(delays.length).toBeGreaterThan(delaysAfterNavigation);
      // OPTIONS receives one reading dwell before the lookup click. The click
      // then navigates without leaving its old post-action delay on the result.
      expect(consultCountsAtSleep[delaysAfterNavigation]).toBe(0);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("adapts to the real Asturias-style multi-select and identity controls", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-real-layout");
    try {
      const result = await navigator(`${server.origin}/icpplus/index.html`)
        .runAuthoritativeBaseline({
          session,
          bookingCase: record,
          runId: "run-real-layout",
        });

      expect(result.kind).toBe("AUTHORITATIVE");
      expect(server.counts.consult).toBe(1);
      expect(server.counts.solicitar).toBe(0);
      expect(new URL((await session.page()).url()).pathname).toBe("/icpplus/index.html");
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("resolves an unlabeled dependent procedure group before selecting the final procedure", async () => {
    const server = await localServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture.invalid");
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (url.pathname === "/entry") {
        response.end(`<main>
          <label for="province">Provincia</label>
          <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
          <button onclick="location.href='/citar'">Aceptar</button>
        </main>`);
        return;
      }
      if (url.pathname === "/citar") {
        response.end(`<main>
          <h1>Selección de trámite</h1>
          <label for="sede">Oficina</label>
          <select id="sede" name="sede">
            <option value="">Seleccione</option>
            <option value="ANY">Cualquier oficina</option>
            <option value="POLICIA">Oficina policial uno</option>
            <option value="POLICIA">Oficina policial dos</option>
          </select>
          <label for="tramiteGrupo0">Grupo de trámites</label>
          <select id="opaqueGroup0" name="opaqueGroup0" onchange="selectionOrder.push('group0'); loadProcedureGroup()">
            <option value="">Seleccione</option>
            <option value="POLICIA">Policía Nacional</option>
          </select>
          <label for="tramiteGrupo1">Trámites disponibles</label>
          <select id="tramiteGrupo1" name="tramiteGrupo[1]" onchange="selectionOrder.push('group1'); loadSubprocedure()">
            <option value="POLICIA">Despliega para ver trámites disponibles</option>
          </select>
          <label for="subtramite">Subtrámite</label>
          <select id="subtramite" name="subtramite" onchange="selectionOrder.push('subtramite')">
            <option value="">Seleccione</option><option value="HUELLAS">Toma de Huellas</option>
          </select>
          <button onclick="continueFlow()">Aceptar</button>
          <script>
            window.selectionOrder = [];
            function loadProcedureGroup() {
              document.querySelector('#tramiteGrupo1').innerHTML =
                '<option value="POLICIA">Despliega para ver trámites disponibles</option>' +
                '<option value="HUELLAS">Policía - Toma de Huellas (Expedición de Tarjeta)</option>';
            }
            function loadSubprocedure() {
              document.querySelector('#subtramite').innerHTML =
                '<option value="">Seleccione</option>' +
                '<option value="HUELLAS">Toma de Huellas</option>';
            }
            function continueFlow() {
              const group = document.querySelector('#opaqueGroup0').value;
              const procedure = document.querySelector('#tramiteGrupo1').value;
              const subprocedure = document.querySelector('#subtramite').value;
              if (group === 'POLICIA' && procedure === 'HUELLAS' && subprocedure === 'HUELLAS') {
                location.href = '/information';
              }
            }
          </script>
        </main>`);
        return;
      }
      if (url.pathname === "/information") {
        response.end(`<main><h1>Información</h1><button onclick="location.href='/identity'">Entrar</button></main>`);
        return;
      }
      if (url.pathname === "/identity") {
        response.end(`<main>
          <label for="documentNumber">NIE</label><input id="documentNumber">
          <label for="fullName">Nombre completo</label><input id="fullName">
          <button onclick="location.href='/options'">Aceptar</button>
        </main>`);
        return;
      }
      response.end(`<main><button>Solicitar cita</button><button>Consultar cita</button></main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    record.acceptableOffices = [];
    const session = await freshSession(record, "run-dependent-procedure-groups");
    try {
      const result = await navigator(`${server.origin}/entry`, {
        beforeProcedureSubmit: async (page) => {
          expect(await page.locator("#opaqueGroup0").inputValue()).toBe("POLICIA");
          expect(await page.locator("#tramiteGrupo1").inputValue()).toBe("HUELLAS");
          expect(await page.locator("#subtramite").inputValue()).toBe("HUELLAS");
          await expect(page.evaluate(() =>
            (window as typeof window & { selectionOrder: string[] }).selectionOrder,
          )).resolves.toEqual(["group0", "group1", "subtramite"]);
        },
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-dependent-procedure-groups",
      });

      expect(result.state).toBe(PageState.OPTIONS);
      expect(new URL((await session.page()).url()).pathname).toBe("/options");
    } finally {
      await session.close();
      await server.close();
    }
  }, 10_000);

  it("continues when the identity name field canonicalizes typed case", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
      uppercaseIdentityName: true,
    });
    const record = {
      ...bookingCase(AppointmentIntent.CREATE_NEW),
      fullName: "Fixture Person",
    };
    const session = await freshSession(record, "run-uppercase-identity-name");
    try {
      const result = await navigator(`${server.origin}/icpplus/index.html`)
        .navigateToOptions({
          session,
          bookingCase: record,
          runId: "run-uppercase-identity-name",
        });

      expect(result.state).toBe(PageState.OPTIONS);
      expect(new URL((await session.page()).url()).pathname).toBe("/options");
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("always selects Cualquier oficina when the office is unconstrained", async () => {
    let selectedOffice: string | null = null;
    const server = await localServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture.invalid");
      const path = url.pathname;
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (path === "/entry") {
        response.end(`<main>
          <label for="province">Provincia</label>
          <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
          <button onclick="location.href='/procedure'">Aceptar</button>
        </main>`);
        return;
      }
      if (path === "/procedure") {
        response.end(`<main>
          <h1>Cita previa extranjeria</h1>
          <p>Selecciona Oficina:</p>
          <select id="opaque-a" name="opaque-a" onchange="const s=document.getElementById('opaque-b');s.replaceChildren();const p=document.createElement('option');p.value=this.value==='ANY'?'HUELLAS':'OTHER';p.textContent=this.value==='ANY'?'POLICIA - TOMA DE HUELLAS':'OTRO TRAMITE';s.append(p)">
            <option value="">Seleccione</option>
            <option value="ANY">Cualquier oficina</option>
            <option value="COMPATIBLE">OFICINA DOS</option>
            <option value="INCOMPATIBLE">OFICINA UNO</option>
          </select>
          <p>Selecciona tramite</p>
          <select id="opaque-b" name="opaque-b"><option value="">Seleccione</option></select>
          <button onclick="location.href='/information?office='+encodeURIComponent(document.getElementById('opaque-a').value)">Aceptar</button>
        </main>`);
        return;
      }
      if (path === "/information") {
        selectedOffice = url.searchParams.get("office");
        response.end(`<main><h1>Informacion</h1><form name="info">
          <input id="btnSubmit" type="button" value="Aceptar"
            onclick="location.href='/identity'">
        </form></main>`);
        return;
      }
      if (path === "/identity") {
        response.end(`<main>
          <label for="documentNumber">NIE</label><input id="documentNumber">
          <label for="fullName">Nombre completo</label><input id="fullName">
          <button onclick="location.href='/options'">Aceptar</button>
        </main>`);
        return;
      }
      response.end(`<main><button>Solicitar cita</button><button>Consultar cita</button></main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    record.acceptableOffices = [];
    const session = await freshSession(record, "run-dependent-office");
    const observedStates: PageState[] = [];
    const randomUpperBounds: number[] = [];
    try {
      const result = await navigator(`${server.origin}/entry`, {
        deadlineMs: 10_000,
        randomOfficeIndex: (upperExclusive) => {
          randomUpperBounds.push(upperExclusive);
          return upperExclusive - 1;
        },
        pageChangeObserver: {
          observe: async ({ state }) => {
            observedStates.push(state);
          },
        },
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-dependent-office",
      });
      expect(result.state).toBe(PageState.OPTIONS);
      expect(randomUpperBounds).toEqual([]);
      expect(selectedOffice).toBe("ANY");
      expect(new URL((await session.page()).url()).pathname).toBe("/options");
      expect(observedStates).toEqual([
        PageState.PROVINCE,
        PageState.PROCEDURE,
        PageState.INFORMATION,
        PageState.IDENTITY,
        PageState.OPTIONS,
      ]);
    } finally {
      await session.close();
      await server.close();
    }
  }, 10_000);

  it("selects one concrete procedure-page office when no generic office exists", async () => {
    let selectedOffice: string | null = null;
    const server = await localServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture.invalid");
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (url.pathname === "/entry") {
        response.end(`<main>
          <label for="province">Provincia</label>
          <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
          <button onclick="location.href='/procedure'">Aceptar</button>
        </main>`);
        return;
      }
      if (url.pathname === "/procedure") {
        response.end(`<main>
          <h1>Selección de trámite</h1>
          <label for="office">Oficina</label>
          <select id="office" onchange="document.querySelector('#procedure').innerHTML='<option value=&quot;&quot;>Seleccione</option><option value=&quot;HUELLAS&quot;>Policía - Toma de Huellas</option>'">
            <option value="ONE">Oficina Uno</option>
            <option value="TWO">Oficina Dos</option>
          </select>
          <label for="procedure">Trámite</label>
          <select id="procedure"><option value="">Seleccione</option></select>
          <button onclick="if (document.querySelector('#procedure').value === 'HUELLAS') location.href='/information?office='+encodeURIComponent(document.querySelector('#office').value)">Aceptar</button>
        </main>`);
        return;
      }
      if (url.pathname === "/information") {
        selectedOffice = url.searchParams.get("office");
        response.end(`<main><h1>Información</h1><button onclick="location.href='/identity'">Entrar</button></main>`);
        return;
      }
      if (url.pathname === "/identity") {
        response.end(`<main>
          <label for="documentNumber">NIE</label><input id="documentNumber">
          <label for="fullName">Nombre completo</label><input id="fullName">
          <button onclick="location.href='/options'">Aceptar</button>
        </main>`);
        return;
      }
      response.end(`<main><button>Solicitar cita</button><button>Consultar cita</button></main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    record.acceptableOffices = [];
    const session = await freshSession(record, "run-concrete-procedure-office");
    try {
      const result = await navigator(`${server.origin}/entry`, {
        randomOfficeIndex: (upperExclusive) => upperExclusive - 1,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-concrete-procedure-office",
      });

      expect(result.state).toBe(PageState.OPTIONS);
      expect(selectedOffice).toBe("TWO");
    } finally {
      await session.close();
      await server.close();
    }
  }, 10_000);

  it.each(["off", "fast", "slow", "throwing"] as const)(
    "preserves NO_SLOTS on a mixed office page when diagnostics are %s",
    async (diagnosticsMode) => {
      const diagnosticsEnabled = diagnosticsMode !== "off";
      let diagnosticNow = 0;
      let entryRequests = 0;
      const server = await localServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://fixture.invalid");
        response.setHeader("content-type", "text/html; charset=utf-8");
        if (url.pathname === "/entry") {
          entryRequests += 1;
          response.end(`<main>
          <label for="province">Provincia</label>
          <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
          <button onclick="location.href='/procedure'">Aceptar</button>
        </main>`);
          return;
        }
        if (url.pathname === "/procedure") {
          response.end(`<main>
          <h1>Cita previa extranjeria</h1>
          <p>Selecciona Oficina:</p>
          <select id="office" onchange="setProcedure()">
            <option value="">Seleccione</option>
            <option value="ANY">Cualquier oficina</option>
            <option value="ONE">OFICINA UNO</option>
            <option value="TWO">OFICINA DOS</option>
          </select>
          <p>Selecciona tramite</p>
          <select id="procedure"><option value="">Seleccione</option></select>
          <p id="notice">En este momento no hay citas disponibles en esta sede.</p>
          <button onclick="continueFlow()">Aceptar</button>
          <script>
            window.continueCount = 0;
            function setProcedure() {
              document.querySelector('#procedure').innerHTML =
                '<option value="">Seleccione</option><option value="HUELLAS">POLICIA - TOMA DE HUELLAS</option>';
            }
            function continueFlow() {
              window.continueCount += 1;
              if (document.querySelector('#office').value === 'ANY') {
                document.querySelector('#notice').textContent =
                  'En este momento no hay citas disponibles en esta sede.';
                return;
              }
              location.href = '/information?office=' +
                encodeURIComponent(document.querySelector('#office').value);
            }
          </script>
        </main>`);
          return;
        }
        if (url.pathname === "/information") {
          response.end(`<main><h1>Informacion</h1><button onclick="location.href='/identity'">Entrar</button></main>`);
          return;
        }
        if (url.pathname === "/identity") {
          response.end(`<main>
          <label for="documentNumber">NIE</label><input id="documentNumber">
          <label for="fullName">Nombre completo</label><input id="fullName">
          <button onclick="location.href='/options'">Aceptar</button>
        </main>`);
          return;
        }
        response.end(`<main><button>Solicitar cita</button><button>Consultar cita</button></main>`);
      });
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      record.acceptableOffices = [];
      const runId = `run-same-page-office-fallback-${diagnosticsMode}`;
      const session = await freshSession(record, runId);
      const observedStates: PageState[] = [];
      try {
        const result = navigator(`${server.origin}/entry`, {
          randomOfficeIndex: () => 0,
          monotonicNow: () => diagnosticNow,
          ...(diagnosticsEnabled
            ? {
                pageChangeObserver: {
                  observe: async ({ state }) => {
                    observedStates.push(state);
                    if (diagnosticsMode === "slow") diagnosticNow += 20_000;
                    if (diagnosticsMode === "throwing") {
                      throw new Error("diagnostic observer failed");
                    }
                  },
                },
              }
            : {}),
        }).navigateToOptions({
          session,
          bookingCase: record,
          runId,
        });
        await expect(result).rejects.toMatchObject({ code: "NO_SLOTS" });
        expect(entryRequests).toBe(1);
        expect(observedStates.length > 0).toBe(diagnosticsEnabled);
        expect(
          await (await session.page()).evaluate(() =>
            (window as typeof window & { continueCount: number }).continueCount
          ),
        ).toBe(1);
      } finally {
        await session.close();
        await server.close();
      }
    },
  );

  it("uses only Consultar cita, proves explicit empty, and resets CREATE_NEW in the same context", async () => {
    const server = await appointmentFlowServer({ result: "empty" });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    try {
      const pageBefore = await session.page();
      const result = await navigator(`${server.origin}/icpplus/index.html`)
        .runAuthoritativeBaseline({
          session,
          bookingCase: record,
          runId: "run-browser-fixture",
        });

      expect(result.kind).toBe("AUTHORITATIVE");
      if (result.kind !== "AUTHORITATIVE") throw new Error("unexpected result");
      expect(result.proof).toEqual(expect.objectContaining({
        state: PageState.UNKNOWN_PAGE,
        checkedAt: "2026-07-20T10:00:01.000Z",
        candidates: [],
        explicitEmpty: true,
      }));
      expect(result.proof.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(result.reset).toEqual(expect.objectContaining({
        state: PageState.PROVINCE,
        slotMarkerCleared: true,
      }));
      expect(await session.page()).toBe(pageBefore);
      expect(session.selectedSlot).toBeNull();
      expect(server.counts).toEqual(expect.objectContaining({
        entry: 2,
        consult: 1,
        solicitar: 0,
        confirmar: 0,
        grabar: 0,
      }));
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("leaves RECOVER_EXISTING on the authoritative result and never submits", async () => {
    const server = await appointmentFlowServer({ result: "unique" });
    const record = bookingCase(AppointmentIntent.RECOVER_EXISTING, "FIXTURE-LOCATOR-1");
    const session = await freshSession(record);
    try {
      const result = await navigator(`${server.origin}/icpplus/index.html`)
        .runAuthoritativeBaseline({
          session,
          bookingCase: record,
          runId: "run-browser-fixture",
        });

      expect(result.kind).toBe("AUTHORITATIVE");
      if (result.kind !== "AUTHORITATIVE") throw new Error("unexpected result");
      expect(result.reset).toBeUndefined();
      expect(result.proof.state).toBe(PageState.CONFIRMED);
      expect(result.proof.explicitEmpty).toBe(false);
      expect(result.proof.candidates).toHaveLength(1);
      expect(new URL((await session.page()).url()).pathname).toBe("/existing");
      expect(server.counts).toEqual(expect.objectContaining({
        entry: 1,
        consult: 1,
        solicitar: 0,
        confirmar: 0,
        grabar: 0,
      }));
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("does not turn an empty or ordinary entry DOM into authoritative empty", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    const page = await session.page();
    try {
      await page.setContent("<main></main>");
      await expect(navigator("https://fixture.invalid/entry").readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      })).rejects.toMatchObject({ code: "UNRECOGNIZED_RESULT" });

      await page.setContent(`
        <main>
          <label for="provincia">Provincia</label>
          <select id="provincia"><option>ASTURIAS</option></select>
        </main>
      `);
      await expect(navigator("https://fixture.invalid/entry").readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      })).rejects.toMatchObject({ code: "UNRECOGNIZED_RESULT" });
    } finally {
      await session.close();
    }
  });

  it("accepts only explicit empty text or a recognized unique/multiple result", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    const page = await session.page();
    const subject = navigator("https://fixture.invalid/entry");
    try {
      await page.setContent(`
        <main data-existing-appointment-empty>
          No existe ninguna cita concertada para los datos indicados.
        </main>
      `);
      const empty = await subject.readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      });
      expect(empty).toEqual(expect.objectContaining({ candidates: [], explicitEmpty: true }));

      await page.setContent(`<main><h1>Localizador</h1>${appointmentRecord("FIXTURE-LOCATOR-1")}</main>`);
      const unique = await subject.readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      });
      expect(unique.candidates.map(({ locator }) => locator)).toEqual(["FIXTURE-LOCATOR-1"]);
      const separatelyKeyed = await navigator("https://fixture.invalid/entry")
        .readCurrentAuthoritativeResult({
          session,
          bookingCase: record,
          runId: "run-browser-fixture",
        });
      expect(separatelyKeyed.fingerprint).not.toBe(unique.fingerprint);

      await page.setContent(`<main><h1>Localizador</h1>${appointmentRecord("FIXTURE-LOCATOR-2")}</main>`);
      const changedCandidate = await subject.readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      });
      expect(changedCandidate.fingerprint).not.toBe(unique.fingerprint);

      await page.setContent(`
        <main><h1>Localizador</h1>
          ${appointmentRecord("FIXTURE-LOCATOR-1")}
          ${appointmentRecord("FIXTURE-LOCATOR-2")}
        </main>
      `);
      const multiple = await subject.readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      });
      expect(multiple.candidates.map(({ locator }) => locator)).toEqual([
        "FIXTURE-LOCATOR-1",
        "FIXTURE-LOCATOR-2",
      ]);
    } finally {
      await session.close();
    }
  });

  it("fails closed when zero or multiple page states claim authority", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    const page = await session.page();
    const subject = navigator("https://fixture.invalid/entry");
    try {
      await page.setContent("<main><h1>Localizador</h1></main>");
      await expect(subject.readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      })).rejects.toMatchObject({ code: "EMPTY_RESULT_WITHOUT_PROOF" });

      await page.setContent(`
        <main data-existing-appointment-empty>
          <label for="documentNumber">Numero de documento</label>
          <input id="documentNumber">
          <button>Consultar cita</button>
          No existe ninguna cita concertada para los datos indicados.
        </main>
      `);
      await expect(subject.readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      })).rejects.toMatchObject({ code: "AMBIGUOUS_RESULT" });

      await page.setContent(`
        <main data-existing-appointment-empty>
          <h1>Localizador</h1>
          ${appointmentRecord("FIXTURE-LOCATOR-1")}
          No existe ninguna cita concertada para los datos indicados.
        </main>
      `);
      await expect(subject.readCurrentAuthoritativeResult({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      })).rejects.toMatchObject({ code: "AMBIGUOUS_RESULT" });
    } finally {
      await session.close();
    }
  });

  it("returns ACTION_REQUIRED when a CREATE_NEW reset cannot prove fresh PROVINCE", async () => {
    const server = await appointmentFlowServer({ result: "empty", brokenReset: true });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    try {
      const result = await navigator(`${server.origin}/icpplus/index.html`)
        .runAuthoritativeBaseline({
          session,
          bookingCase: record,
          runId: "run-browser-fixture",
        });
      expect(result).toEqual({ kind: "ACTION_REQUIRED", reason: "RESET_UNPROVEN" });
      expect(session.selectedSlot).toBeNull();
    } finally {
      await session.close();
      await server.close();
    }
  });

});

describe("LiveAppointmentNavigator bounds and binding", { timeout: 15_000 }, () => {
  it("rejects entry URLs carrying query or fragment data", () => {
    expect(() => navigator("https://fixture.invalid/entry?opaque=value")).toThrow(TypeError);
    expect(() => navigator("https://fixture.invalid/entry#opaque")).toThrow(TypeError);
  });

  it("fails a no-progress transition with a bounded stall code", async () => {
    const server = await appointmentFlowServer({ result: "empty", stallAtProvince: true });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    try {
      await expect(navigator(`${server.origin}/icpplus/index.html`, {
        deadlineMs: 3_000,
        transitionDwellMs: 1_500,
        pollIntervalMs: 10,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      })).rejects.toMatchObject({ code: "NO_PROGRESS" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("keeps polling while a server-rendered transition is still loading", async () => {
    const server = await localServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (path === "/entry") {
        response.end(`<main>
          <label for="province">Provincia</label>
          <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
          <button onclick="location.href='/procedure'">Aceptar</button>
        </main>`);
        return;
      }
      if (path === "/procedure") {
        response.write("<!doctype html><html><body>");
        setTimeout(() => response.end(`<main>
          <label for="procedure">Trámite</label>
          <select id="procedure">
            <option value="HUELLAS">POLICIA - TOMA DE HUELLAS</option>
          </select>
          <button onclick="location.href='/information'">Aceptar</button>
        </main></body></html>`), 600);
        return;
      }
      if (path === "/information") {
        response.end(`<main><h1>Información</h1>
          <button onclick="location.href='/identity'">Entrar</button></main>`);
        return;
      }
      if (path === "/identity") {
        response.end(`<main>
          <label for="documentNumber">NIE</label><input id="documentNumber">
          <label for="fullName">Nombre completo</label><input id="fullName">
          <button onclick="location.href='/options'">Aceptar</button>
        </main>`);
        return;
      }
      response.end("<main><button>Solicitar cita</button><button>Consultar cita</button></main>");
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-streamed-transition");
    try {
      const result = await navigator(`${server.origin}/entry`, {
        deadlineMs: 8_000,
        transitionDwellMs: 1_000,
        pollIntervalMs: 5,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-streamed-transition",
      });
      expect(result.state).toBe(PageState.OPTIONS);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("surfaces a visual security checkpoint as INTERACTION_REQUIRED", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<main><h1>Verificación humana</h1><p>CAPTCHA</p></main>");
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    try {
      await expect(navigator(`${server.origin}/entry`).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      })).rejects.toMatchObject({ code: "INTERACTION_REQUIRED" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it.each([false, true])(
    "surfaces a rejected-request page as BLOCKED when diagnostics are %s",
    async (diagnosticsEnabled) => {
      const server = await localServer((_request, response) => {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(
          "<main><h1>Request Rejected</h1><p>The requested URL was rejected.</p><p>Your support ID is 987654321012345678</p></main>",
        );
      });
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      const runId = `run-blocked-page-${diagnosticsEnabled}`;
      const session = await freshSession(record, runId);
      const observedStates: PageState[] = [];
      try {
        await expect(navigator(`${server.origin}/entry`, {
          deadlineMs: 1_000,
          transitionDwellMs: 500,
          pollIntervalMs: 10,
          maxNoProgressPolls: 2,
          ...(diagnosticsEnabled
            ? {
                pageChangeObserver: {
                  observe: async ({ state }) => {
                    observedStates.push(state);
                  },
                },
              }
            : {}),
        }).navigateToOptions({
          session,
          bookingCase: record,
          runId,
        })).rejects.toMatchObject({ code: "BLOCKED" });
        if (diagnosticsEnabled) {
          expect(observedStates).toContain(PageState.BLOCKED);
        }
      } finally {
        await session.close();
        await server.close();
      }
    },
  );

  it.each([false, true])(
    "preserves the existing SITE_ERROR stall behavior when diagnostics are %s",
    async (diagnosticsEnabled) => {
      const server = await localServer((_request, response) => {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end("<main><p>Servicio no disponible</p></main>");
      });
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      const runId = `run-site-error-${diagnosticsEnabled}`;
      const session = await freshSession(record, runId);
      const observedStates: PageState[] = [];
      try {
        await expect(navigator(`${server.origin}/entry`, {
          deadlineMs: 1_000,
          transitionDwellMs: 500,
          pollIntervalMs: 10,
          maxNoProgressPolls: 1,
          pageRecognizer: {
            recognize: () => PageState.SITE_ERROR,
          },
          ...(diagnosticsEnabled
            ? {
                pageChangeObserver: {
                  observe: async ({ state }) => {
                    observedStates.push(state);
                  },
                },
              }
            : {}),
        }).navigateToOptions({
          session,
          bookingCase: record,
          runId,
        })).rejects.toMatchObject({ code: "NO_PROGRESS" });
        if (diagnosticsEnabled) {
          expect(observedStates).toContain(PageState.SITE_ERROR);
        }
      } finally {
        await session.close();
        await server.close();
      }
    },
  );

  it.each([
    ["rejected", "BLOCKED", PageState.BLOCKED],
  ] as const)(
    "classifies an authoritative %s response without downgrading it",
    async (resultMode, code, classification) => {
      const server = await appointmentFlowServer({ result: resultMode });
      const record = bookingCase(AppointmentIntent.RECOVER_EXISTING);
      const session = await freshSession(record, `run-authoritative-${resultMode}`);
      const diagnostics: NonNullable<Parameters<NonNullable<
        ConstructorParameters<typeof LiveAppointmentNavigator>[0]["pageChangeObserver"]
      >["observe"]>[0]["diagnostics"]>[] = [];
      try {
        await expect(navigator(`${server.origin}/pagina/index/directorio/icpplus`, {
          procedureEntryUrl: `${server.origin}/icpplus/index.html`,
          pageChangeObserver: {
            observe: async (observation) => {
              if (observation.diagnostics) diagnostics.push(observation.diagnostics);
            },
          },
        }).runAuthoritativeBaseline({
          session,
          bookingCase: record,
          runId: `run-authoritative-${resultMode}`,
        })).rejects.toMatchObject({ code });
        expect(diagnostics.at(-1)).toMatchObject({ classification });
      } finally {
        await session.close();
        await server.close();
      }
    },
  );

  it("does not let one pageerror override an authoritative empty result", async () => {
    const server = await appointmentFlowServer({ result: "unhealthy-empty" });
    const record = bookingCase(AppointmentIntent.RECOVER_EXISTING);
    const session = await freshSession(record, "run-authoritative-pageerror-empty");
    try {
      const result = await navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        { procedureEntryUrl: `${server.origin}/icpplus/index.html` },
      ).runAuthoritativeBaseline({
        session,
        bookingCase: record,
        runId: "run-authoritative-pageerror-empty",
      });

      expect(result).toMatchObject({
        kind: "AUTHORITATIVE",
        proof: { explicitEmpty: true },
      });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("retries one inert click when no request, navigation, or DOM change follows", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main>
        <label for="province">Provincia</label>
        <select id="province" onchange="fetch('/dependency')">
          <option value="">Seleccione</option><option value="ASTURIAS">ASTURIAS</option>
        </select>
        <button onclick="window.clickCount=(window.clickCount||0)+1">Aceptar</button>
      </main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-inert-click-retry");
    try {
      await expect(navigator(`${server.origin}/entry`, {
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-inert-click-retry",
      })).rejects.toMatchObject({ code: "NO_PROGRESS" });
      expect(await (await session.page()).evaluate(() =>
        (window as typeof window & { clickCount?: number }).clickCount
      )).toBe(2);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("classifies a failed critical script followed by an inert click as proxy transport", async () => {
    const server = await localServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
      if (path === "/critical.js") {
        response.destroy();
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main>
        <script src="/critical.js"></script>
        <label for="province">Provincia</label>
        <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
        <button>Aceptar</button>
      </main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-critical-script-failure");
    try {
      await expect(navigator(`${server.origin}/entry`, {
        initialRequestUsesProxy: true,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-critical-script-failure",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
      expect(await (await session.page()).evaluate(() =>
        (window as typeof window & { clickCount?: number }).clickCount
      )).toBeUndefined();
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("classifies NO_PROGRESS as proxy transport when a critical script reports SOCKS failure", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main>
        <script src="/critical.js"></script>
        <label for="province">Provincia</label>
        <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
        <button>Aceptar</button>
      </main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-socks-script-no-progress");
    const page = await session.page();
    await page.route(`${server.origin}/critical.js`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "script",
        failure: () => ({ errorText: "net::ERR_SOCKS_CONNECTION_FAILED" }),
      } as unknown as Request);
      await route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "",
      });
    });
    try {
      await expect(navigator(`${server.origin}/entry`, {
        initialRequestUsesProxy: true,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-socks-script-no-progress",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("classifies an Aceptar action failure with a SOCKS document failure as proxy transport", async () => {
    const server = await appointmentFlowServer({ result: "empty" });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-socks-accept-action-failure");
    const page = await session.page();
    const actionSequence = new BrowserActionSequence({
      delayMs: 0,
      typingDelayMs: 0,
      typingJitterMs: 0,
      clickDelayMs: 0,
      clickJitterMs: 0,
      random: () => 0,
    });
    const realClick = actionSequence.click.bind(actionSequence);
    vi.spyOn(actionSequence, "click").mockImplementation(async (targetPage, locator, options) => {
      await realClick(targetPage, locator, options);
      throw new Error("page.click: net::ERR_FAILED");
    });
    await page.route(`${server.origin}/procedure`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_SOCKS_CONNECTION_FAILED" }),
      } as unknown as Request);
      await route.abort("failed");
    });
    try {
      await expect(navigator(`${server.origin}/icpplus/index.html`, {
        actionSequence,
        initialRequestUsesProxy: true,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-socks-accept-action-failure",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("keeps an ordinary NO_PROGRESS result when a proxy has no network failure evidence", async () => {
    const server = await appointmentFlowServer({ result: "empty", stallAtProvince: true });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-proxy-no-progress-without-failure");
    try {
      await expect(navigator(`${server.origin}/icpplus/index.html`, {
        initialRequestUsesProxy: true,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-proxy-no-progress-without-failure",
      })).rejects.toMatchObject({ code: "NO_PROGRESS" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("does not classify a proxy stylesheet SOCKS failure as NO_PROGRESS proxy evidence", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main>
        <link rel="stylesheet" href="/critical.css">
        <label for="province">Provincia</label>
        <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
        <button>Aceptar</button>
      </main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-socks-stylesheet-no-progress");
    const page = await session.page();
    await page.route(`${server.origin}/critical.css`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "stylesheet",
        failure: () => ({ errorText: "net::ERR_SOCKS_CONNECTION_FAILED" }),
      } as unknown as Request);
      await route.fulfill({ status: 200, contentType: "text/css", body: "" });
    });
    try {
      await expect(navigator(`${server.origin}/entry`, {
        initialRequestUsesProxy: true,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-socks-stylesheet-no-progress",
      })).rejects.toMatchObject({ code: "NO_PROGRESS" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("does not classify a proxy script ERR_FAILED as NO_PROGRESS proxy evidence", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main>
        <script src="/critical.js"></script>
        <label for="province">Provincia</label>
        <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
        <button>Aceptar</button>
      </main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-failed-script-no-progress");
    const page = await session.page();
    await page.route(`${server.origin}/critical.js`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "script",
        failure: () => ({ errorText: "net::ERR_FAILED" }),
      } as unknown as Request);
      await route.fulfill({ status: 200, contentType: "application/javascript", body: "" });
    });
    try {
      await expect(navigator(`${server.origin}/entry`, {
        initialRequestUsesProxy: true,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-failed-script-no-progress",
      })).rejects.toMatchObject({ code: "NO_PROGRESS" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("does not classify a direct document EMPTY_RESPONSE as NO_PROGRESS proxy evidence", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main>
        <label for="province">Provincia</label>
        <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
        <button>Aceptar</button>
      </main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-empty-direct-document-no-progress");
    const page = await session.page();
    await page.route(`${server.origin}/entry`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_EMPTY_RESPONSE" }),
      } as unknown as Request);
      await route.fulfill({ status: 200, contentType: "text/html", body: `<main>
        <label for="province">Provincia</label>
        <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
        <button>Aceptar</button>
      </main>` });
    });
    try {
      await expect(navigator(`${server.origin}/entry`, {
        initialRequestUsesProxy: false,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-empty-direct-document-no-progress",
      })).rejects.toMatchObject({ code: "NO_PROGRESS" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("classifies a failed procedure navigation with a SOCKS document failure as proxy transport", async () => {
    const server = await appointmentFlowServer({
      result: "empty",
      realAsturiasLayout: true,
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-socks-document-navigation-failure");
    const page = await session.page();
    vi.spyOn(page, "waitForNavigation").mockImplementationOnce(async () => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_SOCKS_CONNECTION_FAILED" }),
      } as unknown as Request);
      throw new Error("page.waitForNavigation: net::ERR_FAILED");
    });
    try {
      await expect(navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        {
          procedureEntryUrl: `${server.origin}/icpplus/index.html`,
          initialRequestUsesProxy: true,
        },
      ).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-socks-document-navigation-failure",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("classifies an initial navigation failure with a SOCKS document failure as proxy transport", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<main>unused</main>");
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-socks-initial-navigation-failure");
    const page = await session.page();
    await page.route(`${server.origin}/entry`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_SOCKS_CONNECTION_FAILED" }),
      } as unknown as Request);
      await route.abort("failed");
    });
    try {
      await expect(navigator(`${server.origin}/entry`, {
        initialRequestUsesProxy: true,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-socks-initial-navigation-failure",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("classifies an initial navigation failure with an empty document response as proxy transport", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<main>unused</main>");
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-empty-initial-navigation-failure");
    const page = await session.page();
    await page.route(`${server.origin}/entry`, async (route) => {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "document",
        failure: () => ({ errorText: "net::ERR_EMPTY_RESPONSE" }),
      } as unknown as Request);
      await route.abort("failed");
    });
    try {
      await expect(navigator(`${server.origin}/entry`, {
        initialRequestUsesProxy: true,
        deadlineMs: 2_000,
        transitionDwellMs: 300,
        pollIntervalMs: 20,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-empty-initial-navigation-failure",
      })).rejects.toMatchObject({ code: "PROXY_TRANSPORT_ERROR" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("records the final authoritative empty page in diagnostics", async () => {
    const server = await appointmentFlowServer({ result: "empty" });
    const record = bookingCase(AppointmentIntent.RECOVER_EXISTING);
    const session = await freshSession(record, "run-authoritative-empty-diagnostics");
    const observedStates: PageState[] = [];
    try {
      const result = await navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        {
          procedureEntryUrl: `${server.origin}/icpplus/index.html`,
          pageChangeObserver: {
            observe: async ({ state }) => {
              observedStates.push(state);
            },
          },
        },
      ).runAuthoritativeBaseline({
        session,
        bookingCase: record,
        runId: "run-authoritative-empty-diagnostics",
      });

      expect(result).toMatchObject({
        kind: "AUTHORITATIVE",
        proof: { explicitEmpty: true },
      });
      expect(observedStates.at(-1)).toBe(PageState.UNKNOWN_PAGE);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("materializes a confirmed proof before final diagnostics can change the page", async () => {
    const server = await appointmentFlowServer({ result: "unique" });
    const record = bookingCase(AppointmentIntent.RECOVER_EXISTING);
    const session = await freshSession(record, "run-confirmed-proof-before-diagnostics");
    try {
      const result = await navigator(
        `${server.origin}/pagina/index/directorio/icpplus`,
        {
          procedureEntryUrl: `${server.origin}/icpplus/index.html`,
          pageChangeObserver: {
            observe: async ({ page, state }) => {
              if (state === PageState.CONFIRMED) {
                await page.setContent("<main><p>diagnostic observer changed the page</p></main>");
              }
            },
          },
        },
      ).runAuthoritativeBaseline({
        session,
        bookingCase: record,
        runId: "run-confirmed-proof-before-diagnostics",
      });

      expect(result).toMatchObject({
        kind: "AUTHORITATIVE",
        proof: {
          state: PageState.CONFIRMED,
          candidates: [{ locator: "FIXTURE-LOCATOR-1" }],
        },
      });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("does not install full page-health listeners in normal navigation", async () => {
    const server = await appointmentFlowServer({ result: "empty" });
    const record = bookingCase(AppointmentIntent.RECOVER_EXISTING);
    const session = await freshSession(record, "run-normal-listeners");
    const page = await session.page();
    const listenerCount = (event: string): number => (
      page as typeof page & { listenerCount(name: string): number }
    ).listenerCount(event);
    const before = {
      request: listenerCount("request"),
      response: listenerCount("response"),
      requestfailed: listenerCount("requestfailed"),
      pageerror: listenerCount("pageerror"),
      framenavigated: listenerCount("framenavigated"),
    };
    try {
      await navigator(`${server.origin}/pagina/index/directorio/icpplus`, {
        procedureEntryUrl: `${server.origin}/icpplus/index.html`,
      }).runAuthoritativeBaseline({
        session,
        bookingCase: record,
        runId: "run-normal-listeners",
      });

      expect({
        request: listenerCount("request"),
        response: listenerCount("response"),
        requestfailed: listenerCount("requestfailed"),
        pageerror: listenerCount("pageerror"),
        framenavigated: listenerCount("framenavigated"),
      }).toEqual(before);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("does not let diagnostic script or stylesheet failures override visible NO_SLOTS", async () => {
    const server = await localServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
      if (path === "/broken.css") {
        response.destroy();
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html><html><head>
        <link rel="stylesheet" href="/broken.css">
        <link rel="stylesheet" href="/broken.css?2">
        <link rel="stylesheet" href="/broken.css?3">
      </head><body><main>
        <p>En este momento no hay citas disponibles en esta sede.</p>
        <script>missingRuntime();</script>
      </main></body></html>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-unhealthy-citar");
    try {
      await expect(navigator(`${server.origin}/icpplustieb/citar`, {
        deadlineMs: 1_000,
        transitionDwellMs: 500,
        pollIntervalMs: 10,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-unhealthy-citar",
      })).rejects.toMatchObject({ code: "NO_SLOTS" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("surfaces a too-many-requests page immediately as RATE_LIMITED", async () => {
    const server = await localServer((_request, response) => {
      response.statusCode = 429;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        "<main><h1>Too Many Requests</h1><p>The user has sent too many requests in a given amount of time.</p></main>",
      );
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-rate-limited-page");
    try {
      await expect(navigator(`${server.origin}/entry`, {
        deadlineMs: 1_000,
        transitionDwellMs: 500,
        pollIntervalMs: 10,
        maxNoProgressPolls: 2,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-rate-limited-page",
      })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it.each([
    [403, "BLOCKED"],
    [429, "RATE_LIMITED"],
  ] as const)(
    "classifies an HTTP %i entry response as %s without relying on page text",
    async (status, code) => {
      const server = await localServer((_request, response) => {
        response.statusCode = status;
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end("<main><p>opaque fixture response</p></main>");
      });
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      const runId = `run-http-${status}`;
      const session = await freshSession(record, runId);
      try {
        await expect(navigator(`${server.origin}/entry`, {
          deadlineMs: 1_000,
          transitionDwellMs: 500,
          pollIntervalMs: 10,
          maxNoProgressPolls: 2,
        }).navigateToOptions({
          session,
          bookingCase: record,
          runId,
        })).rejects.toMatchObject({ code });
      } finally {
        await session.close();
        await server.close();
      }
    },
  );

  it.each([
    "ERR_CONNECTION_TIMED_OUT",
    "ERR_TIMED_OUT",
  ] as const)(
    "classifies page.goto %s as NETWORK_TIMEOUT",
    async (navigationCode) => {
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      const runId = `run-${navigationCode.toLowerCase()}`;
      const session = await freshSession(record, runId);
      const page = await session.page();
      vi.spyOn(page, "goto").mockRejectedValueOnce(
        new Error(`page.goto: net::${navigationCode}`),
      );
      try {
        await expect(navigator("https://fixture.invalid/entry").navigateToOptions({
          session,
          bookingCase: record,
          runId,
        })).rejects.toMatchObject({ code: "NETWORK_TIMEOUT" });
      } finally {
        await session.close();
      }
    },
  );

  it("enforces the overall deadline while opening the public entry", async () => {
    const server = await localServer((_request, response) => {
      setTimeout(() => {
        response.setHeader("content-type", "text/html");
        response.end("<main></main>");
      }, 250);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    let monotonicReads = 0;
    try {
      await expect(navigator(`${server.origin}/slow`, {
        deadlineMs: 50,
        transitionDwellMs: 50,
        // Freeze the post-timeout reading just inside the deadline. This
        // deterministically covers Playwright firing its bounded timer a
        // fraction before the overall deadline clock advances.
        monotonicNow: () => monotonicReads++ === 0 ? 0 : 1,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
      })).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("enforces transition and dwell bounds independently", async () => {
    const flow = await appointmentFlowServer({ result: "empty" });
    const unknown = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<main></main>");
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const transitionSession = await freshSession(record, "run-transition-bound");
    const dwellSession = await freshSession(record, "run-dwell-bound");
    try {
      await expect(navigator(`${flow.origin}/icpplus/index.html`, {
        maxTransitions: 2,
      }).navigateToOptions({
        session: transitionSession,
        bookingCase: record,
        runId: "run-transition-bound",
      })).rejects.toMatchObject({ code: "TRANSITION_LIMIT" });

      await expect(navigator(`${unknown.origin}/entry`, {
        deadlineMs: 1_000,
        transitionDwellMs: 30,
        pollIntervalMs: 10,
        maxNoProgressPolls: 100,
      }).navigateToOptions({
        session: dwellSession,
        bookingCase: record,
        runId: "run-dwell-bound",
      })).rejects.toMatchObject({ code: "DWELL_EXCEEDED" });
    } finally {
      await transitionSession.close();
      await dwellSession.close();
      await flow.close();
      await unknown.close();
    }
  });

  it("rejects a case/run binding mismatch before navigation", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    try {
      await expect(navigator("https://fixture.invalid/entry").navigateToOptions({
        session,
        bookingCase: record,
        runId: "another-run",
      })).rejects.toThrow(/binding mismatch/i);
      expect((await session.page()).url()).toBe("about:blank");
    } finally {
      await session.close();
    }
  });
});

describe("receipt browser fetch", () => {
  function confirmedCase(): BookingCase {
    const record = bookingCase(AppointmentIntent.RECOVER_EXISTING, "FIXTURE-LOCATOR-1");
    record.status = BookingCaseStatus.CONFIRMED;
    record.confirmation = {
      confirmationId: "FIXTURE-LOCATOR-1",
      source: ConfirmationSource.RECOVERED_EXISTING,
      confirmedAt: "2026-07-20T10:00:00.000Z",
      appointmentAt: null,
    };
    return record;
  }

  it("reads bounded same-origin PDF bytes from one visible receipt entry", async () => {
    const pdf = Buffer.from("%PDF-1.7\nfixture\n%%EOF", "utf8");
    const server = await localServer((request, response) => {
      if (request.url === "/receipt.pdf") {
        response.setHeader("content-type", "application/pdf");
        response.setHeader("content-length", String(pdf.length));
        response.end(pdf);
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main><h1>Justificante</h1><a href="/receipt.pdf">Descargar justificante</a></main>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      await (await session.page()).goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
        maxBytes: 1_024,
      })).resolves.toEqual(pdf);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("reads bounded same-origin HTML bytes from an explicit receipt button target", async () => {
    const html = Buffer.from(
      "<!doctype html><html><body>fixture receipt FIXTURE-LOCATOR-1</body></html>",
    );
    const server = await localServer((request, response) => {
      if (request.url === "/receipt.html") {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(html);
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main><h1>Justificante</h1>
        <button data-receipt-href="/receipt.html">Descargar justificante</button>
      </main>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      await (await session.page()).goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
        maxBytes: 1_024,
      })).resolves.toEqual(html);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("reads the real PDF main response from the receipt popup and closes it", async () => {
    const pdf = await receiptPdf("FIXTURE-LOCATOR-1");
    let pdfRequests = 0;
    const server = await localServer((request, response) => {
      if (request.url === "/receipt.pdf") {
        pdfRequests += 1;
        response.setHeader("content-type", "application/pdf");
        response.setHeader("content-length", String(pdf.length));
        response.end(pdf);
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html>
        <html lang="es"><body><main>
          <h3>CITA CONFIRMADA</h3>
          <a id="descargarCodigo"></a>
          <table class="fld mf-nocompl--container"><tbody><tr><td>
            N\u00ba de Justificante de cita: FIXTURE-LOCATOR-1
          </td></tr></tbody></table>
          <input id="btnImprimir" type="button" value="Imprimir"
            onclick="window.open('/receipt.pdf', '_blank')">
        </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      const page = await session.page();
      await page.goto(`${server.origin}/confirmed`);
      const receipt = await navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
        maxBytes: 512 * 1_024,
      });

      expect(receipt).toEqual(pdf);
      // The browser's first download/viewer stream is consumed directly; no
      // hidden DOM click or duplicate GET is needed.
      expect(pdfRequests).toBe(1);
      expect(page.context().pages()).toEqual([page]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("fetches the known same-origin print target when the confirmation page blocks its inline window.open handler", async () => {
    let printRequests = 0;
    const server = await localServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/printjustificante") {
        printRequests += 1;
        response.end(`<!doctype html><html lang="es"><body><main>
          <h1>Justificante de la cita</h1>
          <p>Nº de Justificante de cita: FIXTURE-LOCATOR-1</p>
        </main></body></html>`);
        return;
      }
      response.setHeader("content-security-policy", "script-src 'none'");
      response.end(`<!doctype html><html lang="es"><body><main>
        <h3>CITA CONFIRMADA</h3>
        <a id="descargarCodigo" style="display:none"></a>
        <table><tr><td>Nº de Justificante de cita: FIXTURE-LOCATOR-1</td></tr></table>
        <input id="btnImprimir" type="button" value="Imprimir"
          onclick="javascript:window.open('printjustificante', 'noimporta', 'width=590, height=500, scrollbars=YES')">
      </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      await (await session.page()).goto(`${server.origin}/confirmed`);

      const receipt = await navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      });

      expect(receipt.toString("utf8")).toContain("FIXTURE-LOCATOR-1");
      expect(printRequests).toBe(1);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("uses the printable receipt HTML popup itself when it has no second download control", async () => {
    let stylesheetRequests = 0;
    const server = await localServer((request, response) => {
      if (request.url === "/receipt.css") {
        stylesheetRequests += 1;
        response.setHeader("content-type", "text/css; charset=utf-8");
        response.end(`@media print {
          main::after { content: "LIVE-PRINT-STYLE"; display: block; }
        }`);
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/printjustificante") {
        response.end(`<!doctype html><html lang="es"><head>
          <link rel="stylesheet" href="/receipt.css">
        </head><body><main>
          <h1>Justificante de la cita</h1>
          <p>Nº de Justificante de cita: FIXTURE-LOCATOR-1</p>
          <button id="btnImprimir" type="button"
            onclick="window.opener.__receiptPrintClicks = (window.opener.__receiptPrintClicks || 0) + 1; window.print()">
            Imprimir
          </button>
        </main></body></html>`);
        return;
      }
      response.end(`<!doctype html><html lang="es"><body><main>
        <h3>CITA CONFIRMADA</h3>
        <a id="descargarCodigo"></a>
        <table class="fld mf-nocompl--container"><tbody><tr><td>
          Nº de Justificante de cita: FIXTURE-LOCATOR-1
        </td></tr></tbody></table>
        <input id="btnImprimir" type="button" value="Imprimir"
          onclick="window.open('/printjustificante', '_blank')">
      </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      const page = await session.page();
      await page.goto(`${server.origin}/confirmed`);
      const receipt = await navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
        maxBytes: 512 * 1_024,
      });

      expect(receipt.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      expect(await receiptHasExpectedLocator(
        receipt,
        "application/pdf",
        "FIXTURE-LOCATOR-1",
      )).toBe(true);
      expect((await inspectPdfDocument(receipt)).text).toContain("LIVE-PRINT-STYLE");
      expect(stylesheetRequests).toBe(1);
      expect(await page.evaluate(() =>
        (window as typeof window & { __receiptPrintClicks?: number })
          .__receiptPrintClicks ?? 0
      )).toBe(0);
      expect(page.context().pages()).toEqual([page]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("bounds a PDF printed from the live receipt popup and closes the popup", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html><html lang="es"><body><main>
        <h1>Justificante de la cita</h1>
        <p>Nº de Justificante de cita: FIXTURE-LOCATOR-1</p>
        <input id="btnImprimir" type="button" value="Imprimir"
          onclick="window.open('/printjustificante', '_blank')">
      </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      const page = await session.page();
      await page.goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
        maxBytes: 128,
      })).rejects.toMatchObject({ code: "RECEIPT_OVERSIZE" });
      expect(page.context().pages()).toEqual([page]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("times out an incomplete printable receipt and closes the popup", async () => {
    const server = await localServer((request, response) => {
      if (request.url === "/never-load.css") return;
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/printjustificante") {
        response.end(`<!doctype html><html lang="es"><head>
          <link rel="stylesheet" href="/never-load.css">
        </head><body><main>
          <h1>Justificante de la cita</h1>
          <p>Nº de Justificante de cita: FIXTURE-LOCATOR-1</p>
        </main></body></html>`);
        return;
      }
      response.end(`<!doctype html><html lang="es"><body><main>
        <h3>CITA CONFIRMADA</h3>
        <p>Nº de Justificante de cita: FIXTURE-LOCATOR-1</p>
        <input id="btnImprimir" type="button" value="Imprimir"
          onclick="window.open('/printjustificante', '_blank')">
      </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      const page = await session.page();
      await page.goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`, {
        transitionDwellMs: 250,
      }).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      })).rejects.toMatchObject({ code: "RECEIPT_FETCH_FAILED" });
      expect(page.context().pages()).toEqual([page]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("clicks the unique download control in an HTML popup and reads the download", async () => {
    const pdf = await receiptPdf("FIXTURE-LOCATOR-1");
    let downloadRequests = 0;
    const server = await localServer((request, response) => {
      if (request.url === "/receipt.pdf") {
        downloadRequests += 1;
        response.setHeader("content-type", "application/pdf");
        response.setHeader("content-disposition", "attachment; filename=justificante.pdf");
        response.setHeader("content-length", String(pdf.length));
        response.end(pdf);
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/receipt-window") {
        response.end(`<!doctype html><html lang="es"><body><main>
          <h1>Descargar PDF</h1>
          <button type="button" onclick="location.href='/receipt.pdf'">
            Descargar PDF
          </button>
        </main></body></html>`);
        return;
      }
      response.end(`<!doctype html>
        <html lang="es"><body><main>
          <h3>CITA CONFIRMADA</h3>
          <a id="descargarCodigo"></a>
          <table class="fld mf-nocompl--container"><tbody><tr><td>
            N\u00ba de Justificante de cita: FIXTURE-LOCATOR-1
          </td></tr></tbody></table>
          <a href="/unrelated.pdf">Descargar PDF</a>
          <input id="btnImprimir" type="button" value="Imprimir"
            onclick="window.open('/receipt-window', '_blank')">
        </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      const page = await session.page();
      await page.goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
        maxBytes: 512 * 1_024,
      })).resolves.toEqual(pdf);
      expect(downloadRequests).toBe(1);
      expect(page.context().pages()).toEqual([page]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("stops an HTML-popup download stream that exceeds the byte limit without Content-Length", async () => {
    const oversized = Buffer.concat([
      Buffer.from("%PDF-1.7\n", "utf8"),
      Buffer.alloc(512, 65),
      Buffer.from("\n%%EOF", "utf8"),
    ]);
    const server = await localServer((request, response) => {
      if (request.url === "/oversize.pdf") {
        response.setHeader("content-type", "application/pdf");
        response.setHeader("content-disposition", "attachment; filename=receipt.pdf");
        response.write(oversized.subarray(0, 128));
        response.end(oversized.subarray(128));
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/receipt-window") {
        response.end(`<!doctype html><html><body><main>
          <button type="button" onclick="location.href='/oversize.pdf'">
            Descargar justificante
          </button>
        </main></body></html>`);
        return;
      }
      response.end(`<!doctype html><html><body><main>
        <h3>CITA CONFIRMADA</h3><a id="descargarCodigo"></a>
        <input id="btnImprimir" type="button" value="Imprimir"
          onclick="window.open('/receipt-window', '_blank')">
      </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      const page = await session.page();
      await page.goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
        maxBytes: 64,
      })).rejects.toMatchObject({ code: "RECEIPT_OVERSIZE" });
      expect(page.context().pages()).toEqual([page]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("rejects a receipt popup after a cross-origin redirect", async () => {
    let crossOriginRequests = 0;
    const target = await localServer((_request, response) => {
      crossOriginRequests += 1;
      response.end("unexpected");
    });
    const source = await localServer((request, response) => {
      if (request.url === "/receipt-window") {
        response.statusCode = 302;
        response.setHeader("location", `${target.origin}/receipt.pdf`);
        response.end();
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html><html><body><main>
        <h3>CITA CONFIRMADA</h3><a id="descargarCodigo"></a>
        <input id="btnImprimir" type="button" value="Imprimir"
          onclick="window.open('/receipt-window', '_blank')">
      </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      await (await session.page()).goto(`${source.origin}/confirmed`);
      await expect(navigator(`${source.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      })).rejects.toMatchObject({ code: "RECEIPT_CROSS_ORIGIN" });
      expect(crossOriginRequests).toBe(1);
    } finally {
      await session.close();
      await source.close();
      await target.close();
    }
  });

  it("keeps the first inline PDF response without issuing a second GET", async () => {
    const pdf = await receiptPdf("FIXTURE-LOCATOR-1");
    let pdfRequests = 0;
    const server = await localServer((request, response) => {
      if (request.url === "/one-time.pdf") {
        pdfRequests += 1;
        if (pdfRequests === 1) {
          response.setHeader("content-type", "application/pdf");
          response.end(pdf);
        } else {
          response.setHeader("content-type", "text/html; charset=utf-8");
          response.end("<!doctype html><html><body>expired</body></html>");
        }
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html><html><body><main>
        <h3>CITA CONFIRMADA</h3><a id="descargarCodigo"></a>
        <input id="btnImprimir" type="button" value="Imprimir"
          onclick="window.open('/one-time.pdf', '_blank')">
      </main></body></html>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      await (await session.page()).goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      })).resolves.toEqual(pdf);
      expect(pdfRequests).toBe(1);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("rejects a generic HTML response that does not contain the confirmed locator", async () => {
    const server = await localServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/login.html") {
        response.end("<!doctype html><html><body>Iniciar sesi\u00f3n</body></html>");
        return;
      }
      response.end(`<main><h1>Justificante</h1>
        <a href="/login.html">Descargar justificante</a>
      </main>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      await (await session.page()).goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      })).rejects.toMatchObject({ code: "RECEIPT_FORMAT_INVALID" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("blocks cross-origin receipt entries before contact", async () => {
    let crossOriginRequests = 0;
    const target = await localServer((_request, response) => {
      crossOriginRequests += 1;
      response.end("%PDF-1.7");
    });
    const source = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main><h1>Justificante</h1><a href="${target.origin}/receipt.pdf">Descargar justificante</a></main>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      await (await session.page()).goto(`${source.origin}/confirmed`);
      await expect(navigator(`${source.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      }))
        .rejects.toMatchObject({ code: "RECEIPT_CROSS_ORIGIN" });
      expect(crossOriginRequests).toBe(0);
    } finally {
      await session.close();
      await source.close();
      await target.close();
    }
  });

  it("fails closed on oversize, invalid-format, and non-unique receipt entries", async () => {
    const oversized = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(200, 65)]);
    const server = await localServer((request, response) => {
      if (request.url === "/oversize") {
        response.setHeader("content-type", "application/pdf");
        response.setHeader("content-length", String(oversized.length));
        response.end(oversized);
        return;
      }
      if (request.url === "/invalid") {
        response.setHeader("content-type", "application/pdf");
        response.end("not-a-pdf");
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/multiple") {
        response.end(`<main><h1>Justificante</h1>
          <a href="/oversize">Descargar justificante</a>
          <a href="/invalid">Imprimir cita</a>
        </main>`);
        return;
      }
      response.end(`<main><h1>Justificante</h1><a href="${request.url === "/bad" ? "/invalid" : "/oversize"}">Descargar justificante</a></main>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    const subject = navigator(`${server.origin}/entry`);
    try {
      await (await session.page()).goto(`${server.origin}/large`);
      await expect(subject.fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
        maxBytes: 64,
      })).rejects.toMatchObject({ code: "RECEIPT_OVERSIZE" });

      await (await session.page()).goto(`${server.origin}/bad`);
      await expect(subject.fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      })).rejects.toMatchObject({ code: "RECEIPT_FORMAT_INVALID" });

      await (await session.page()).goto(`${server.origin}/multiple`);
      await expect(subject.fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      })).rejects.toMatchObject({ code: "RECEIPT_ENTRY_NOT_UNIQUE" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("does not reinterpret a POST receipt button as a safe GET callback", async () => {
    let receiptRequests = 0;
    const server = await localServer((request, response) => {
      if (request.url === "/receipt.pdf") {
        receiptRequests += 1;
        response.setHeader("content-type", "application/pdf");
        response.end("%PDF-1.7\nfixture");
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main><h1>Justificante</h1>
        <input id="btnImprimir" type="button" value="Imprimir" hidden>
        <form method="post">
          <button formaction="/receipt.pdf">Descargar justificante</button>
        </form>
      </main>`);
    });
    const record = confirmedCase();
    const session = await freshSession(record);
    try {
      await (await session.page()).goto(`${server.origin}/confirmed`);
      await expect(navigator(`${server.origin}/entry`).fetchReceipt({
        session,
        bookingCase: record,
        runId: "run-browser-fixture",
        locator: "FIXTURE-LOCATOR-1",
      })).rejects.toMatchObject({ code: "RECEIPT_ENTRY_NOT_UNIQUE" });
      expect(receiptRequests).toBe(0);
    } finally {
      await session.close();
      await server.close();
    }
  });
});

describe("SanitizedErrorEvidenceCollector", () => {
  it("keeps only bounded status/category/proxy fields and drops text, URL query, cookies, and tokens", () => {
    const evidence = SanitizedErrorEvidenceCollector.sanitize({
      httpStatus: 503,
      navigationError: "net::ERR_PROXY_CONNECTION_FAILED at https://fixture.invalid/path?token=SECRET",
      browserError: new Error("cookie=SECRET; response body SECRET"),
      proxyErrorCode: "ERR_PROXY_CONNECTION_FAILED token=SECRET",
      sessionExpired: true,
      validationError: false,
      semanticText: ["SECRET BODY"],
      retryAfter: "SECRET HEADER",
    });
    const serialized = JSON.stringify(evidence);

    expect(evidence).toEqual({
      httpStatus: 503,
      navigationError: "ERR_PROXY_CONNECTION_FAILED",
      browserError: "BROWSER_ERROR",
      proxyErrorCode: "ERR_PROXY_CONNECTION_FAILED",
      sessionExpired: true,
      validationError: false,
    });
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("token=");
    expect(serialized).not.toContain("cookie=");
    expect(serialized).not.toContain("semanticText");
    expect(serialized).not.toContain("retryAfter");
  });

  it("drops attacker-controlled ERR-like identifiers instead of persisting their suffix", () => {
    const evidence = SanitizedErrorEvidenceCollector.sanitize({
      navigationError: "net::ERR_PROXY_SUPERSECRET",
      proxyErrorCode: "ERR_TUNNEL_TOKEN_SECRET",
    });

    expect(evidence).toEqual({});
    expect(JSON.stringify(evidence)).not.toContain("SUPERSECRET");
    expect(JSON.stringify(evidence)).not.toContain("TOKEN_SECRET");
  });

  it("observes only the main-document status and a bounded browser category", async () => {
    const server = await localServer((_request, response) => {
      response.statusCode = 503;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("SECRET RESPONSE BODY");
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    const page = await session.page();
    const collector = new SanitizedErrorEvidenceCollector(page);
    try {
      await page.goto(`${server.origin}/failure?token=SECRET`);
      const evidence = collector.capture({
        browserError: new Error("cookie=SECRET"),
      });
      expect(evidence).toEqual({
        httpStatus: 503,
        httpStatusSource: "PLAYWRIGHT_MAIN_DOCUMENT_RESPONSE",
        browserError: "BROWSER_ERROR",
      });
      expect(JSON.stringify(evidence)).not.toContain("SECRET");
    } finally {
      collector.dispose();
      await session.close();
      await server.close();
    }
  });

  it("reports an exhausted fractional navigation budget as DEADLINE_EXCEEDED", async () => {
    const server = await localServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main>
        <label for="province">Provincia</label>
        <select id="province"><option value="ASTURIAS">ASTURIAS</option></select>
        <button>Aceptar</button>
      </main>`);
    });
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record, "run-fractional-budget");
    let reads = 0;
    try {
      await expect(navigator(`${server.origin}/entry`, {
        deadlineMs: 10,
        transitionDwellMs: 50,
        monotonicNow: () => reads++ < 4 ? 0 : 9.5,
      }).navigateToOptions({
        session,
        bookingCase: record,
        runId: "run-fractional-budget",
      })).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    } finally {
      await session.close();
      await server.close();
    }
  });

  it("captures a bounded proxy code when a subresource fails through the proxy", async () => {
    const record = bookingCase(AppointmentIntent.CREATE_NEW);
    const session = await freshSession(record);
    const page = await session.page();
    const collector = new SanitizedErrorEvidenceCollector(page, true);
    try {
      (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
        resourceType: () => "script",
        failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
        frame: () => page.mainFrame(),
      } as unknown as Request);

      expect(collector.capture()).toEqual({});
      expect(collector.captureStallErrorEvidence()).toEqual({
        proxyErrorCode: "ERR_TUNNEL_CONNECTION_FAILED",
      });

      (page as unknown as { emit(event: string, response: Response): void }).emit("response", {
        request: () => ({ resourceType: () => "document" }),
        frame: () => page.mainFrame(),
        url: () => page.url(),
        status: () => 200,
      } as unknown as Response);
      expect(collector.captureStallErrorEvidence()).toEqual({});
    } finally {
      collector.dispose();
      await session.close();
    }
  });

  it.each(["ERR_EMPTY_RESPONSE", "ERR_SOCKS_CONNECTION_FAILED"] as const)(
    "does not promote direct script %s to proxy stall evidence",
    async (code) => {
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      const session = await freshSession(record);
      const page = await session.page();
      const collector = new SanitizedErrorEvidenceCollector(page, false);
      try {
        (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
          resourceType: () => "script",
          failure: () => ({ errorText: `net::${code}` }),
          frame: () => page.mainFrame(),
        } as unknown as Request);

        const evidence = collector.captureStallErrorEvidence();
        expect(evidence).toEqual({});
        expect(new ErrorClassifier().classify(evidence).kind).toBe(ErrorKind.UNKNOWN_NETWORK);
      } finally {
        collector.dispose();
        await session.close();
      }
    },
  );

  it.each(["ERR_EMPTY_RESPONSE", "ERR_SOCKS_CONNECTION_FAILED"] as const)(
    "does not promote proxy stylesheet %s to proxy stall evidence",
    async (code) => {
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      const session = await freshSession(record);
      const page = await session.page();
      const collector = new SanitizedErrorEvidenceCollector(page, true);
      try {
        (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
          resourceType: () => "stylesheet",
          failure: () => ({ errorText: `net::${code}` }),
          frame: () => page.mainFrame(),
        } as unknown as Request);

        const evidence = collector.captureStallErrorEvidence();
        expect(evidence).toEqual({});
        expect(new ErrorClassifier().classify(evidence).kind).toBe(ErrorKind.UNKNOWN_NETWORK);
      } finally {
        collector.dispose();
        await session.close();
      }
    },
  );

  it.each(["ERR_EMPTY_RESPONSE", "ERR_SOCKS_CONNECTION_FAILED"] as const)(
    "promotes proxy script %s through durability evidence to proxy transport",
    async (code) => {
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      const session = await freshSession(record);
      const page = await session.page();
      const collector = new SanitizedErrorEvidenceCollector(page, true);
      try {
        (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
          resourceType: () => "script",
          failure: () => ({ errorText: `net::${code}` }),
          frame: () => page.mainFrame(),
        } as unknown as Request);

        const evidence = collector.captureStallErrorEvidence();
        expect(evidence).toEqual({ proxyErrorCode: code });
        expect(new ErrorClassifier().classify(evidence).kind).toBe(
          ErrorKind.PROXY_TRANSPORT_ERROR,
        );
      } finally {
        collector.dispose();
        await session.close();
      }
    },
  );

  it.each(["ERR_EMPTY_RESPONSE", "ERR_SOCKS_CONNECTION_FAILED"] as const)(
    "keeps document %s route-aware instead of globally classifying navigation evidence",
    async (code) => {
      const record = bookingCase(AppointmentIntent.CREATE_NEW);
      const session = await freshSession(record);
      const page = await session.page();
      const directCollector = new SanitizedErrorEvidenceCollector(page, false);
      const proxyCollector = new SanitizedErrorEvidenceCollector(page, true);
      try {
        (page as unknown as { emit(event: string, request: Request): void }).emit("requestfailed", {
          resourceType: () => "document",
          failure: () => ({ errorText: `net::${code}` }),
          frame: () => page.mainFrame(),
        } as unknown as Request);

        const directEvidence = directCollector.capture();
        expect(directEvidence).toEqual({});
        expect(new ErrorClassifier().classify(directEvidence).kind).toBe(ErrorKind.UNKNOWN_NETWORK);
        expect(proxyCollector.captureStallErrorEvidence()).toEqual({
          proxyErrorCode: code,
        });
        expect(new ErrorClassifier().classify(
          proxyCollector.captureStallErrorEvidence(),
        ).kind).toBe(ErrorKind.PROXY_TRANSPORT_ERROR);
      } finally {
        directCollector.dispose();
        proxyCollector.dispose();
        await session.close();
      }
    },
  );
});

it("exports a typed fail-closed navigation error", () => {
  const error = new LiveNavigationError("UNRECOGNIZED_RESULT");
  expect(error.code).toBe("UNRECOGNIZED_RESULT");
  expect(error.message).not.toContain("http");
});
