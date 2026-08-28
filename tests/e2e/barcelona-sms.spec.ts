import { expect, test } from "@playwright/test";

import { TomaDeHuellasAdapter } from "../../src/adapters/toma-de-huellas-adapter.js";
import { AppointmentIntent, PageState, RunOutcome } from "../../src/domain/index.js";
import {
  createTomaDeHuellasHandlers,
  type VerifiedPageHandler,
} from "../../src/handlers/index.js";
import {
  HandlerRegistry,
  emptyCapabilities,
  markCapability,
} from "../../src/recognition/index.js";
import {
  fillBarcelonaSmsCode,
  isBarcelonaSmsCodeRequired,
} from "../../src/sms/barcelona-sms-verification.js";

test("detects whether Paso 9 actually requires an SMS code", async ({ page }) => {
  await page.setContent(`
    <label for="codigoPersonal">Código personal recibido por SMS</label>
    <input id="codigoPersonal" name="codigoSMS" inputmode="numeric">
    <button id="btnConfirmar">Confirmar</button>
  `);
  await expect(isBarcelonaSmsCodeRequired(page)).resolves.toBe(true);

  await page.setContent(`
    <h1>Verifique los datos de la cita</h1>
    <label><input type="checkbox">Estoy conforme con los datos</label>
    <button id="btnConfirmar">Confirmar</button>
  `);
  await expect(isBarcelonaSmsCodeRequired(page)).resolves.toBe(false);
});

test("fills the Barcelona personal SMS code without confirming the appointment", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <h1>Verifique los datos de la cita</h1>
      <label for="codigoPersonal">Introduzca el CÓDIGO personal recibido en su teléfono móvil</label>
      <input id="codigoPersonal" name="codigoSMS" inputmode="numeric">
      <label><input id="conforme" type="checkbox" required>
        Estoy conforme con la información mostrada en pantalla
      </label>
      <label><input id="correo" type="checkbox" required>
        Deseo recibir un correo electrónico con los datos de mi cita
      </label>
      <button id="btnConfirmar" type="button">Confirmar</button>
    </main>
    <script>
      window.confirmClicks = 0;
      document.querySelector("#btnConfirmar").addEventListener("click", () => {
        window.confirmClicks += 1;
      });
    </script>
  `);

  await fillBarcelonaSmsCode(page, "381944");

  await expect(page.locator("#codigoPersonal")).toHaveValue("381944");
  await expect(page.locator("#conforme")).not.toBeChecked();
  await expect(page.locator("#correo")).not.toBeChecked();
  expect(await page.evaluate(
    () => (window as unknown as { confirmClicks: number }).confirmClicks,
  )).toBe(0);
});

test("uses the provider number on every province contact page", async ({ page }) => {
  await page.setContent(`
    <main>
      <label for="phone">Teléfono móvil</label><input id="phone" name="txtTelefonoCitado">
      <label for="email">Correo electrónico</label><input id="email" name="emailUNO">
      <label for="emailRepeat">Repita Correo electrónico</label><input id="emailRepeat" name="emailDOS">
      <button id="next">Siguiente</button>
    </main>
  `);
  let providerCalls = 0;
  const contactPhoneProvider = async () => {
    providerCalls += 1;
    return "653276494";
  };
  const registry = new HandlerRegistry(createTomaDeHuellasHandlers({
    page,
    bookingCase: {
      caseId: "case-1",
      provincePreference: "Madrid",
      procedure: "POLICÍA-TOMA DE HUELLAS",
      email: "applicant@example.test",
      phone: "000000000",
    } as never,
    runId: "run-1",
    selectedSlot: { remember: () => undefined },
    finalSubmitDispatcher: {
      binding: { caseId: "case-1", runId: "run-1" },
      dispatch: async <T>(command: { perform(): Promise<T> }) => command.perform(),
    } as never,
    contactPhoneProvider,
  }));
  const capabilities = markCapability(
    emptyCapabilities(),
    "contactFields",
    "test:contact",
  );
  const handler = registry.resolve(
    PageState.CONTACT,
    capabilities,
    "POLICÍA-TOMA DE HUELLAS",
  );

  await handler.execute({
    state: PageState.CONTACT,
    capabilities,
    procedure: "POLICÍA-TOMA DE HUELLAS",
  });

  expect(providerCalls).toBe(1);
  await expect(page.locator("#phone")).toHaveValue("653276494");
  await expect(page.locator("#emailRepeat")).toHaveValue("applicant@example.test");
});

test("waits for the ICP contact controls to become visible and resolves txtMailCitado", async ({ page }) => {
  await page.setContent(`
    <main>
      <fieldset id="contact" style="display: none">
        <label for="txtTelefonoCitado">Teléfono<span>Campo obligatorio</span></label>
        <input id="txtTelefonoCitado" name="txtTelefonoCitado" type="tel">
        <label for="primaryEmail">Correo electrónico<span>Campo obligatorio</span></label>
        <input id="primaryEmail" name="txtMailCitado" type="email">
        <label for="emailDOS">Repite Correo electrónico<span>Campo obligatorio</span></label>
        <input id="emailDOS" name="emailDOS" type="email">
        <input id="btnSiguiente" type="button" value="Siguiente">
      </fieldset>
    </main>
    <script>
      setTimeout(() => { document.querySelector('#contact').style.display = 'block'; }, 80);
    </script>
  `);
  const capabilities = markCapability(
    emptyCapabilities(),
    "contactFields",
    "test:contact",
  );
  const handler = new HandlerRegistry(createTomaDeHuellasHandlers({
    page,
    bookingCase: {
      caseId: "case-contact-ready",
      provincePreference: "Alicante",
      procedure: "POLICÍA-TOMA DE HUELLAS",
      email: "applicant@example.test",
      phone: "600000000",
    } as never,
    runId: "run-contact-ready",
    selectedSlot: { remember: () => undefined },
    finalSubmitDispatcher: {
      binding: { caseId: "case-contact-ready", runId: "run-contact-ready" },
      dispatch: async <T>(command: { perform(): Promise<T> }) => command.perform(),
    } as never,
  })).resolve(
    PageState.CONTACT,
    capabilities,
    "POLICÍA-TOMA DE HUELLAS",
  ) as VerifiedPageHandler;

  await expect(handler.verifyPrecondition({
    state: PageState.CONTACT,
    capabilities,
    procedure: "POLICÍA-TOMA DE HUELLAS",
  })).resolves.toBe(true);
});

test("uses the same readiness window when identity controls render after recognition", async ({ page }) => {
  await page.setContent(`
    <main>
      <fieldset id="identity" style="display: none">
        <label for="txtIdCitado">NIE</label>
        <input id="txtIdCitado" name="txtIdCitado">
        <label for="txtDesCitado">Nombre y apellidos</label>
        <input id="txtDesCitado" name="txtDesCitado">
        <input id="accept" type="button" value="Aceptar">
      </fieldset>
    </main>
  `);
  const capabilities = markCapability(
    emptyCapabilities(),
    "identityFields",
    "test:identity",
  );
  const handler = new HandlerRegistry(createTomaDeHuellasHandlers({
    page,
    bookingCase: {
      caseId: "case-identity-ready",
      procedure: "POLICÍA-TOMA DE HUELLAS",
    } as never,
    runId: "run-identity-ready",
    selectedSlot: { remember: () => undefined },
    finalSubmitDispatcher: {
      binding: { caseId: "case-identity-ready", runId: "run-identity-ready" },
      dispatch: async <T>(command: { perform(): Promise<T> }) => command.perform(),
    } as never,
  })).resolve(
    PageState.IDENTITY,
    capabilities,
    "POLICÍA-TOMA DE HUELLAS",
  ) as VerifiedPageHandler;

  await page.evaluate(() => {
    setTimeout(() => {
      document.querySelector<HTMLElement>("#identity")!.style.display = "block";
    }, 3_000);
  });

  await expect(handler.verifyPrecondition({
    state: PageState.IDENTITY,
    capabilities,
    procedure: "POLICÍA-TOMA DE HUELLAS",
  })).resolves.toBe(true);
});

test("waits for a recognized identity form to become enabled before treating it as ready", async ({ page }) => {
  await page.setContent(`
    <main>
      <label for="txtIdCitado">NIE</label>
      <input id="txtIdCitado" name="txtIdCitado" disabled>
      <label for="txtDesCitado">Nombre y apellidos</label>
      <input id="txtDesCitado" name="txtDesCitado" disabled>
      <input id="accept" type="button" value="Aceptar" disabled>
    </main>
  `);
  const capabilities = markCapability(emptyCapabilities(), "identityFields", "test:identity");
  const handler = new HandlerRegistry(createTomaDeHuellasHandlers({
    page,
    bookingCase: { caseId: "case-identity-enabled", procedure: "POLICÍA-TOMA DE HUELLAS" } as never,
    runId: "run-identity-enabled",
    selectedSlot: { remember: () => undefined },
    finalSubmitDispatcher: {
      binding: { caseId: "case-identity-enabled", runId: "run-identity-enabled" },
      dispatch: async <T>(command: { perform(): Promise<T> }) => command.perform(),
    } as never,
  })).resolve(PageState.IDENTITY, capabilities, "POLICÍA-TOMA DE HUELLAS") as VerifiedPageHandler;

  await page.evaluate(() => {
    setTimeout(() => {
      for (const control of document.querySelectorAll<HTMLInputElement>("input")) {
        control.disabled = false;
      }
    }, 3_000);
  });

  await expect(handler.verifyPrecondition({
    state: PageState.IDENTITY,
    capabilities,
    procedure: "POLICÍA-TOMA DE HUELLAS",
  })).resolves.toBe(true);
  await expect(page.locator("#accept")).toBeEnabled();
});

test("treats an autonomous recognized contact form that never becomes usable as a route failure", async ({ page }) => {
  await page.setContent(`
    <main>
      <label for="emailUNO">Correo electrónico</label>
      <input id="emailUNO" name="txtMailCitado" type="email">
    </main>
  `);
  const caseId = "case-contact-unresolved";
  const runId = "run-contact-unresolved";
  const adapter = new TomaDeHuellasAdapter({
    session: {
      binding: { caseId, runId },
      assertBinding: () => undefined,
      page: async () => page,
      rememberSelectedSlot: () => undefined,
    } as never,
    bookingCase: {
      caseId,
      procedure: "POLICÍA-TOMA DE HUELLAS",
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      email: "applicant@example.test",
      phone: "600000000",
    } as never,
    finalSubmitDispatcher: {
      binding: { caseId, runId },
      dispatch: async () => { throw new Error("final submit must not run"); },
    } as never,
  });

  await expect(adapter.run({
    maxTransitions: 1,
    deadlineMs: 5_000,
    maxStateDwellMs: 500,
    maxNoProgress: 1,
  })).resolves.toMatchObject({
    outcome: RunOutcome.FLOW_STALLED,
    finalState: PageState.CONTACT,
    reason: "CONTACT_CONTROLS_TIMEOUT",
  });
});

test("keeps a manual run-until checkpoint open when contact controls never become usable", async ({ page }) => {
  await page.setContent(`
    <main>
      <label for="emailUNO">Correo electrónico</label>
      <input id="emailUNO" name="txtMailCitado" type="email">
    </main>
  `);
  const caseId = "case-contact-manual";
  const runId = "run-contact-manual";
  const adapter = new TomaDeHuellasAdapter({
    session: {
      binding: { caseId, runId }, assertBinding: () => undefined,
      page: async () => page, rememberSelectedSlot: () => undefined,
    } as never,
    bookingCase: {
      caseId, procedure: "POLICÍA-TOMA DE HUELLAS", appointmentIntent: AppointmentIntent.CREATE_NEW,
    } as never,
    finalSubmitDispatcher: { binding: { caseId, runId }, dispatch: async () => { throw new Error("final submit must not run"); } } as never,
    runUntil: "REVIEW",
  });

  await expect(adapter.run({
    maxTransitions: 1,
    deadlineMs: 5_000,
    maxStateDwellMs: 500,
    maxNoProgress: 1,
  })).resolves.toMatchObject({
    outcome: RunOutcome.ACTION_REQUIRED,
    finalState: PageState.CONTACT,
    reason: "RUN_UNTIL_CONTACT_CONTROLS_UNRESOLVED",
  });
});

test("checks the two Paso 9 agreements through the final-submit dispatcher", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <h1>Verifique los datos de la cita</h1>
      <label><input id="conforme" type="checkbox">
        Estoy conforme con la informaci&oacute;n mostrada en pantalla
      </label>
      <label><input id="correo" type="checkbox">
        Deseo recibir un correo electr&oacute;nico con los datos de mi cita
      </label>
      <button id="btnConfirmar" type="button">Confirmar</button>
    </main>
    <script>
      window.confirmClicks = 0;
      document.querySelector("#btnConfirmar").addEventListener("click", () => {
        window.confirmClicks += 1;
      });
    </script>
  `);
  let dispatchCalls = 0;
  const registry = new HandlerRegistry(createTomaDeHuellasHandlers({
    page,
    bookingCase: {
      caseId: "case-1",
      provincePreference: "Barcelona",
      procedure: "POLICIA-TOMA DE HUELLAS",
      appointmentIntent: "CREATE_NEW",
    } as never,
    runId: "run-1",
    selectedSlot: { remember: () => undefined },
    finalSubmitDispatcher: {
      binding: { caseId: "case-1", runId: "run-1" },
      dispatch: async <T>(command: { perform(): Promise<T> }) => {
        dispatchCalls += 1;
        return command.perform();
      },
    } as never,
  }));
  const capabilities = markCapability(
    emptyCapabilities(),
    "reviewSummary",
    "test:review",
  );
  const handler = registry.resolve(
    PageState.REVIEW,
    capabilities,
    "POLICIA-TOMA DE HUELLAS",
  );

  await handler.execute({
    state: PageState.REVIEW,
    capabilities,
    procedure: "POLICIA-TOMA DE HUELLAS",
  });

  await expect(page.locator("#conforme")).toBeChecked();
  await expect(page.locator("#correo")).toBeChecked();
  expect(dispatchCalls).toBe(1);
  expect(await page.evaluate(
    () => (window as unknown as { confirmClicks: number }).confirmClicks,
  )).toBe(1);
});
