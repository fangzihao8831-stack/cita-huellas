import { expect, test } from "@playwright/test";

import { PageState } from "../../src/domain/index.js";
import { createTomaDeHuellasHandlers } from "../../src/handlers/index.js";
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
