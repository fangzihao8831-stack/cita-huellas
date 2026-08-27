import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { AppointmentIntent, PageState } from "../../src/domain/index.js";
import { createTomaDeHuellasHandlers } from "../../src/handlers/index.js";
import { CapabilityExtractor } from "../../src/recognition/capability-extractor.js";
import { hasCapability } from "../../src/recognition/capabilities.js";
import { PageRecognizer } from "../../src/recognition/page-recognizer.js";
import { JsonlPageChangeMonitor } from "../../src/observability/index.js";
import type { FinalSubmitCommand } from "../../src/runtime/index.js";

const fixtureRoot = resolve(process.cwd(), "fixtures");

async function serveFixtures(page: Page): Promise<void> {
  await page.route("http://fixture.local/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\//, "");
    try {
      await route.fulfill({
        status: 200,
        contentType: path.endsWith(".json") ? "application/json" : "text/html",
        body: await readFile(resolve(fixtureRoot, path)),
      });
    } catch {
      await route.fulfill({ status: 404, body: "fixture not found" });
    }
  });
}

async function recognize(page: Page): Promise<PageState> {
  return new PageRecognizer().recognize(
    await new CapabilityExtractor().extract(page),
  );
}

test("Asturias sanitized fixture follows the complete success state sequence", async ({
  page,
}) => {
  await serveFixtures(page);
  let submitCalls = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/asturias/10-confirmed.html") {
      submitCalls += 1;
    }
  });

  await page.goto("http://fixture.local/asturias/01-province.html");
  expect(await recognize(page)).toBe(PageState.PROVINCE);
  await page.getByLabel(/provincia/i).selectOption("ASTURIAS");
  await page.getByRole("button", { name: "Aceptar" }).click();

  expect(await recognize(page)).toBe(PageState.PROCEDURE);
  await page.getByLabel(/trámite/i).selectOption("HUELLAS");
  await page.getByRole("button", { name: "Aceptar" }).click();

  expect(await recognize(page)).toBe(PageState.INFORMATION);
  await page.getByRole("button", { name: "Entrar" }).click();

  expect(await recognize(page)).toBe(PageState.IDENTITY);
  await page.getByLabel(/número de documento/i).fill("TEST-DOCUMENT");
  await page.getByLabel(/nombre completo/i).fill("TEST PERSON");
  await page.getByRole("button", { name: "Aceptar" }).click();

  await expect(page).toHaveURL(/\/asturias\/05-options\.html/);
  const optionCapabilities = await new CapabilityExtractor().extract(page);
  expect(hasCapability(optionCapabilities, "actionMenu")).toBe(true);
  expect(new PageRecognizer().recognize(optionCapabilities)).toBe(PageState.OPTIONS);
  await page.getByRole("button", { name: "Solicitar cita" }).click();

  expect(await recognize(page)).toBe(PageState.OFFICE);
  await page.getByLabel("Oficina").selectOption("TEST-OFFICE");
  await page.getByRole("button", { name: "Siguiente" }).click();

  expect(await recognize(page)).toBe(PageState.CONTACT);
  await page.getByLabel(/^correo electrónico$/i).fill("person@example.test");
  await page.getByLabel(/repite correo electrónico/i).fill("person@example.test");
  await page.getByLabel(/^teléfono$/i).fill("000000000");
  await page.getByRole("button", { name: "Siguiente" }).click();

  expect(await recognize(page)).toBe(PageState.SLOT);
  await page.getByRole("radio").check();
  await page.getByRole("button", { name: "Siguiente" }).click();

  expect(await recognize(page)).toBe(PageState.REVIEW);
  await page.getByRole("button", { name: "Confirmar cita" }).click();
  expect(submitCalls).toBe(1);

  expect(await recognize(page)).toBe(PageState.CONFIRMED);
  await page.getByRole("button", { name: "Continuar" }).click();
  expect(await recognize(page)).toBe(PageState.RECEIPT);
});

test("review handler confirms appointment data and appointment email but leaves marketing off", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <h1>Debes confirmar los datos de la cita asignada</h1>
      <label>
        <input id="confirmData" type="checkbox">
        Estoy conforme con los datos de la cita mostrados en pantalla.
      </label>
      <label>
        <input id="appointmentEmail" type="checkbox">
        Deseo recibir comunicaciones por correo electrÃ³nico con los datos de mi cita.
      </label>
      <label>
        <input id="appointmentEmailAlternate" type="checkbox">
        Autorizo el envÃ­o por email de los datos de mi cita.
      </label>
      <label>
        <input id="marketing" type="checkbox">
        Deseo recibir comunicaciones de marketing y publicidad.
      </label>
      <label>
        <input id="declineAppointmentEmail" type="checkbox">
        No deseo recibir por correo electrÃ³nico los datos de mi cita.
      </label>
      <button id="btnConfirmar" type="button">Confirmar cita</button>
      <p id="result"></p>
    </main>
    <script>
      document.querySelector("#btnConfirmar").addEventListener("click", () => {
        const ready = document.querySelector("#confirmData").checked &&
          document.querySelector("#appointmentEmail").checked &&
          document.querySelector("#appointmentEmailAlternate").checked;
        document.querySelector("#result").textContent = ready ? "submitted" : "missing";
      });
    </script>
  `);

  const capabilities = await new CapabilityExtractor().extract(page);
  const context = {
    state: PageState.REVIEW,
    capabilities,
    procedure: "POLICÃA â€“ TOMA DE HUELLAS",
  };
  let dispatches = 0;
  const handler = createTomaDeHuellasHandlers({
    page,
    bookingCase: {
      caseId: "case-review",
      procedure: context.procedure,
      appointmentIntent: AppointmentIntent.CREATE_NEW,
    } as never,
    runId: "run-review",
    selectedSlot: { remember: () => undefined },
    finalSubmitDispatcher: {
      binding: { caseId: "case-review", runId: "run-review" },
      dispatch: async <T>(command: FinalSubmitCommand<T>) => {
        dispatches += 1;
        return command.perform();
      },
    },
    actionDelayMs: 0,
  }).find(({ id }) => id === "toma-de-huellas:review");

  expect(handler).toBeDefined();
  expect(await handler!.verifyPrecondition(context)).toBe(true);
  await handler!.execute(context);

  await expect(page.locator("#confirmData")).toBeChecked();
  await expect(page.locator("#appointmentEmail")).toBeChecked();
  await expect(page.locator("#appointmentEmailAlternate")).toBeChecked();
  await expect(page.locator("#marketing")).not.toBeChecked();
  await expect(page.locator("#declineAppointmentEmail")).not.toBeChecked();
  await expect(page.locator("#result")).toHaveText("submitted");
  expect(dispatches).toBe(1);
});

test("Barcelona sanitized fixture is recognized as NO_SLOTS", async ({ page }) => {
  await serveFixtures(page);
  await page.route("http://fixture.local/icpplustieb/accitar", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: await readFile(resolve(fixtureRoot, "barcelona/no-slots.html")),
    });
  });
  await page.goto("http://fixture.local/icpplustieb/accitar");
  expect(await recognize(page)).toBe(PageState.NO_SLOTS);
});

test("Asturias composite entry form remains one unambiguous entry state", async ({
  page,
}) => {
  await serveFixtures(page);
  await page.goto("http://fixture.local/asturias/00-composite-entry.html");
  expect(await recognize(page)).toBe(PageState.PROVINCE);
});

test("page change monitor records value-free structural differences", async ({ page }) => {
  await serveFixtures(page);
  const directory = await mkdtemp(resolve(tmpdir(), "cita-page-monitor-"));
  try {
    const monitor = new JsonlPageChangeMonitor({
      outputDirectory: directory,
      caseId: "fixture-case",
      runId: "fixture-run",
    });
    monitor.start(page, { routeId: "PROXY_1", routeKind: "PROXY" });
    await page.goto("http://fixture.local/asturias/01-province.html");
    const before = await new CapabilityExtractor().extract(page);
    await monitor.observe({
      phase: "BEFORE",
      transition: 0,
      state: PageState.PROVINCE,
      page,
      capabilities: before,
    });
    await page.getByLabel(/provincia/i).selectOption("ASTURIAS");
    await page.getByRole("button", { name: "Aceptar" }).click();
    const after = await new CapabilityExtractor().extract(page);
    await monitor.observe({
      phase: "AFTER",
      transition: 1,
      state: PageState.PROCEDURE,
      page,
      capabilities: after,
      diagnostics: {
        finalUrl: "/icpplus/procedure",
        matchedText: ["no hay citas disponibles"],
        cssFailureCount: 4,
        jsErrorCount: 2,
        rejectionPage: false,
        classification: PageState.SITE_ERROR,
      },
    });
    await monitor.observe({
      phase: "AFTER",
      transition: 2,
      state: PageState.PROCEDURE,
      page,
      capabilities: after,
    });
    await monitor.recordOutcome({
      outcome: "RETRYABLE",
      state: PageState.PROCEDURE,
      reason: "RATE_LIMITED",
    });
    const testFailure = new Error("TARGET_TIMEOUT") as Error & { code: string };
    testFailure.code = "TARGET_TIMEOUT";
    await monitor.recordFailure(testFailure);
    await monitor.close();

    const files = await readdir(directory);
    const timeline = files.find((name) => name.endsWith(".jsonl"));
    expect(timeline).toBeDefined();
    const report = await readFile(resolve(directory, timeline!), "utf8");
    const records = report.trim().split("\n").map((line) => JSON.parse(line));
    const pageStates = records.filter(({ event }) => event === "PAGE_STATE");
    expect(pageStates).toHaveLength(3);
    expect(pageStates[1].changed).toBe(true);
    expect(pageStates[1].added.length + pageStates[1].removed.length)
      .toBeGreaterThan(0);
    expect(records.some(({ event }) => event === "REQUEST")).toBe(true);
    expect(records.some(({ event }) => event === "RESPONSE")).toBe(true);
    expect(records).toContainEqual(expect.objectContaining({
      event: "OUTCOME",
      outcome: "RETRYABLE",
      state: PageState.PROCEDURE,
      reason: "RATE_LIMITED",
      finalUrl: after.path,
      matchedText: after.semanticText,
      cssFailureCount: 0,
      jsErrorCount: 0,
      rejectionPage: false,
      classification: PageState.PROCEDURE,
    }));
    expect(records).toContainEqual(expect.objectContaining({
      event: "ATTEMPT_ERROR",
      errorName: "Error",
      errorCode: "TARGET_TIMEOUT",
      messageHash: expect.stringMatching(/^sha256:/),
    }));
    expect(records.at(-1)).toEqual(expect.objectContaining({
      event: "RUN_FINISHED",
      observerErrors: 0,
    }));
    expect(pageStates.every(({ screenshot }) => typeof screenshot === "string"))
      .toBe(true);
    expect(report).not.toContain("ASTURIAS");
    expect(report).not.toContain("value");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
