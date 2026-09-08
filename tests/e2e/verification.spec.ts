import { expect, test } from "@playwright/test";

import { createTomaDeHuellasHandlers, findEarliestSlot } from "../../src/handlers/index.js";
import { AppointmentIntent, PageState } from "../../src/domain/index.js";
import {
  advanceAfterVerification,
  discardVerification,
  fillVerificationAnswer,
  reloadVerificationChallenge,
  verification,
  type VerificationAppointmentSelection,
} from "../../src/interaction/verification.js";
import {
  CapabilityExtractor,
  HandlerRegistry,
  emptyCapabilities,
  hasCapability,
  markCapability,
} from "../../src/recognition/index.js";

const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function handlerDependencies(
  page: Parameters<typeof createTomaDeHuellasHandlers>[0]["page"],
  captureFilled: (label: string) => Promise<void>,
) {
  return {
    page,
    bookingCase: {
      caseId: "case-filled",
      procedure: "POLICÍA-TOMA DE HUELLAS",
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      acceptableOffices: [],
      acceptableDates: [],
      acceptableTimeRanges: [],
      documentType: "NIE",
      documentNumber: "X1234567A",
      fullName: "Applicant Name",
      nationality: "España",
      email: "applicant@example.test",
      phone: "600000000",
    } as never,
    runId: "run-filled",
    selectedSlot: { remember: () => undefined },
    finalSubmitDispatcher: {
      binding: { caseId: "case-filled", runId: "run-filled" },
      dispatch: async <T>(command: { perform(): Promise<T> }) => command.perform(),
    } as never,
    captureFilled,
    actionDelayMs: 0,
  };
}

test("captures identity fields after filling and before continuing", async ({ page }) => {
  await page.setContent(`
    <input id="txtIdCitado"><input id="txtDesCitado">
    <button id="accept">Aceptar</button>
    <script>window.continued = false; accept.onclick = () => window.continued = true;</script>
  `);
  const snapshots: unknown[] = [];
  const captureFilled = async (label: string) => {
    snapshots.push({
      label,
      document: await page.locator("#txtIdCitado").inputValue(),
      name: await page.locator("#txtDesCitado").inputValue(),
      continued: await page.evaluate(() => (window as unknown as { continued: boolean }).continued),
    });
  };
  const capabilities = markCapability(emptyCapabilities(), "identityFields", "test");
  const handler = new HandlerRegistry(createTomaDeHuellasHandlers(
    handlerDependencies(page, captureFilled),
  )).resolve(PageState.IDENTITY, capabilities, "POLICÍA-TOMA DE HUELLAS");

  await handler.execute({ state: PageState.IDENTITY, capabilities, procedure: "POLICÍA-TOMA DE HUELLAS" });

  expect(snapshots).toEqual([{
    label: "identity-filled",
    document: "X1234567A",
    name: "APPLICANT NAME",
    continued: false,
  }]);
});

test("captures contact fields after filling and before continuing", async ({ page }) => {
  await page.setContent(`
    <input id="txtEmailCitado" type="email"><input id="emailDOS" type="email">
    <input id="txtTelefonoCitado" type="tel"><button id="btnSiguiente">Siguiente</button>
    <script>window.continued = false; btnSiguiente.onclick = () => window.continued = true;</script>
  `);
  const snapshots: unknown[] = [];
  const captureFilled = async (label: string) => {
    snapshots.push({
      label,
      email: await page.locator("#txtEmailCitado").inputValue(),
      repeat: await page.locator("#emailDOS").inputValue(),
      phone: await page.locator("#txtTelefonoCitado").inputValue(),
      continued: await page.evaluate(() => (window as unknown as { continued: boolean }).continued),
    });
  };
  const capabilities = markCapability(emptyCapabilities(), "contactFields", "test");
  const handler = new HandlerRegistry(createTomaDeHuellasHandlers(
    handlerDependencies(page, captureFilled),
  )).resolve(PageState.CONTACT, capabilities, "POLICÍA-TOMA DE HUELLAS");

  await handler.execute({ state: PageState.CONTACT, capabilities, procedure: "POLICÍA-TOMA DE HUELLAS" });

  expect(snapshots).toEqual([{
    label: "contact-filled",
    email: "applicant@example.test",
    repeat: "applicant@example.test",
    phone: "600000000",
    continued: false,
  }]);
});

test("captures a completed office selection immediately before continuing", async ({ page }) => {
  await page.setContent(`
    <label for="office">Oficina</label>
    <select id="office"><option value="">Seleccione</option><option value="ANY">Cualquier oficina</option></select>
    <button id="siguiente">Siguiente</button>
    <script>window.continued = false; siguiente.onclick = () => window.continued = true;</script>
  `);
  const snapshots: unknown[] = [];
  const captureFilled = async (label: string) => {
    snapshots.push({
      label,
      office: await page.locator("#office").inputValue(),
      continued: await page.evaluate(() => (window as unknown as { continued: boolean }).continued),
    });
  };
  const capabilities = markCapability(emptyCapabilities(), "officeSelection", "test");
  const handler = new HandlerRegistry(createTomaDeHuellasHandlers(
    handlerDependencies(page, captureFilled),
  )).resolve(PageState.OFFICE, capabilities, "POLICÍA-TOMA DE HUELLAS");

  await handler.execute({ state: PageState.OFFICE, capabilities, procedure: "POLICÍA-TOMA DE HUELLAS" });

  expect(snapshots).toEqual([
    {
      label: "office-options-expanded",
      office: "",
      continued: false,
    },
    {
      label: "office-filled",
      office: "ANY",
      continued: false,
    },
  ]);
});

test("captures every office option as an expanded in-page list before selecting", async ({ page }) => {
  await page.setContent(`
    <label for="office">Seleccione Oficina</label>
    <select id="office">
      <option value="">Seleccione</option>
      <option value="VIC">CNP COMISARIA VIC</option>
      <option value="BADALONA">CNP COMISARIA BADALONA</option>
    </select>
    <button id="siguiente">Siguiente</button>
  `);
  const snapshots: unknown[] = [];
  const captureFilled = async (label: string) => {
    snapshots.push({
      label,
      expandedOptions: await page.locator('[data-cita-office-options] [role="option"]')
        .allTextContents(),
    });
  };
  const capabilities = markCapability(emptyCapabilities(), "officeSelection", "test");
  const handler = new HandlerRegistry(createTomaDeHuellasHandlers(
    handlerDependencies(page, captureFilled),
  )).resolve(PageState.OFFICE, capabilities, "POLICÍA-TOMA DE HUELLAS");

  await handler.execute({ state: PageState.OFFICE, capabilities, procedure: "POLICÍA-TOMA DE HUELLAS" });

  expect(snapshots[0]).toEqual({
    label: "office-options-expanded",
    expandedOptions: ["Seleccione", "CNP COMISARIA VIC", "CNP COMISARIA BADALONA"],
  });
  await expect(page.locator('[data-cita-office-options]')).toHaveCount(0);
});

test("captures all ordinary appointment times before selecting one", async ({ page }) => {
  await page.setContent(`
    <label><input name="rdbCita" type="radio" value="LATE"> 11/11/2026 12:00</label>
    <label><input name="rdbCita" type="radio" value="EARLY"> 10/11/2026 10:00</label>
    <button id="btnSiguiente">Siguiente</button>
  `);
  const snapshots: unknown[] = [];
  const captureFilled = async (label: string) => {
    snapshots.push({
      label,
      text: await page.locator("body").innerText(),
      checked: await page.locator('input[name="rdbCita"]:checked').count(),
    });
  };
  const capabilities = markCapability(emptyCapabilities(), "slotList", "test");
  const handler = new HandlerRegistry(createTomaDeHuellasHandlers(
    handlerDependencies(page, captureFilled),
  )).resolve(PageState.SLOT, capabilities, "POLICÍA-TOMA DE HUELLAS");

  await handler.execute({ state: PageState.SLOT, capabilities, procedure: "POLICÍA-TOMA DE HUELLAS" });

  expect(snapshots[0]).toMatchObject({
    label: "slot-options-visible",
    checked: 0,
  });
  expect((snapshots[0] as { text: string }).text).toContain("11/11/2026 12:00");
  expect((snapshots[0] as { text: string }).text).toContain("10/11/2026 10:00");
});

test("selects the earliest date before comparing the appointment time", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <article><div>17/09/2026</div><div>09:45</div><input name="rdbCita" type="radio" value="SLOT-2"></article>
      <article><div>16/09/2026</div><div>10:45</div><input name="rdbCita" type="radio" value="SLOT-1"></article>
      <article><div>18/09/2026</div><div>09:30</div><input name="rdbCita" type="radio" value="SLOT-3"></article>
    </main>
  `);

  const slot = await findEarliestSlot(page.getByRole("radio"), {
    acceptableDates: [],
    acceptableTimeRanges: [],
  });
  await slot.check();

  await expect(page.getByRole("radio").nth(1)).toBeChecked();
  expect(await slot.getAttribute("value")).toBe("SLOT-1");
});

test("ranks ordinary slots by shared preference tier before chronology", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <label><input name="rdbCita" type="radio" value="OUTSIDE-OTHER"> 05/10/2026 14:00</label>
      <label><input name="rdbCita" type="radio" value="OUTSIDE-IDEAL"> 05/10/2026 10:00</label>
      <label><input name="rdbCita" type="radio" value="IDEAL-OTHER"> 06/10/2026 14:00</label>
      <label><input name="rdbCita" type="radio" value="IDEAL-IDEAL"> 06/10/2026 10:00</label>
    </main>
  `);

  const slot = await findEarliestSlot(page.getByRole("radio"), {
    acceptableDates: [],
    acceptableTimeRanges: [],
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-06",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(await slot.getAttribute("value")).toBe("IDEAL-IDEAL");
});

test("allows an ideal-date ordinary slot when its horario is outside the preferred range", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <label><input name="rdbCita" type="radio" value="IDEAL-OTHER"> 06/10/2026 14:00</label>
      <label><input name="rdbCita" type="radio" value="OUTSIDE-IDEAL"> 08/10/2026 10:00</label>
    </main>
  `);

  const slot = await findEarliestSlot(page.getByRole("radio"), {
    acceptableDates: ["2026-10-06"],
    acceptableTimeRanges: [{ start: "09:00", end: "11:00" }],
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-06",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(await slot.getAttribute("value")).toBe("IDEAL-OTHER");
});

test("does not select an ordinary slot whose date or time cannot be parsed", async ({
  page,
}) => {
  await page.setContent(`
    <main><label><input name="rdbCita" type="radio" value="UNKNOWN"> Slot sin fecha ni hora</label></main>
  `);

  await expect(findEarliestSlot(page.getByRole("radio"), {
    acceptableDates: [],
    acceptableTimeRanges: [],
  })).rejects.toThrow(/no slot satisfies/i);
});

test("keeps ordinary verification independent of a Barcelona calendar", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
    </main>
  `);

  const captured = await verification(page, {
    timeoutMs: 500,
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-08",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(captured).not.toBeNull();
  discardVerification(captured);
});

test("captures Asturias CAPTCHA without scanning its ordinary datepicker or changing selected time", async ({ page }) => {
  await page.setContent(`
    <main>
      <label><input id="cita1" name="rdbCita" type="radio" checked>28/10/2026</label>
      <select id="txtHora"><option selected>11:45</option><option>12:00</option></select>
      <input id="fechaSeleccionada" value="28/10/2026">
      <table class="ui-datepicker-calendar"><tbody><tr>
        <td data-year="2026" data-month="8"><a href="#">9</a></td>
      </tr></tbody></table>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
      <input id="btnSiguiente" type="button" value="Siguiente">
    </main>
    <script>window.calendarClicks=0; document.querySelector('.ui-datepicker-calendar a').onclick=()=>{window.calendarClicks++;};</script>
  `);
  let screenshots = 0;
  const captured = await verification(page, {
    timeoutMs: 500,
    appointmentWindow: { dateFrom: "2026-09-02", dateTo: "2026-09-09", dailyTimeRanges: [{ start: "12:00", end: "23:59" }] },
    onSlotOptionsVisible: async () => { screenshots++; },
  });
  expect(captured).not.toBeNull();
  expect(screenshots).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as unknown as { calendarClicks: number }).calendarClicks)).toBe(0);
  await expect(page.locator('#cita1')).toBeChecked();
  await expect(page.locator('#txtHora')).toHaveValue('11:45');
  discardVerification(captured);
});

test("captures visible slots before a Barcelona calendar preparation failure", async ({ page }) => {
  await page.setContent(`
    <table class="ui-datepicker-calendar"><tbody><tr>
      <td data-year="2026" data-month="9"><a href="#">6</a></td>
    </tr></tbody></table>
    <table id="VistaMapa_Datatable"><thead><tr><th></th><th class="colFecha0">05/10/2026</th></tr></thead>
    <tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button">LIBRE</a></td></tr></tbody></table>
  `);
  let screenshots = 0;
  await expect(verification(page, {
    timeoutMs: 100,
    appointmentWindow: { dateFrom: "2026-10-06", dateTo: "2026-10-06", dailyTimeRanges: [{ start: "09:00", end: "11:00" }] },
    onSlotOptionsVisible: async () => { screenshots++; },
  })).rejects.toMatchObject({ code: "VERIFICATION_CALENDAR_DATE_INCOMPLETE" });
  expect(screenshots).toBe(1);
});

test("keeps the verification image in memory and zeroes it after use", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <h1>Verificacion humana</h1>
      <p>Introduzca el codigo de verificacion</p>
      <img
        id="verificationImage"
        alt="Codigo CAPTCHA"
        width="220"
        height="80"
        src="data:image/png;base64,${ONE_PIXEL_PNG}"
      >
      <input name="captcha" aria-label="Codigo de verificacion">
    </main>
  `);
  const result = await verification(page);

  expect(result).toMatchObject({
    source: "IMAGE",
  });
  expect(result?.width).toBeGreaterThanOrEqual(200);
  expect(result?.height).toBeGreaterThanOrEqual(70);
  expect(readPngSize(result!.image)).toEqual({ width: 220, height: 80 });
  expect(result?.bytes).toBeGreaterThan(8);
  expect(result?.image.subarray(0, 8)).toEqual(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  const image = result!.image;
  discardVerification(result);
  expect(image.every((value) => value === 0)).toBe(true);
});

test("ignores CAPTCHA audio and reload controls", async ({ page }) => {
  await page.setContent(`
    <main>
      <p>Codigo de verificacion</p>
      <img class="icoCaptcha" alt="Escuchar pista sonora" style="width:155px;height:18px">
      <img class="icoCaptcha" alt="Recargar Captcha" style="width:130px;height:18px">
      <img class="img-thumbnail" alt="captcha" width="200" height="50"
        src="data:image/png;base64,${ONE_PIXEL_PNG}">
    </main>
  `);

  const result = await verification(page);

  expect(result).toMatchObject({ source: "IMAGE", width: 200, height: 50 });
  expect(readPngSize(result!.image)).toEqual({ width: 200, height: 50 });
  discardVerification(result);
});

test("uses CSS pixels regardless of browser device scale factor", async ({
  browser,
}) => {
  const context = await browser.newContext({ deviceScaleFactor: 1.5 });
  const page = await context.newPage();
  await page.setContent(`
    <p>Codigo de verificacion</p>
    <img alt="captcha" width="200" height="50"
      src="data:image/png;base64,${ONE_PIXEL_PNG}">
  `);

  const result = await verification(page);

  expect(readPngSize(result!.image)).toEqual({ width: 200, height: 50 });
  discardVerification(result);
  await context.close();
});

test("keeps the natural CAPTCHA size when responsive layout shrinks it", async ({
  page,
}) => {
  const responsiveImage = encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="50">' +
      '<rect width="200" height="50" fill="white"/>' +
      '<text x="10" y="32" font-size="24">AB12</text></svg>',
  );
  await page.setContent(`
    <p>Codigo de verificacion</p>
    <img alt="captcha" style="width:154px;height:38px"
      src="data:image/svg+xml,${responsiveImage}">
  `);

  const result = await verification(page);

  expect(result).toMatchObject({ width: 200, height: 50 });
  expect(readPngSize(result!.image)).toEqual({ width: 200, height: 50 });
  discardVerification(result);
});

test("captures a canvas found from nearby verification text", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <section>
        <p>Codigo de verificacion</p>
        <canvas width="180" height="60"></canvas>
      </section>
    </main>
  `);
  await page.locator("canvas").evaluate((canvas) => {
    const context = (canvas as HTMLCanvasElement).getContext("2d");
    context?.fillRect(0, 0, 180, 60);
  });

  const result = await verification(page);

  expect(result).toMatchObject({
    source: "CANVAS",
    width: 180,
    height: 60,
  });
  discardVerification(result);
});

test("captures the smallest verification block when it has no image element", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <section style="width: 240px; padding: 8px">
        <p>Introduzca el codigo de verificacion</p>
        <strong style="font-size: 24px">AB12</strong>
        <input aria-label="Codigo">
      </section>
    </main>
  `);

  const result = await verification(page);

  expect(result).toMatchObject({ source: "CONTAINER" });
  expect(result?.width).toBeGreaterThanOrEqual(240);
  expect(result?.height).toBeGreaterThan(40);
  discardVerification(result);
});

test("returns null when no verification visual exists", async ({
  page,
}) => {
  await page.setContent("<main><h1>Seleccion de oficina</h1></main>");

  await expect(
    verification(page, { timeoutMs: 0 }),
  ).resolves.toBeNull();
});

test("fills an accepted five-character answer without submitting", async ({
  page,
}) => {
  await page.setContent(`
    <form>
      <input id="captcha" name="txtCaptcha">
      <button type="submit">Continuar</button>
    </form>
    <script>
      window.submitCount = 0;
      document.querySelector("form").addEventListener("submit", (event) => {
        event.preventDefault();
        window.submitCount += 1;
      });
    </script>
  `);

  const result = await fillVerificationAnswer(page, {
    answer: "5hfm8",
    confidence: 0.996938,
    accepted: true,
    review: false,
  });

  expect(result).toEqual({
    answer: "5hfm8",
    selector: "#captcha",
    immediateValue: "5hfm8",
    settledValue: "5hfm8",
  });
  await expect(page.locator("#captcha")).toHaveValue("5hfm8");
  expect(
    await page.evaluate(
      () => (window as unknown as { submitCount: number }).submitCount,
    ),
  ).toBe(0);
});

test("prefers #captcha over input[name=txtCaptcha]", async ({ page }) => {
  await page.setContent(`
    <input name="txtCaptcha">
    <input id="captcha">
  `);

  await fillVerificationAnswer(page, {
    answer: "A1B2C",
    confidence: 1,
    accepted: true,
    review: false,
  });

  await expect(page.locator("#captcha")).toHaveValue("A1B2C");
  await expect(page.locator('input[name="txtCaptcha"]')).toHaveValue("");
});

test('fills input[name="txtCaptcha"] when #captcha is absent', async ({
  page,
}) => {
  await page.setContent('<input name="txtCaptcha">');

  const result = await fillVerificationAnswer(page, {
    answer: "A1B2C",
    confidence: 1,
    accepted: true,
    review: false,
  });

  expect(result.selector).toBe('input[name="txtCaptcha"]');
  await expect(page.locator('input[name="txtCaptcha"]')).toHaveValue("A1B2C");
});

test("captures the verification form only after the answer remains stable", async ({ page }) => {
  await page.setContent('<input id="captcha">');
  const observedValues: string[] = [];

  await fillVerificationAnswer(page, {
    answer: "A1B2C",
    confidence: 1,
    accepted: true,
    review: false,
  }, {
    onFilled: async () => {
      observedValues.push(await page.locator("#captcha").inputValue());
    },
  });

  expect(observedValues).toEqual(["A1B2C"]);
});

test("a verification diagnostic capture failure does not fail a valid fill", async ({ page }) => {
  await page.setContent('<input id="captcha">');

  await expect(fillVerificationAnswer(page, {
    answer: "A1B2C",
    confidence: 1,
    accepted: true,
    review: false,
  }, {
    onFilled: async () => {
      throw new Error("diagnostic capture failed");
    },
  })).resolves.toMatchObject({ settledValue: "A1B2C" });
});

test("waits briefly for the verification input to appear", async ({ page }) => {
  await page.setContent(`
    <main></main>
    <script>
      setTimeout(() => {
        const input = document.createElement("input");
        input.id = "captcha";
        document.querySelector("main").append(input);
      }, 50);
    </script>
  `);

  await fillVerificationAnswer(page, {
    answer: "A1B2C",
    confidence: 1,
    accepted: true,
    review: false,
  });

  await expect(page.locator("#captcha")).toHaveValue("A1B2C");
});

test("does not fill a model-rejected answer", async ({ page }) => {
  await page.setContent('<input id="captcha">');

  const operation = fillVerificationAnswer(page, {
    answer: "5hfm8",
    confidence: 0.2,
    accepted: false,
    review: true,
  });

  await expect(operation).rejects.toMatchObject({
    name: "VerificationWorkflowError",
    code: "VERIFICATION_MODEL_REJECTED",
  });
  await expect(page.locator("#captcha")).toHaveValue("");
});

test("reloads a rejected captcha and waits for the image to change", async ({
  page,
}) => {
  const reloadedCaptcha =
    "data:image/svg+xml," +
    encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="50"><text y="30">NEW12</text></svg>');
  await page.setContent(`
    <form>
      <img alt="captcha" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <a href="#" title="Recargar Captcha"><img alt="Recargar Captcha"></a>
      <input id="captcha">
      <button type="submit">Continuar</button>
    </form>
    <script>
      window.reloadCount = 0;
      window.submitCount = 0;
      document.querySelector('a[title="Recargar Captcha"]').addEventListener("click", (event) => {
        event.preventDefault();
        window.reloadCount += 1;
        document.querySelector('img[alt="captcha"]').src = ${JSON.stringify(reloadedCaptcha)};
      });
      document.querySelector("form").addEventListener("submit", (event) => {
        event.preventDefault();
        window.submitCount += 1;
      });
    </script>
  `);

  await reloadVerificationChallenge(page);

  expect(await page.locator('img[alt="captcha"]').getAttribute("src"))
    .toBe(reloadedCaptcha);
  expect(await page.evaluate(
    () => (window as unknown as { reloadCount: number }).reloadCount,
  )).toBe(1);
  expect(await page.evaluate(
    () => (window as unknown as { submitCount: number }).submitCount,
  )).toBe(0);
});

test("restores the appointment date, time, and slot after a CAPTCHA refresh redraws them", async ({
  page,
}) => {
  const reloadedCaptcha =
    "data:image/svg+xml," +
    encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="50"><text y="30">NEW12</text></svg>');
  await page.setContent(`
    <form>
      <section id="booking">
        <label for="fecha">Fecha de la cita</label>
        <select id="fecha" name="fecha">
          <option value="">Seleccione una fecha</option>
          <option value="2026-09-16" selected>16/09/2026</option>
        </select>
        <label for="hora">Hora de la cita</label>
        <select id="hora" name="hora">
          <option value="">Seleccione una hora</option>
          <option value="10:45" selected>10:45</option>
        </select>
        <label><input id="slot" name="rdbCita" type="radio" value="SLOT-1" checked> 16/09/2026 10:45</label>
      </section>
      <img alt="captcha" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <a href="#" title="Recargar Captcha">Recargar Captcha</a>
      <input id="captcha">
    </form>
    <script>
      document.querySelector('a[title="Recargar Captcha"]').addEventListener("click", (event) => {
        event.preventDefault();
        document.querySelector("#booking").innerHTML =
          '<label for="fecha">Fecha de la cita</label>' +
          '<select id="fecha" name="fecha">' +
          '<option value="">Seleccione una fecha</option>' +
          '<option value="2026-09-16">16/09/2026</option>' +
          '</select>' +
          '<label for="hora">Hora de la cita</label>' +
          '<select id="hora" name="hora">' +
          '<option value="">Seleccione una hora</option>' +
          '<option value="10:45">10:45</option>' +
          '</select>' +
          '<label><input id="slot" name="rdbCita" type="radio" value="SLOT-1"> 16/09/2026 10:45</label>';
        document.querySelector('img[alt="captcha"]').src = ${JSON.stringify(reloadedCaptcha)};
      });
    </script>
  `);

  await reloadVerificationChallenge(page);

  await expect(page.locator("#fecha")).toHaveValue("2026-09-16");
  await expect(page.locator("#hora")).toHaveValue("10:45");
  await expect(page.locator("#slot")).toBeChecked();
});

test("reports when Recargar Captcha does not produce a new image", async ({
  page,
}) => {
  await page.setContent(`
    <img alt="captcha" src="data:image/png;base64,${ONE_PIXEL_PNG}">
    <a href="#" title="Recargar Captcha">Recargar Captcha</a>
  `);

  await expect(
    reloadVerificationChallenge(page, { timeoutMs: 50 }),
  ).rejects.toMatchObject({
    name: "VerificationWorkflowError",
    code: "VERIFICATION_RELOAD_FAILED",
  });
});

test("clicks Siguiente and confirms the selected slot with Sí", async ({
  page,
}) => {
  await page.setContent(`
    <section id="slot">
      <input id="btnSiguiente" type="button" value="Siguiente">
    </section>
    <section id="confirmation" hidden>
      <h2>VAS A RESERVAR LA CITA SELECCIONADA</h2>
      <p>¿Estás seguro?</p>
      <button type="button">Sí</button>
      <button type="button">No</button>
    </section>
    <section id="review" hidden>Debes confirmar los datos de la cita asignada</section>
    <script>
      window.nextCount = 0;
      window.yesCount = 0;
      document.querySelector("#btnSiguiente").addEventListener("click", () => {
        window.nextCount += 1;
        document.querySelector("#confirmation").hidden = false;
      });
      document.querySelector("#confirmation button").addEventListener("click", () => {
        window.yesCount += 1;
        document.querySelector("#slot").hidden = true;
        document.querySelector("#confirmation").hidden = true;
        document.querySelector("#review").hidden = false;
      });
    </script>
  `);

  await advanceAfterVerification(page);

  expect(await page.evaluate(
    () => (window as unknown as { nextCount: number }).nextCount,
  )).toBe(1);
  expect(await page.evaluate(
    () => (window as unknown as { yesCount: number }).yesCount,
  )).toBe(1);
  await expect(page.locator("#review")).toBeVisible();
});

test("submits the earliest matching HUECO table slot after CAPTCHA entry", async ({
  page,
}) => {
  await page.setContent(`
    <form id="appointment">
      <input id="txtIdCita" name="txtIdCita" type="hidden" value="">
      <input id="captcha" name="txtCaptcha" value="c5bbh">
      <table id="VistaMapa_Datatable">
        <thead>
          <tr>
            <th></th>
            <th class="colFecha0">05/10/2026</th>
            <th class="colFecha1">06/10/2026</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>09:00</th>
            <td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td>
            <td class="colFecha1"><a id="HUECO2" role="button" href="#">LIBRE</a></td>
          </tr>
          <tr>
            <th>09:07</th>
            <td class="colFecha0">OCUPADO</td>
            <td class="colFecha1"><a id="HUECO3" role="button" href="#">LIBRE</a></td>
          </tr>
        </tbody>
      </table>
    </form>
    <section id="review" hidden>Revisión de la cita</section>
    <script>
      window.selectedSlot = null;
      for (const slot of document.querySelectorAll('a[id^="HUECO"]')) {
        slot.addEventListener("click", (event) => {
          event.preventDefault();
          window.selectedSlot = slot.id;
          document.querySelector("#txtIdCita").value = slot.id;
          document.querySelector("#appointment").hidden = true;
          document.querySelector("#review").hidden = false;
        });
      }
    </script>
  `);

  await advanceAfterVerification(page, {
    timeoutMs: 2_000,
    acceptableDates: ["2026-10-06"],
    acceptableTimeRanges: [{ start: "09:00", end: "09:10" }],
  });

  expect(await page.evaluate(
    () => (window as unknown as { selectedSlot: string | null }).selectedSlot,
  )).toBe("HUECO2");
  await expect(page.locator("#txtIdCita")).toHaveValue("HUECO2");
  await expect(page.locator("#review")).toBeVisible();
});

test("ranks Barcelona HUECO slots by the shared preference tier", async ({
  page,
}) => {
  await page.setContent(`
    <form id="appointment">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">05/10/2026</th><th class="colFecha1">06/10/2026</th></tr></thead>
        <tbody>
          <tr><th>14:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td><td class="colFecha1"><a id="HUECO2" role="button" href="#">LIBRE</a></td></tr>
          <tr><th>10:00</th><td class="colFecha0"><a id="HUECO3" role="button" href="#">LIBRE</a></td><td class="colFecha1"><a id="HUECO4" role="button" href="#">LIBRE</a></td></tr>
        </tbody>
      </table>
    </form>
    <section id="review" hidden>Revisión de la cita</section>
    <script>
      window.selectedSlot = null;
      for (const slot of document.querySelectorAll('a[id^="HUECO"]')) {
        slot.addEventListener("click", (event) => {
          event.preventDefault();
          window.selectedSlot = slot.id;
          document.querySelector("#appointment").hidden = true;
          document.querySelector("#review").hidden = false;
        });
      }
    </script>
  `);

  let selectedMetadata: {
    readonly date: string;
    readonly time: string;
    readonly preferenceTier: string;
    readonly idealDate: boolean;
    readonly idealTime: boolean;
    readonly slotId?: string;
  } | undefined;
  await advanceAfterVerification(page, {
    timeoutMs: 2_000,
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-06",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
    onSlotSelected: (selection: VerificationAppointmentSelection) => {
      selectedMetadata = selection;
    },
  } as never);

  expect(await page.evaluate(
    () => (window as unknown as { selectedSlot: string | null }).selectedSlot,
  )).toBe("HUECO4");
  expect(selectedMetadata).toEqual({
    date: "2026-10-06",
    time: "10:00",
    preferenceTier: "IDEAL_DATE_IDEAL_TIME",
    idealDate: true,
    idealTime: true,
    slotId: "HUECO4",
  });
});

test("does not swallow required HUECO selection persistence failures", async ({
  page,
}) => {
  await page.setContent(`
    <table id="VistaMapa_Datatable">
      <thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead>
      <tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
    </table>
    <section id="review" hidden>Revisión de la cita</section>
    <script>
      document.querySelector("#HUECO1").addEventListener("click", (event) => {
        event.preventDefault();
        document.querySelector("#review").hidden = false;
      });
    </script>
  `);

  await expect(advanceAfterVerification(page, {
    timeoutMs: 2_000,
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-06",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
    onSlotSelected: () => {
      throw new Error("selection persistence failed");
    },
  } as never)).rejects.toMatchObject({ code: "VERIFICATION_ADVANCE_FAILED" });
});

test("selects a Barcelona HUECO anchor even when it has no explicit ARIA role", async ({
  page,
}) => {
  await page.setContent(`
    <table id="VistaMapa_Datatable">
      <thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead>
      <tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" href="#">LIBRE</a></td></tr></tbody>
    </table>
    <section id="review" hidden>Revisión de la cita</section>
    <script>
      window.selectedSlot = null;
      document.querySelector("#HUECO1").addEventListener("click", (event) => {
        event.preventDefault();
        window.selectedSlot = "HUECO1";
        document.querySelector("#review").hidden = false;
      });
    </script>
  `);

  await advanceAfterVerification(page, {
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-06",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(await page.evaluate(
    () => (window as unknown as { selectedSlot: string | null }).selectedSlot,
  )).toBe("HUECO1");
});

test("allows an ideal-date Barcelona HUECO with another horario", async ({
  page,
}) => {
  await page.setContent(`
    <table id="VistaMapa_Datatable">
      <thead><tr><th></th><th class="colFecha0">06/10/2026</th><th class="colFecha1">08/10/2026</th></tr></thead>
      <tbody><tr><th>14:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td><td class="colFecha1"><a id="HUECO2" role="button" href="#">LIBRE</a></td></tr></tbody>
    </table>
    <section id="review" hidden>Revisión de la cita</section>
    <script>
      window.selectedSlot = null;
      for (const slot of document.querySelectorAll('a[id^="HUECO"]')) {
        slot.addEventListener("click", (event) => {
          event.preventDefault();
          window.selectedSlot = slot.id;
          document.querySelector("#review").hidden = false;
        });
      }
    </script>
  `);

  await advanceAfterVerification(page, {
    timeoutMs: 2_000,
    acceptableDates: ["2026-10-06"],
    acceptableTimeRanges: [{ start: "09:00", end: "11:00" }],
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-06",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(await page.evaluate(
    () => (window as unknown as { selectedSlot: string | null }).selectedSlot,
  )).toBe("HUECO1");
});

test("keeps a displayed outside Barcelona HUECO as fallback when no calendar is exposed", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">05/10/2026</th></tr></thead>
        <tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
    </main>
  `);

  const captured = await verification(page, {
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-08",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(captured).not.toBeNull();
  discardVerification(captured);
});

test("selects the requested Barcelona calendar day before capturing CAPTCHA", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <table class="ui-datepicker-calendar">
        <tbody><tr>
          <td data-handler="selectDay" data-event="click" data-month="9" data-year="2026">
            <a class="ui-state-default" href="#">8</a>
          </td>
          <td class="ui-datepicker-unselectable ui-state-disabled" data-month="9" data-year="2026">
            <span class="ui-state-default">9</span>
          </td>
        </tr></tbody>
      </table>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">05/10/2026</th></tr></thead>
        <tbody><tr><th>09:00</th><td class="colFecha0">
          <a id="HUECO1" role="button" href="#">LIBRE</a>
        </td></tr></tbody>
      </table>
    </main>
    <script>
      window.calendarClicks = 0;
      document.querySelector('[data-handler="selectDay"] a').addEventListener("click", (event) => {
        event.preventDefault();
        window.calendarClicks += 1;
        document.querySelector("th.colFecha0").textContent = "08/10/2026";
        document.querySelector("a[id^=HUECO]").id = "HUECO8";
      });
    </script>
  `);

  const captured = await verification(page, {
    acceptableDates: ["2026-10-08"],
    acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
  });

  expect(await page.evaluate(
    () => (window as unknown as { calendarClicks: number }).calendarClicks,
  )).toBe(1);
  await expect(page.locator("th.colFecha0")).toHaveText("08/10/2026");
  expect(captured).not.toBeNull();
  discardVerification(captured);
});

test("scans configured ideal Barcelona dates before falling back to a displayed outside date", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <table class="ui-datepicker-calendar"><tbody><tr>
        <td data-handler="selectDay" data-month="9" data-year="2026"><a href="#">8</a></td>
      </tr></tbody></table>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">05/10/2026</th></tr></thead>
        <tbody><tr><th id="time">10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
    </main>
    <script>
      window.calendarClicks = 0;
      document.querySelector('[data-handler="selectDay"] a').addEventListener("click", (event) => {
        event.preventDefault();
        window.calendarClicks += 1;
        document.querySelector("th.colFecha0").textContent = "08/10/2026";
      });
    </script>
  `);

  const captured = await verification(page, {
    appointmentWindow: {
      dateFrom: "2026-10-08",
      dateTo: "2026-10-08",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(await page.evaluate(
    () => (window as unknown as { calendarClicks: number }).calendarClicks,
  )).toBe(1);
  await expect(page.locator("th.colFecha0")).toHaveText("08/10/2026");
  discardVerification(captured);
});

test("keeps scanning ideal Barcelona dates when the current ideal slot has another horario", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <table class="ui-datepicker-calendar"><tbody><tr>
        <td data-handler="selectDay" data-month="9" data-year="2026"><a href="#">8</a></td>
      </tr></tbody></table>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead>
        <tbody><tr><th id="time">14:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
    </main>
    <script>
      window.calendarClicks = 0;
      document.querySelector('[data-handler="selectDay"] a').addEventListener("click", (event) => {
        event.preventDefault();
        window.calendarClicks += 1;
        document.querySelector("th.colFecha0").textContent = "08/10/2026";
        document.querySelector("#time").textContent = "10:00";
      });
    </script>
  `);

  const captured = await verification(page, {
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-08",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(await page.evaluate(
    () => (window as unknown as { calendarClicks: number }).calendarClicks,
  )).toBe(1);
  await expect(page.locator("th.colFecha0")).toHaveText("08/10/2026");
  discardVerification(captured);
});

test("globally ranks every scanned Barcelona date and leaves the winning date displayed", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <table class="ui-datepicker-calendar"><tbody><tr>
        <td data-handler="selectDay" data-month="9" data-year="2026"><a href="#">6</a></td>
        <td data-handler="selectDay" data-month="9" data-year="2026"><a href="#">8</a></td>
      </tr></tbody></table>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">05/10/2026</th></tr></thead>
        <tbody><tr><th id="time">10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
    </main>
    <script>
      window.selectedDays = [];
      for (const day of document.querySelectorAll('[data-handler="selectDay"] a')) {
        day.addEventListener("click", (event) => {
          event.preventDefault();
          window.selectedDays.push(day.textContent);
          document.querySelector("th.colFecha0").textContent =
            day.textContent + "/10/2026";
          document.querySelector("#time").textContent = "14:00";
        });
      }
    </script>
  `);

  const evidence: Array<{ date: string; time: string }> = [];
  const captured = await verification(page, {
    appointmentWindow: {
      dateFrom: "2026-10-06",
      dateTo: "2026-10-08",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
    onSlotOptionsVisible: async () => {
      evidence.push({
        date: await page.locator("th.colFecha0").innerText(),
        time: await page.locator("#time").innerText(),
      });
    },
  } as never);

  expect(await page.evaluate(
    () => (window as unknown as { selectedDays: string[] }).selectedDays,
  )).toEqual(["6", "8", "6"]);
  await expect(page.locator("th.colFecha0")).toHaveText("6/10/2026");
  expect(evidence).toEqual([
    { date: "05/10/2026", time: "10:00" },
    { date: "6/10/2026", time: "14:00" },
  ]);
  expect(captured).not.toBeNull();
  discardVerification(captured);
});

test("navigates Barcelona calendar months while scanning the ideal date window", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <a class="ui-datepicker-next" href="#">Siguiente mes</a>
      <table class="ui-datepicker-calendar"><tbody id="calendar"><tr>
        <td data-handler="selectDay" data-month="7" data-year="2026"><a href="#">31</a></td>
      </tr></tbody></table>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">31/08/2026</th></tr></thead>
        <tbody><tr><th id="time">14:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
    </main>
    <script>
      window.monthClicks = 0;
      document.querySelector(".ui-datepicker-next").addEventListener("click", (event) => {
        event.preventDefault();
        window.monthClicks += 1;
        document.querySelector("#calendar").innerHTML =
          '<tr><td data-handler="selectDay" data-month="8" data-year="2026"><a href="#">1</a></td></tr>';
        document.querySelector("#calendar a").addEventListener("click", (dayEvent) => {
          dayEvent.preventDefault();
          document.querySelector("th.colFecha0").textContent = "01/09/2026";
          document.querySelector("#time").textContent = "10:00";
        });
      });
    </script>
  `);

  const captured = await verification(page, {
    appointmentWindow: {
      dateFrom: "2026-08-31",
      dateTo: "2026-09-01",
      dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
    },
  } as never);

  expect(await page.evaluate(
    () => (window as unknown as { monthClicks: number }).monthClicks,
  )).toBe(1);
  await expect(page.locator("th.colFecha0")).toHaveText("01/09/2026");
  discardVerification(captured);
});

test("restores the selected Barcelona HUECO after a CAPTCHA refresh", async ({
  page,
}) => {
  const reloadedCaptcha = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="50"><text y="30">NEW12</text></svg>',
  );
  await page.setContent(`
    <form>
      <input id="txtIdCita" type="hidden" value="HUECO1">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead>
        <tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
      <img alt="captcha" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <a href="#" title="Recargar Captcha">Recargar Captcha</a>
      <input id="captcha">
    </form>
    <script>
      window.huecoClicks = 0;
      document.querySelector("#HUECO1").addEventListener("click", (event) => {
        event.preventDefault();
        window.huecoClicks += 1;
        document.querySelector("#txtIdCita").value = "HUECO1";
      });
      document.querySelector('a[title="Recargar Captcha"]').addEventListener("click", (event) => {
        event.preventDefault();
        document.querySelector("#txtIdCita").value = "";
        document.querySelector("#VistaMapa_Datatable").innerHTML =
          '<thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead><tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>';
        document.querySelector('img[alt="captcha"]').src = ${JSON.stringify(reloadedCaptcha)};
        document.querySelector("#HUECO1").addEventListener("click", (slotEvent) => {
          slotEvent.preventDefault();
          window.huecoClicks += 1;
          document.querySelector("#txtIdCita").value = "HUECO1";
        });
      });
    </script>
  `);

  await reloadVerificationChallenge(page);

  expect(await page.evaluate(
    () => (window as unknown as { huecoClicks: number }).huecoClicks,
  )).toBe(1);
  await expect(page.locator("#txtIdCita")).toHaveValue("HUECO1");
});

test("fails closed when the selected Barcelona HUECO is missing after a CAPTCHA refresh", async ({
  page,
}) => {
  const reloadedCaptcha = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="50"><text y="30">NEW12</text></svg>',
  );
  await page.setContent(`
    <form>
      <input id="txtIdCita" type="hidden" value="HUECO1">
      <table id="VistaMapa_Datatable"><thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead>
        <tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
      <img alt="captcha" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <a href="#" title="Recargar Captcha">Recargar Captcha</a>
    </form>
    <script>
      document.querySelector('a[title="Recargar Captcha"]').addEventListener("click", (event) => {
        event.preventDefault();
        document.querySelector("#VistaMapa_Datatable").innerHTML =
          '<tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO2" role="button" href="#">LIBRE</a></td></tr></tbody>';
        document.querySelector('img[alt="captcha"]').src = ${JSON.stringify(reloadedCaptcha)};
      });
    </script>
  `);

  await expect(reloadVerificationChallenge(page, { timeoutMs: 250 }))
    .rejects.toMatchObject({ code: "VERIFICATION_RELOAD_FAILED" });
});

test("fails closed when the selected Barcelona HUECO changes date after a CAPTCHA refresh", async ({
  page,
}) => {
  const reloadedCaptcha = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="50"><text y="30">NEW13</text></svg>',
  );
  await page.setContent(`
    <form>
      <input id="txtIdCita" type="hidden" value="HUECO1">
      <table id="VistaMapa_Datatable"><thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead>
        <tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
      <img alt="captcha" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <a href="#" title="Recargar Captcha">Recargar Captcha</a>
    </form>
    <script>
      document.querySelector('a[title="Recargar Captcha"]').addEventListener("click", (event) => {
        event.preventDefault();
        document.querySelector("#VistaMapa_Datatable").innerHTML =
          '<thead><tr><th></th><th class="colFecha0">07/10/2026</th></tr></thead><tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>';
        document.querySelector('img[alt="captcha"]').src = ${JSON.stringify(reloadedCaptcha)};
      });
    </script>
  `);

  await expect(reloadVerificationChallenge(page, { timeoutMs: 250 }))
    .rejects.toMatchObject({ code: "VERIFICATION_RELOAD_FAILED" });
});

test("fails closed when the selected Barcelona HUECO is hidden after a CAPTCHA refresh", async ({
  page,
}) => {
  const reloadedCaptcha = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="50"><text y="30">NEW14</text></svg>',
  );
  await page.setContent(`
    <form>
      <input id="txtIdCita" type="hidden" value="HUECO1">
      <table id="VistaMapa_Datatable"><thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead>
        <tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" href="#">LIBRE</a></td></tr></tbody>
      </table>
      <img alt="captcha" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <a href="#" title="Recargar Captcha">Recargar Captcha</a>
    </form>
    <script>
      document.querySelector('a[title="Recargar Captcha"]').addEventListener("click", (event) => {
        event.preventDefault();
        document.querySelector("#VistaMapa_Datatable").innerHTML =
          '<thead><tr><th></th><th class="colFecha0">06/10/2026</th></tr></thead><tbody><tr><th>10:00</th><td class="colFecha0"><a id="HUECO1" role="button" style="display:none" href="#">LIBRE</a></td></tr></tbody>';
        document.querySelector('img[alt="captcha"]').src = ${JSON.stringify(reloadedCaptcha)};
      });
    </script>
  `);

  await expect(reloadVerificationChallenge(page, { timeoutMs: 250 }))
    .rejects.toMatchObject({ code: "VERIFICATION_RELOAD_FAILED" });
});

test("tries the next acceptable Barcelona day when the first has no matching time", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <table class="ui-datepicker-calendar"><tbody><tr>
        <td data-handler="selectDay" data-month="9" data-year="2026"><a href="#">8</a></td>
        <td data-handler="selectDay" data-month="9" data-year="2026"><a href="#">10</a></td>
      </tr></tbody></table>
      <p>Introduzca el código de verificación</p>
      <img alt="captcha" width="220" height="80" src="data:image/png;base64,${ONE_PIXEL_PNG}">
      <input id="captcha" name="txtCaptcha">
      <table id="VistaMapa_Datatable">
        <thead><tr><th></th><th class="colFecha0">05/10/2026</th></tr></thead>
        <tbody><tr><th id="time">11:00</th><td class="colFecha0">
          <a id="HUECO1" role="button" href="#">LIBRE</a>
        </td></tr></tbody>
      </table>
    </main>
    <script>
      window.selectedDays = [];
      for (const day of document.querySelectorAll('[data-handler="selectDay"] a')) {
        day.addEventListener("click", (event) => {
          event.preventDefault();
          window.selectedDays.push(day.textContent);
          document.querySelector("th.colFecha0").textContent =
            day.textContent === "8" ? "08/10/2026" : "10/10/2026";
          document.querySelector("#time").textContent =
            day.textContent === "8" ? "11:00" : "09:30";
        });
      }
    </script>
  `);

  const captured = await verification(page, {
    acceptableDates: ["2026-10-08", "2026-10-10"],
    acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
  });

  expect(await page.evaluate(
    () => (window as unknown as { selectedDays: string[] }).selectedDays,
  )).toEqual(["8", "10"]);
  expect(captured).not.toBeNull();
  discardVerification(captured);
});

test("extracts HUECO links from the live appointment surface as slots", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <p>Por favor, valida el CAPTCHA para poder continuar</p>
      <input id="captcha" name="txtCaptcha">
      <table id="VistaMapa_Datatable">
        <tbody><tr><th>09:00</th><td class="colFecha0">
          <a id="HUECO17" role="button" href="#">LIBRE</a>
        </td></tr></tbody>
      </table>
    </main>
  `);

  const capabilities = await new CapabilityExtractor().extract(page);

  expect(hasCapability(capabilities, "slotList")).toBe(true);
  expect(capabilities.evidence.slotList).toContain("control:hueco-slot");
  expect(hasCapability(capabilities, "interactionGate")).toBe(true);
});

test("accepts a native reservation confirmation and reaches a generic review page", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <input id="btnSiguiente" type="button" value="Siguiente">
      <section id="review" hidden>
        <h1>Debes confirmar los datos de la cita asignada</h1>
        <label><input type="checkbox" name="confirmData"> Estoy conforme.</label>
        <label><input type="checkbox" name="emailNotice"> Acepto recibir información.</label>
        <input type="button" value="CONFIRMAR">
      </section>
    </main>
    <script>
      document.querySelector("#btnSiguiente").addEventListener("click", () => {
        if (!window.confirm("¿Desea reservar la cita seleccionada?")) return;
        document.querySelector("#btnSiguiente").hidden = true;
        document.querySelector("#review").hidden = false;
      });
    </script>
  `);

  await advanceAfterVerification(page, { timeoutMs: 2_000 });

  await expect(page.getByText("Debes confirmar los datos de la cita asignada"))
    .toBeVisible();
});

test("does not accept a native cancellation confirmation as a reservation", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <input id="btnSiguiente" type="button" value="Siguiente">
      <section id="cancelled" hidden>La cita fue cancelada.</section>
    </main>
    <script>
      document.querySelector("#btnSiguiente").addEventListener("click", () => {
        if (!window.confirm("¿Desea cancelar la cita seleccionada?")) return;
        document.querySelector("#btnSiguiente").hidden = true;
        document.querySelector("#cancelled").hidden = false;
      });
    </script>
  `);

  await expect(
    advanceAfterVerification(page, { timeoutMs: 100 }),
  ).rejects.toMatchObject({
    name: "VerificationWorkflowError",
    code: "VERIFICATION_ADVANCE_FAILED",
  });
  await expect(page.locator("#cancelled")).toBeHidden();
});

test("reports when the verification input is missing", async ({ page }) => {
  await page.setContent("<main>Captcha</main>");

  await expect(
    fillVerificationAnswer(page, {
      answer: "5hfm8",
      confidence: 1,
      accepted: true,
      review: false,
    }, { inputTimeoutMs: 0 }),
  ).rejects.toMatchObject({
    name: "VerificationWorkflowError",
    code: "VERIFICATION_INPUT_NOT_FOUND",
  });
});

test("reports when the page clears a filled answer", async ({ page }) => {
  await page.setContent(`
    <input id="captcha">
    <script>
      const input = document.querySelector("#captcha");
      input.addEventListener("input", () => {
        setTimeout(() => { input.value = ""; }, 25);
      });
    </script>
  `);

  await expect(
    fillVerificationAnswer(page, {
      answer: "5hfm8",
      confidence: 1,
      accepted: true,
      review: false,
    }),
  ).rejects.toMatchObject({
    name: "VerificationWorkflowError",
    code: "VERIFICATION_CLEARED_AFTER_FILL",
  });
});

test("reports when the page rejects the filled answer", async ({ page }) => {
  await page.setContent(`
    <input id="captcha">
    <script>
      const input = document.querySelector("#captcha");
      input.addEventListener("input", () => { input.value = "wrong"; });
    </script>
  `);

  await expect(
    fillVerificationAnswer(page, {
      answer: "5hfm8",
      confidence: 1,
      accepted: true,
      review: false,
    }),
  ).rejects.toMatchObject({
    name: "VerificationWorkflowError",
    code: "VERIFICATION_FILL_FAILED",
  });
});

function readPngSize(image: Buffer): { width: number; height: number } {
  return {
    width: image.readUInt32BE(16),
    height: image.readUInt32BE(20),
  };
}
