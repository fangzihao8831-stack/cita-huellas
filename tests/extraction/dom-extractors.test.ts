import { readFile } from "node:fs/promises";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";

import { appointmentApplicantHash } from "../../src/booking/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  createBookingCase,
} from "../../src/domain/index.js";
import {
  ConfirmationExtractor,
  DomExtractionError,
  ExistingAppointmentExtractor,
  ReviewSummaryExtractor,
} from "../../src/extraction/index.js";
import { ReviewSummaryVerifier } from "../../src/orchestration/review-summary-verifier.js";

let browser: Browser;

beforeAll(async () => {
  // Test-only DOM fixture; production browsers attach to AdsPower over CDP.
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser.close();
});

async function fixturePage(html: string): Promise<Page> {
  const page = await browser.newPage();
  await page.setContent(html);
  return page;
}

describe("ExistingAppointmentExtractor", () => {
  it("extracts table rows despite column order, Unicode accents and whitespace changes", async () => {
    const page = await fixturePage(`
      <main>
        <p>Locator: BODY-DECOY Procedure: BODY-DECOY</p>
        <table aria-label="Citas existentes">
          <thead><tr>
            <th>Oficina</th><th>Hora</th><th>Trá\u00a0mite</th><th>Localizador</th>
            <th>Fecha de cita</th><th>Tipo de documento</th><th>Número de documento</th>
          </tr></thead>
          <tbody>
            <tr>
              <td>OFICINA SINTÉTICA A</td><td>09:30</td><td>POLICÍA – TOMA DE HUELLAS</td>
              <td>SYNTH-LOC-A</td><td>01/08/2026</td><td>NIE</td><td>SYNTHETIC-A</td>
            </tr>
            <tr>
              <td>OFICINA SINTÉTICA B</td><td>10:45</td><td>POLICIA - TOMA DE HUELLAS</td>
              <td>SYNTH-LOC-B</td><td>2026-08-02</td><td>PASAPORTE</td><td>SYNTHETIC-B</td>
            </tr>
          </tbody>
        </table>
        <dl style="display:none"><dt>Localizador</dt><dd>HIDDEN-DECOY</dd></dl>
      </main>
    `);

    await expect(new ExistingAppointmentExtractor().extract(page)).resolves.toEqual([
      {
        locator: "SYNTH-LOC-A",
        documentType: "NIE",
        documentNumber: "SYNTHETIC-A",
        procedure: "POLICÍA – TOMA DE HUELLAS",
        office: "OFICINA SINTÉTICA A",
        date: "2026-08-01",
        time: "09:30",
      },
      {
        locator: "SYNTH-LOC-B",
        documentType: "PASAPORTE",
        documentNumber: "SYNTHETIC-B",
        procedure: "POLICIA - TOMA DE HUELLAS",
        office: "OFICINA SINTÉTICA B",
        date: "2026-08-02",
        time: "10:45",
      },
    ]);
    await page.close();
  });

  it("returns no candidates for a page without structured appointment records", async () => {
    const page = await fixturePage("<main>No hay citas existentes</main>");
    await expect(new ExistingAppointmentExtractor().extract(page)).resolves.toEqual([]);
    await page.close();
  });

  it("handles 10k visible table records deterministically without body-text fallback", async () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => `
      <tr>
        <td>SYNTH-LOC-${String(index).padStart(5, "0")}</td><td>NIE</td>
        <td>SYNTHETIC-${index}</td><td>TOMA DE HUELLAS</td><td>OFFICE ${index}</td>
        <td>2026-08-01</td><td>09:30</td>
      </tr>`).join("");
    const page = await fixturePage(`
      <main><table>
        <thead><tr>
          <th>Localizador</th><th>Tipo documento</th><th>Número documento</th>
          <th>Trámite</th><th>Oficina</th><th>Fecha</th><th>Hora</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></main>
    `);

    const [left, right] = await Promise.all([
      new ExistingAppointmentExtractor().extract(page),
      new ExistingAppointmentExtractor().extract(page),
    ]);
    expect(left).toHaveLength(10_000);
    expect(right).toEqual(left);
    expect(left.at(-1)?.locator).toBe("SYNTH-LOC-09999");
    await page.close();
  }, 20_000);

  it("rejects missing, ambiguous and duplicate-locator evidence", async () => {
    const missing = await fixturePage(`
      <section data-appointment-record>
        <dl>
          <dt>Localizador</dt><dd>SYNTH-LOC-A</dd>
          <dt>Tipo de documento</dt><dd>NIE</dd>
          <dt>Número de documento</dt><dd>SYNTHETIC-A</dd>
          <dt>Trámite</dt><dd>TOMA DE HUELLAS</dd>
          <dt>Fecha</dt><dd>2026-08-01</dd>
          <dt>Hora</dt><dd>09:30</dd>
        </dl>
      </section>
    `);
    await expect(new ExistingAppointmentExtractor().extract(missing)).rejects.toMatchObject({
      code: "MISSING_FIELD",
      field: "office",
    });
    await missing.close();

    const ambiguous = await fixturePage(`
      <section data-appointment-record>
        <dl>
          <dt>Localizador</dt><dd>SYNTH-LOC-A</dd>
          <dt>Tipo de documento</dt><dd>NIE</dd>
          <dt>Número de documento</dt><dd>SYNTHETIC-A</dd>
          <dt>Trámite</dt><dd>TOMA DE HUELLAS</dd>
          <dt>Trámite</dt><dd>OTRO TRÁMITE</dd>
          <dt>Oficina</dt><dd>OFICINA SINTÉTICA</dd>
          <dt>Fecha</dt><dd>2026-08-01</dd>
          <dt>Hora</dt><dd>09:30</dd>
        </dl>
      </section>
    `);
    await expect(new ExistingAppointmentExtractor().extract(ambiguous)).rejects.toMatchObject({
      code: "AMBIGUOUS_FIELD",
      field: "procedure",
    });
    await ambiguous.close();

    const duplicate = await fixturePage(`
      ${["A", "B"].map((suffix) => `
        <section data-appointment-record>
          <dl>
            <dt>Localizador</dt><dd>SYNTH-LOC-DUPLICATE</dd>
            <dt>Tipo de documento</dt><dd>NIE</dd>
            <dt>Número de documento</dt><dd>SYNTHETIC-${suffix}</dd>
            <dt>Trámite</dt><dd>TOMA DE HUELLAS</dd>
            <dt>Oficina</dt><dd>OFICINA ${suffix}</dd>
            <dt>Fecha</dt><dd>2026-08-01</dd>
            <dt>Hora</dt><dd>09:30</dd>
          </dl>
        </section>`).join("")}
    `);
    await expect(new ExistingAppointmentExtractor().extract(duplicate)).rejects.toMatchObject({
      code: "AMBIGUOUS_RECORD",
      field: "locator",
    });
    await duplicate.close();
  });
});

describe("ReviewSummaryExtractor", () => {
  it("builds applicant evidence only from visible DOM fields and preserves mismatches", async () => {
    const page = await fixturePage(`
      <main data-review-summary>
        <div data-field="oficina">OFICINA OBSERVADA DISTINTA</div>
        <dl>
          <dt>Hora de cita</dt><dd>09:30 h</dd>
          <dt>Procedimiento</dt><dd>POLICÍA - TOMA DE HUELLAS</dd>
          <dt>Fecha de cita</dt><dd>01.08.2026</dd>
        </dl>
        <label for="docType">Tipo documento</label><input id="docType" value="NIE" readonly>
        <label for="docNumber">N.º documento</label><input id="docNumber" value="SYNTHETIC-A" readonly>
        <div style="display:none" data-field="oficina">HIDDEN OFFICE</div>
      </main>
    `);

    const extracted = await new ReviewSummaryExtractor().extract(page);
    expect(extracted).toEqual({
      applicantHash: appointmentApplicantHash({
        documentType: "NIE",
        documentNumber: "SYNTHETIC-A",
      }),
      procedure: "POLICÍA - TOMA DE HUELLAS",
      office: "OFICINA OBSERVADA DISTINTA",
      date: "2026-08-01",
      time: "09:30",
    });

    const bookingCase = createBookingCase({
      caseId: "synthetic-review-case",
      documentType: "NIE",
      documentNumber: "SYNTHETIC-A",
      fullName: "SYNTHETIC PERSON",
      nationality: "TEST",
      phone: "000000000",
      email: "person@example.test",
      provincePreference: "ASTURIAS",
      procedure: "POLICIA TOMA DE HUELLAS",
      acceptableOffices: ["EXPECTED OFFICE"],
      acceptableDates: ["2026-08-01"],
      acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
      appointmentIntent: AppointmentIntent.CREATE_NEW,
      existingAppointmentLocator: null,
      authorizationRecord: null,
      status: BookingCaseStatus.READY,
      nextRunAt: null,
      now: "2026-07-20T10:00:00.000Z",
    });
    expect(() => new ReviewSummaryVerifier().verify(bookingCase, extracted)).toThrow(/outside/i);
    await page.close();
  });

  it("rejects multiple review records and partial visible evidence", async () => {
    const multiple = await fixturePage(`
      <section data-review-summary><div data-field="oficina">A</div></section>
      <section data-review-summary><div data-field="oficina">B</div></section>
    `);
    await expect(new ReviewSummaryExtractor().extract(multiple)).rejects.toMatchObject({
      code: "AMBIGUOUS_RECORD",
    });
    await multiple.close();

    const partial = await fixturePage(`
      <main data-review-summary>
        <dl><dt>Trámite</dt><dd>TOMA DE HUELLAS</dd></dl>
      </main>
    `);
    await expect(new ReviewSummaryExtractor().extract(partial)).rejects.toBeInstanceOf(
      DomExtractionError,
    );
    await partial.close();
  });

  it("extracts an ICP review screen from headings and labelled readonly fields", async () => {
    const page = await fixturePage(`
      <main>
        <h1>CITA PREVIA EXTRANJERIA</h1>
        <h2>POLICIA - TOMA DE HUELLAS (EXPEDICION DE TARJETA)</h2>
        <p>Debes confirmar los datos de la cita asignada</p>
        <label for="holder">Titular</label>
        <input id="holder" value="SYNTHETIC APPLICANT - X1234567A" readonly>
        <label for="office">Direccion</label>
        <input id="office" value="CNP SYNTHETIC OFFICE" readonly>
        <label for="date">Dia de la cita</label>
        <input id="date" value="31/08/2026" readonly>
        <label for="time">Hora cita</label>
        <input id="time" value="13:24" readonly>
        <input type="button" value="CONFIRMAR">
      </main>
    `);

    await expect(new ReviewSummaryExtractor().extract(page)).resolves.toEqual({
      applicantHash: appointmentApplicantHash({
        documentType: "NIE",
        documentNumber: "X1234567A",
      }),
      procedure: "POLICIA - TOMA DE HUELLAS (EXPEDICION DE TARJETA)",
      office: "CNP SYNTHETIC OFFICE",
      date: "2026-08-31",
      time: "13:24",
    });
    await page.close();
  });

  it("extracts an ICP review screen from its display-only field rows", async () => {
    const page = await fixturePage(`
      <main>
        <p class="mf-app-subtitle">
          POLICIA-TOMA DE HUELLAS (EXPEDICION DE TARJETA) INICIAL, RENOVACION, DUPLICADO Y LEY 14/2013
        </p>
        <div class="fld">
          <span class="label">Titular</span>
          <span class="mf-psdinput">SYNTHETIC APPLICANT - X1234567A</span>
        </div>
        <div class="fld">
          <span class="label">Direccion</span>
          <span class="mf-psdinput">SYNTHETIC OFFICE</span>
        </div>
        <div class="fld">
          <span class="label">Dia de la cita</span>
          <span class="mf-psdinput">31/07/2026</span>
        </div>
        <div class="fld">
          <span class="label">Hora cita</span>
          <span class="mf-psdinput">10:45</span>
        </div>
        <input id="btnConfirmar" type="button" value="Confirmar">
      </main>
    `);

    await expect(new ReviewSummaryExtractor().extract(page)).resolves.toEqual({
      applicantHash: appointmentApplicantHash({
        documentType: "NIE",
        documentNumber: "X1234567A",
      }),
      procedure:
        "POLICIA-TOMA DE HUELLAS (EXPEDICION DE TARJETA) INICIAL, RENOVACION, DUPLICADO Y LEY 14/2013",
      office: "SYNTHETIC OFFICE",
      date: "2026-07-31",
      time: "10:45",
    });
    await page.close();
  });
});

describe("ConfirmationExtractor", () => {
  it("extracts the durable confirmation from the real ICP receipt DOM shape", async () => {
    const html = await readFile(
      new URL("../fixtures/confirmation/icp-receipt.html", import.meta.url),
      "utf8",
    );
    const page = await fixturePage(html);

    expect(await page.locator("[data-field]").count()).toBe(0);
    expect(await page.locator("table.fld").count()).toBe(1);
    expect(await page.locator("#descargarCodigo").count()).toBe(1);
    await expect(new ConfirmationExtractor().extract(page, {
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:00.000Z",
    })).resolves.toEqual({
      locator: "SYNTHETIC-LOCATOR-7421",
      procedure:
        "POLICÍA-TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA) INICIAL, RENOVACIÓN, DUPLICADO Y LEY 14/2013",
      office: "CNP SYNTHETIC OFFICE 42",
      date: "2026-08-31",
      time: "13:24",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:00.000Z",
    });
    await page.close();
  });

  it("reports the exact missing field for an incomplete ICP receipt", async () => {
    const html = await readFile(
      new URL("../fixtures/confirmation/icp-receipt.html", import.meta.url),
      "utf8",
    );
    const page = await fixturePage(
      html.replace("Dirección CNP SYNTHETIC OFFICE 42<br>", ""),
    );

    await expect(new ConfirmationExtractor().extract(page, {
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:00.000Z",
    })).rejects.toMatchObject({
      code: "MISSING_FIELD",
      field: "office",
    });
    await page.close();
  });

  it("extracts a durable confirmation from one visible semantic record", async () => {
    const page = await fixturePage(`
      <main data-confirmation-record>
        <h1>Cita confirmada</h1>
        <table>
          <tr><th>Hora</th><td>11:05</td></tr>
          <tr><th>Código localizador</th><td>SYNTH-CONFIRM-A</td></tr>
          <tr><th>Oficina</th><td>OFICINA SINTÉTICA</td></tr>
          <tr><th>Fecha</th><td>03-08-2026</td></tr>
          <tr><th>Trámite</th><td>POLICÍA – TOMA DE HUELLAS</td></tr>
          <tr><th>Estado</th><td>CONFIRMADA</td></tr>
        </table>
      </main>
    `);

    await expect(new ConfirmationExtractor().extract(page, {
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:00.000Z",
    })).resolves.toEqual({
      locator: "SYNTH-CONFIRM-A",
      procedure: "POLICÍA – TOMA DE HUELLAS",
      office: "OFICINA SINTÉTICA",
      date: "2026-08-03",
      time: "11:05",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:00.000Z",
    });
    await page.close();
  });

  it("rejects unconfirmed, missing and multi-locator confirmation evidence", async () => {
    for (const body of [
      `
        <div data-field="estado">PENDIENTE</div>
        <div data-field="localizador">SYNTH-CONFIRM-A</div>
        <div data-field="tramite">TOMA DE HUELLAS</div>
        <div data-field="oficina">OFICINA</div>
        <div data-field="fecha">2026-08-03</div>
        <div data-field="hora">11:05</div>`,
      `
        <div data-field="estado">CONFIRMADA</div>
        <div data-field="localizador">SYNTH-CONFIRM-A</div>
        <div data-field="localizador">SYNTH-CONFIRM-B</div>
        <div data-field="tramite">TOMA DE HUELLAS</div>
        <div data-field="oficina">OFICINA</div>
        <div data-field="fecha">2026-08-03</div>
        <div data-field="hora">11:05</div>`,
    ]) {
      const page = await fixturePage(`<main data-confirmation-record>${body}</main>`);
      await expect(new ConfirmationExtractor().extract(page, {
        source: ConfirmationSource.RECOVERED_EXISTING,
        confirmedAt: "2026-07-20T12:00:00.000Z",
      })).rejects.toBeInstanceOf(DomExtractionError);
      await page.close();
    }
  });

  it("rejects null metadata and invalid date/time without leaking values in errors", async () => {
    const page = await fixturePage(`
      <main data-confirmation-record>
        <div data-field="estado">CONFIRMADA</div>
        <div data-field="localizador">SYNTH-CONFIRM-A</div>
        <div data-field="tramite">TOMA DE HUELLAS</div>
        <div data-field="oficina">OFICINA</div>
        <div data-field="fecha">99/99/2026</div>
        <div data-field="hora">29:90</div>
      </main>
    `);
    await expect(new ConfirmationExtractor().extract(page, null as never)).rejects.toMatchObject({
      code: "INVALID_METADATA",
    });
    await expect(new ConfirmationExtractor().extract(page, {
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:00.000Z",
    })).rejects.toMatchObject({ code: "INVALID_FIELD", field: "date" });
    await page.close();
  });

  it("extracts an ICP confirmed screen from headings and labelled readonly fields", async () => {
    const page = await fixturePage(`
      <main>
        <h1>CITA CONFIRMADA</h1>
        <h2>POLICIA - TOMA DE HUELLAS (EXPEDICION DE TARJETA)</h2>
        <label for="locator">Nº de Justificante de cita</label>
        <input id="locator" value="SYNTHETIC-LOCATOR" readonly>
        <label for="holder">Titular</label>
        <input id="holder" value="SYNTHETIC APPLICANT - X1234567A" readonly>
        <label for="office">Direccion</label>
        <input id="office" value="CNP SYNTHETIC OFFICE" readonly>
        <label for="date">Dia de la cita</label>
        <input id="date" value="31/08/2026" readonly>
        <label for="time">Hora cita</label>
        <input id="time" value="13:24" readonly>
      </main>
    `);

    await expect(new ConfirmationExtractor().extract(page, {
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:00.000Z",
    })).resolves.toEqual({
      locator: "SYNTHETIC-LOCATOR",
      procedure: "POLICIA - TOMA DE HUELLAS (EXPEDICION DE TARJETA)",
      office: "CNP SYNTHETIC OFFICE",
      date: "2026-08-31",
      time: "13:24",
      source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
      confirmedAt: "2026-07-20T12:00:00.000Z",
    });
    await page.close();
  });
});
