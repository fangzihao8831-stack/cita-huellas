import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { PageState } from "../../src/domain/index.js";
import { CapabilityExtractor } from "../../src/recognition/capability-extractor.js";
import { hasCapability } from "../../src/recognition/capabilities.js";
import { PageRecognizer } from "../../src/recognition/page-recognizer.js";
import { JsonlPageChangeMonitor } from "../../src/observability/index.js";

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

test("Barcelona sanitized fixture is recognized as NO_SLOTS", async ({ page }) => {
  await serveFixtures(page);
  await page.goto("http://fixture.local/barcelona/no-slots.html");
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
    });

    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    const report = await readFile(resolve(directory, files[0]!), "utf8");
    const records = report.trim().split("\n").map((line) => JSON.parse(line));
    expect(records).toHaveLength(2);
    expect(records[1].changed).toBe(true);
    expect(records[1].added.length + records[1].removed.length).toBeGreaterThan(0);
    expect(report).not.toContain("ASTURIAS");
    expect(report).not.toContain("value");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
