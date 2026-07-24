import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { chromium, type Page } from "playwright";

import {
  createMaximizedPage,
  createRandomizedLiveBrowserContext,
  createStableLiveBrowserContextOptions,
  PUBLIC_ENTRY_URL,
} from "../src/browser/index.js";
import { JsonlPageChangeMonitor } from "../src/observability/index.js";
import {
  CapabilityExtractor,
  PageRecognizer,
  normalizeText,
} from "../src/recognition/index.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
} from "../src/runtime/index.js";

const outputDirectory = resolve(process.cwd(), "reports", "page-changes");
const stamp = new Date().toISOString().replace(/[.:]/g, "-");
const extractor = new CapabilityExtractor();
const recognizer = new PageRecognizer();

async function observe(
  page: Page,
  monitor: JsonlPageChangeMonitor,
  transition: number,
) {
  const capabilities = await extractor.extract(page);
  const state = recognizer.recognize(capabilities);
  await monitor.observe({
    phase: transition === 0 ? "BEFORE" : "AFTER",
    transition,
    state,
    page,
    capabilities,
  });
  return {
    transition,
    state,
    path: capabilities.path,
    capabilities: Object.fromEntries(
      Object.entries(capabilities.evidence).filter(([, evidence]) => evidence.length > 0),
    ),
  };
}

const browser = await chromium.launch({
  channel: "chrome",
  headless: !process.argv.includes("--headed"),
});

try {
  const context = await createRandomizedLiveBrowserContext(
    browser,
    createStableLiveBrowserContextOptions({
      serviceWorkers: "block",
    }),
  );
  const page = await createMaximizedPage(context);
  const actions = new BrowserActionSequence({
    delayMs: LIVE_BROWSER_ACTION_DELAY_MS,
    jitterMs: LIVE_BROWSER_ACTION_JITTER_MS,
    initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS,
    targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS,
    targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  });
  const monitor = new JsonlPageChangeMonitor({
    outputDirectory,
    caseId: "live-asturias-structure",
    runId: stamp,
  });
  const observations = [];

  const province = page.getByLabel(/PROVINCIAS DISPONIBLES/i);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await actions.perform(page, () =>
      page.goto(PUBLIC_ENTRY_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
    );
    try {
      await province.waitFor({ state: "visible", timeout: 15_000 });
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  observations.push(await observe(page, monitor, 0));
  await actions.performAt(
    page,
    province,
    () => province.selectOption({ label: "Asturias" }),
    "select",
  );
  const provinceAccept = page.getByRole("button", { name: "Aceptar", exact: true });
  await actions.performAt(page, provinceAccept, () => provinceAccept.click(), "click");

  await page.locator("select option").filter({ hasText: /TOMA DE HUELLAS/i })
    .first().waitFor({ state: "attached", timeout: 15_000 });
  observations.push(await observe(page, monitor, 1));
  const selects = page.locator("select");
  const procedureMatches: number[] = [];
  for (let index = 0; index < (await selects.count()); index += 1) {
    const labels = await selects.nth(index).locator("option").allTextContents();
    if (labels.some((label) =>
      normalizeText(label).includes("policia toma de huellas"),
    )) {
      procedureMatches.push(index);
    }
  }
  if (procedureMatches.length !== 1) {
    throw new Error("LIVE_ASTURIAS_PROCEDURE_CONTROL_NOT_UNIQUE");
  }
  const procedure = selects.nth(procedureMatches[0]!);
  const option = (await procedure.locator("option").allTextContents()).find((label) =>
    normalizeText(label).includes("policia toma de huellas"),
  );
  if (!option) throw new Error("LIVE_ASTURIAS_PROCEDURE_OPTION_MISSING");
  await actions.performAt(
    page,
    procedure,
    () => procedure.selectOption({ label: option.trim() }),
    "select",
  );
  const procedureAccept = page.getByRole("button", { name: "Aceptar", exact: true });
  await actions.performAt(page, procedureAccept, () => procedureAccept.click(), "click");

  const accessWithoutClave = page.getByText("Presentación sin Cl@ve", { exact: true });
  await accessWithoutClave.waitFor({ state: "visible", timeout: 15_000 });
  observations.push(await observe(page, monitor, 2));
  await actions.performAt(
    page,
    accessWithoutClave,
    () => accessWithoutClave.click(),
    "click",
  );
  await page.locator("#txtIdCitado")
    .or(page.getByText(/no hay citas disponibles/i))
    .first()
    .waitFor({ state: "visible", timeout: 15_000 });
  observations.push(await observe(page, monitor, 3));

  await mkdir(outputDirectory, { recursive: true });
  const summaryPath = resolve(outputDirectory, `live-asturias-${stamp}.json`);
  await writeFile(
    summaryPath,
    JSON.stringify({ schemaVersion: 1, observedAt: new Date().toISOString(), observations }, null, 2),
    "utf8",
  );
  console.log(`REPORT=${summaryPath}`);
  console.log(`STATES=${observations.map(({ state }) => state).join(",")}`);
  await context.close();
} finally {
  await browser.close();
}
