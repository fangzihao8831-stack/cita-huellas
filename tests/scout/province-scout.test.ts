import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, expect, test, vi } from "vitest";

import {
  PUBLIC_ENTRY_URL,
  ensureReadOnlyNetworkGuard,
  openPublicEntry,
  parseRetryAfter,
} from "../../src/browser/public-entry.js";
import {
  discoverProvinces,
  inspectProvince,
  runProvinceScout,
  runProvinceScoutWithAdsPower,
} from "../../src/scout/province-scout.js";
import { buildJsonMatrix } from "../../src/scout/reporter.js";
import { MAX_TIMER_DELAY_MS } from "../../src/scout/source-policy.js";

let browser: Browser;

beforeAll(async () => {
  // Test-only DOM fixture; production scouts reuse the AdsPower page.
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

const entryHtml = `
  <main id="divProvincias">
    <h1>PROVINCIAS DISPONIBLES</h1>
    <label for="form">Seleccione provincia</label>
    <select id="form">
      <option value="">Seleccione provincia</option>
      <option value="asturias">Asturias</option>
      <option value="barcelona">Barcelona</option>
    </select>
    <button id="btnAceptar" type="button">Aceptar</button>
  </main>
`;

const route = {
  id: "DIRECT",
  kind: "DIRECT" as const,
  fingerprint: () => "DIRECT",
  environment: (base: NodeJS.ProcessEnv) => base,
};

test("production scout acquires one AdsPower runtime, uses its page, and cleans it on failure", async () => {
  const events: string[] = [];
  const page = {} as Page;
  const session = {
    page: vi.fn(async () => page),
  };
  const runtime = {
    session,
    close: vi.fn(async () => { events.push("runtime.close"); }),
  };
  const openRuntime = vi.fn(async (input: unknown) => {
    events.push("open.runtime");
    expect(input).toMatchObject({
      route,
      profileSettings: { maxProfiles: 15, protectedIds: ["protected"] },
      binding: { caseId: "scout-case", runId: "scout-run" },
      identityKey: "scout-identity",
    });
    return { session, runtime };
  });
  const run = vi.fn(async (selectedPage: Page) => {
    events.push(selectedPage === page ? "scout" : "wrong-page");
    throw new Error("SCOUT_FAILED");
  });
  const retain = vi.fn(async () => { events.push("retain-pending"); });

  await expect(runProvinceScoutWithAdsPower({
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    route,
    environment: {},
    profileSettings: { maxProfiles: 15, protectedIds: ["protected"] },
    binding: { caseId: "scout-case", runId: "scout-run" },
    identityKey: "scout-identity",
    delayMs: 0,
    timeoutMs: 1_000,
    settleMs: 0,
  }, {
    openRuntime: openRuntime as never,
    runScout: run as never,
    registerPendingCleanup: retain,
  })).rejects.toThrow("SCOUT_FAILED");

  expect(openRuntime).toHaveBeenCalledOnce();
  expect(session.page).toHaveBeenCalledOnce();
  expect(runtime.close).toHaveBeenCalledOnce();
  expect(retain).not.toHaveBeenCalled();
  expect(events).toEqual(["open.runtime", "scout", "runtime.close"]);
});

test("parses Retry-After without persisting the header value", () => {
  const now = Date.parse("2026-07-20T12:00:00.000Z");
  assert.equal(parseRetryAfter("120", now), 120_000);
  assert.equal(parseRetryAfter("Sun, 20 Jul 2026 12:03:00 GMT", now), 180_000);
  assert.equal(parseRetryAfter("not-a-delay", now), undefined);
});

test("discovers every province from the live select without a hard-coded list", async () => {
  const page = await fixturePage(entryHtml);

  const discovery = await discoverProvinces(page);

  assert.deepEqual(discovery, {
    kind: "ready",
    provinces: [
      { name: "Asturias", value: "asturias" },
      { name: "Barcelona", value: "barcelona" },
    ],
  });
  await page.close();
});

test("waits for a dynamically populated province list", async () => {
  const page = await fixturePage(`
    <main id="divProvincias">
      <h1>PROVINCIAS DISPONIBLES</h1>
      <label for="form">Seleccione provincia</label>
      <select id="form"><option value="">Cargando…</option></select>
      <button id="btnAceptar" type="button">Aceptar</button>
    </main>
  `);

  const matrix = await runProvinceScout(page, {
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    delayMs: 0,
    timeoutMs: 1_000,
    settleMs: 0,
    openEntry: async (targetPage) => {
      await targetPage.setContent(`
        <main id="divProvincias">
          <h1>PROVINCIAS DISPONIBLES</h1>
          <label for="form">Seleccione provincia</label>
          <select id="form"><option value="">Cargando…</option></select>
          <button id="btnAceptar" type="button">Aceptar</button>
        </main>
        <script>
          setTimeout(() => {
            document.querySelector('#form').insertAdjacentHTML(
              'beforeend',
              '<option value="asturias">Asturias</option><option value="barcelona">Barcelona</option>'
            );
          }, 100);
        </script>
      `);
      return { httpStatus: 200 };
    },
    inspect: async (_targetPage, province) => ({
      province: province.name,
      status: "PROCEDURE_UNAVAILABLE",
      reasonCode: "HUELLAS_NOT_LISTED",
      httpStatus: 200,
      pagePath: "/citar",
      procedureMatches: [],
    }),
  });

  assert.deepEqual(matrix.results.map((item) => item.province), ["Asturias", "Barcelona"]);
  await page.close();
});

test("arms the exact province GET only after an asynchronously populated select is ready", async () => {
  let provinceRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (
      request.method === "GET" &&
      request.url === "/icpplus/citar?p=33&locale=es"
    ) {
      provinceRequests += 1;
      response.end(`
        <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <label for="tramite">Tramite</label>
        <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
      `);
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form"><option value="">Cargando…</option></select>
        <button id="btnAceptar" type="button"
          onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
      <script>
        setTimeout(() => {
          document.querySelector('#form').insertAdjacentHTML(
            'beforeend',
            '<option value="/icpplus/citar?p=33&amp;locale=es">Asturias</option>'
          );
        }, 100);
      </script>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);

    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "/icpplus/citar?p=33&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "SUPPORTED");
    assert.equal(provinceRequests, 1);
  } finally {
    await page.close();
    await server.close();
  }
});

test("waits out a transient challenge when a province select becomes usable", async () => {
  const page = await fixturePage("<main>Verifique que es humano</main>");
  const matrix = await runProvinceScout(page, {
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    delayMs: 0,
    timeoutMs: 1_000,
    settleMs: 0,
    openEntry: async (targetPage) => {
      await targetPage.setContent(`
        <main id="challenge">Verifique que es humano</main>
        <script>
          setTimeout(() => {
            document.body.innerHTML = ${JSON.stringify(entryHtml)};
          }, 100);
        </script>
      `);
      return { httpStatus: 200 };
    },
    inspect: async (_targetPage, province) => ({
      province: province.name,
      status: "PROCEDURE_UNAVAILABLE",
      reasonCode: "HUELLAS_NOT_LISTED",
      httpStatus: 200,
      pagePath: "/icpplus/citar",
      procedureMatches: [],
    }),
  });

  assert.equal(matrix.stoppedEarly, false);
  assert.deepEqual(matrix.results.map((item) => item.province), ["Asturias", "Barcelona"]);
  await page.close();
});

test("reports an ambiguous entry instead of guessing between province selects", async () => {
  const page = await fixturePage(`
    <label for="a">Provincia</label><select id="a"><option>A</option><option value="1">Uno</option></select>
    <label for="b">Provincia</label><select id="b"><option>B</option><option value="2">Dos</option></select>
  `);

  const discovery = await discoverProvinces(page);

  assert.equal(discovery.kind, "ambiguous");
  await page.close();
});

test("finds TOMA DE HUELLAS but never enters or fills an applicant form", async () => {
  const page = await fixturePage(`${entryHtml}
    <script>
      document.querySelector('#btnAceptar').addEventListener('click', () => {
        document.body.innerHTML = \`
          <h1>TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
          <label for="tramite">Trámite</label>
          <select id="tramite">
            <option value="">Seleccione trámite</option>
            <option value="huellas">POLICIA - TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA)</option>
          </select>
          <input id="txtIdCitado" value="SHOULD_NOT_BE_READ_OR_CHANGED">
          <button id="entrar" onclick="window.__entered = true">Entrar</button>
        \`;
      });
    </script>
  `);

  const result = await inspectProvince(
    page,
    { name: "Asturias", value: "asturias" },
    { settleMs: 0, timeoutMs: 2_000 },
  );

  assert.equal(result.status, "SUPPORTED");
  assert.deepEqual(result.procedureMatches, [
    "POLICIA - TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA)",
  ]);
  assert.equal(await page.locator("#txtIdCitado").inputValue(), "SHOULD_NOT_BE_READ_OR_CHANGED");
  assert.equal(await page.evaluate(() => (window as Window & { __entered?: boolean }).__entered), undefined);
  await page.close();
});

test("marks a recognized procedure list without huellas as unavailable", async () => {
  const page = await fixturePage(`${entryHtml}
    <script>
      document.querySelector('#btnAceptar').addEventListener('click', () => {
        document.body.innerHTML = \`
          <h1>TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
          <select id="tramite">
            <option value="otro">CERTIFICADOS UE</option>
          </select>
        \`;
      });
    </script>
  `);

  const result = await inspectProvince(
    page,
    { name: "Asturias", value: "asturias" },
    { settleMs: 0, timeoutMs: 2_000 },
  );

  assert.equal(result.status, "PROCEDURE_UNAVAILABLE");
  await page.close();
});

test("recognizes an accented Trámite label when the select id is generic", async () => {
  const page = await fixturePage(`${entryHtml}
    <script>
      document.querySelector('#btnAceptar').addEventListener('click', () => {
        document.body.innerHTML = \`
          <h1>TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
          <label for="x">Trámite</label>
          <select id="x"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
        \`;
      });
    </script>
  `);

  const result = await inspectProvince(
    page,
    { name: "Asturias", value: "asturias" },
    { settleMs: 0, timeoutMs: 1_000 },
  );

  assert.equal(result.status, "SUPPORTED");
  await page.close();
});

test("ignores unrelated radio labels that merely mention huellas", async () => {
  const page = await fixturePage(`${entryHtml}
    <script>
      document.querySelector('#btnAceptar').addEventListener('click', () => {
        document.body.innerHTML = \`
          <h1>TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
          <label for="tramite">Trámite</label>
          <select id="tramite"><option value="otro">CERTIFICADOS UE</option></select>
          <label><input type="radio" name="consent"> He leí información sobre toma de huellas</label>
        \`;
      });
    </script>
  `);

  const result = await inspectProvince(
    page,
    { name: "Asturias", value: "asturias" },
    { settleMs: 0, timeoutMs: 1_000 },
  );

  assert.equal(result.status, "PROCEDURE_UNAVAILABLE");
  await page.close();
});

test("rejects a stale procedure page even if it still contains a province select", async () => {
  const page = await fixturePage(`
    <h1>TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
    <label for="form">Provincia</label>
    <select id="form"><option value="barcelona">Barcelona</option></select>
    <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
  `);

  const result = await inspectProvince(
    page,
    { name: "Barcelona", value: "barcelona" },
    { settleMs: 0, timeoutMs: 1_000 },
  );

  assert.equal(result.status, "PAGE_CHANGED");
  assert.equal(result.reasonCode, "ENTRY_CONTEXT_MISSING");
  await page.close();
});

test("waits for a procedure list rendered asynchronously after the safe entry click", async () => {
  const page = await fixturePage(`${entryHtml}
    <script>
      document.querySelector('#btnAceptar').addEventListener('click', () => {
        setTimeout(() => {
          document.body.innerHTML = \`
            <h1>TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
            <select id="tramite">
              <option value="huellas">POLICIA - TOMA DE HUELLAS</option>
            </select>
          \`;
        }, 100);
      });
    </script>
  `);

  const result = await inspectProvince(
    page,
    { name: "Asturias", value: "asturias" },
    { settleMs: 0, timeoutMs: 1_000 },
  );

  assert.equal(result.status, "SUPPORTED");
  await page.close();
});

test("does not click Siguiente if province selection unexpectedly reaches an identity page", async () => {
  const page = await fixturePage(`${entryHtml}
    <script>
      document.querySelector('#form').addEventListener('change', () => {
        document.body.innerHTML = \`
          <h1>Datos de identidad</h1>
          <label for="txtIdCitado">Documento</label>
          <input id="txtIdCitado">
          <button id="siguiente" onclick="window.__advancedIdentity = true">Siguiente</button>
        \`;
      });
    </script>
  `);

  const result = await inspectProvince(
    page,
    { name: "Asturias", value: "asturias" },
    { settleMs: 0, timeoutMs: 2_000 },
  );

  assert.equal(result.status, "PAGE_CHANGED");
  assert.equal(result.reasonCode, "ENTRY_CONTEXT_LOST");
  assert.equal(
    await page.evaluate(
      () => (window as Window & { __advancedIdentity?: boolean }).__advancedIdentity,
    ),
    undefined,
  );
  await page.close();
});

test("does not click an entry-looking control inside a form with personal fields", async () => {
  const page = await fixturePage(`
    <h1>PROVINCIAS DISPONIBLES</h1>
    <form>
      <label for="form">Seleccione provincia</label>
      <select id="form"><option value="asturias">Asturias</option></select>
      <label for="txtIdCitado">Documento</label>
      <input id="txtIdCitado" name="txtIdCitado">
      <button id="btnAceptar" type="button" onclick="window.__unsafeSubmit = true">Aceptar</button>
    </form>
  `);

  const result = await inspectProvince(
    page,
    { name: "Asturias", value: "asturias" },
    { settleMs: 0, timeoutMs: 2_000 },
  );

  assert.equal(result.status, "PAGE_CHANGED");
  assert.equal(result.reasonCode, "UNSAFE_ENTRY_FORM");
  assert.equal(
    await page.evaluate(() => (window as Window & { __unsafeSubmit?: boolean }).__unsafeSubmit),
    undefined,
  );
  await page.close();
});

test("does not attribute a stale procedure page to the next province", async () => {
  const page = await fixturePage(entryHtml);
  let opens = 0;
  const matrix = await runProvinceScout(page, {
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    delayMs: 0,
    timeoutMs: 2_000,
    settleMs: 0,
    openEntry: async (targetPage) => {
      opens += 1;
      await targetPage.setContent(opens <= 2 ? entryHtml : `
        <h1>TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <select id="tramite"><option value="otro">CERTIFICADOS UE</option></select>
      `);
      return { httpStatus: 200 };
    },
  });

  assert.equal(matrix.results[1]?.province, "Barcelona");
  assert.equal(matrix.results[1]?.status, "PAGE_CHANGED");
  assert.equal(matrix.results[1]?.reasonCode, "ENTRY_CONTEXT_MISSING");
  await page.close();
});

test("stops the serial run at a captcha or interaction gate", async () => {
  const page = await fixturePage(entryHtml);
  const attempted: string[] = [];

  const matrix = await runProvinceScout(page, {
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    delayMs: 0,
    timeoutMs: 2_000,
    now: () => new Date("2026-07-20T12:00:00.000Z"),
    openEntry: async (targetPage) => {
      await targetPage.setContent(entryHtml);
      return { httpStatus: 200 };
    },
    inspect: async (_targetPage, province) => {
      attempted.push(province.name);
      return {
        province: province.name,
        status: "INTERACTION_REQUIRED",
        reasonCode: "CAPTCHA_PRESENT",
        httpStatus: 200,
        pagePath: "/icpplus/index.html",
        procedureMatches: [],
      };
    },
  });

  assert.deepEqual(attempted, ["Asturias"]);
  assert.equal(matrix.stoppedEarly, true);
  assert.equal(matrix.stopReason, "INTERACTION_REQUIRED");
  assert.equal(matrix.results.length, 1);
  await page.close();
});

test("records a JavaScript dialog as an interaction gate", async () => {
  const page = await fixturePage(`${entryHtml}
    <script>
      document.querySelector('#form').addEventListener('change', () => alert('Elija una opción manual'));
    </script>
  `);

  const result = await inspectProvince(
    page,
    { name: "Asturias", value: "asturias" },
    { settleMs: 0, timeoutMs: 2_000 },
  );

  assert.equal(result.status, "INTERACTION_REQUIRED");
  assert.equal(result.reasonCode, "DIALOG_PRESENT");
  await page.close();
});

test("runs provinces strictly one at a time and applies the configured delay", async () => {
  const page = await fixturePage(entryHtml);
  let active = 0;
  let maximumActive = 0;
  const sleeps: number[] = [];

  const matrix = await runProvinceScout(page, {
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    delayMs: 750,
    jitterMs: 0,
    timeoutMs: 2_000,
    now: () => new Date("2026-07-20T12:00:00.000Z"),
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    openEntry: async (targetPage) => {
      await targetPage.setContent(entryHtml);
      return { httpStatus: 200 };
    },
    inspect: async (_targetPage, province) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await Promise.resolve();
      active -= 1;
      return {
        province: province.name,
        status: "PROCEDURE_UNAVAILABLE",
        reasonCode: "HUELLAS_NOT_LISTED",
        httpStatus: 200,
        pagePath: "/icpplus/citar",
        procedureMatches: [],
      };
    },
  });

  assert.equal(maximumActive, 1);
  assert.deepEqual(sleeps, [750]);
  assert.equal(matrix.results.length, 2);
  await page.close();
});

test("adds bounded jitter to the delay between provinces", async () => {
  const page = await fixturePage(entryHtml);
  const sleeps: number[] = [];

  await runProvinceScout(page, {
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    delayMs: 5_000,
    jitterMs: 800,
    random: () => 0.5,
    timeoutMs: 2_000,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    openEntry: async (targetPage) => {
      await targetPage.setContent(entryHtml);
      return { httpStatus: 200 };
    },
    inspect: async (_targetPage, province) => ({
      province: province.name,
      status: "PROCEDURE_UNAVAILABLE",
      reasonCode: "HUELLAS_NOT_LISTED",
      httpStatus: 200,
      pagePath: "/icpplus/citar",
      procedureMatches: [],
    }),
  });

  assert.deepEqual(sleeps, [5_400]);
  await page.close();
});

test("clamps programmatic public-origin scouting to the conservative delay", async () => {
  const page = await fixturePage(entryHtml);
  const sleeps: number[] = [];

  await runProvinceScout(page, {
    sourceUrl: PUBLIC_ENTRY_URL,
    delayMs: 1_000,
    jitterMs: 0,
    timeoutMs: 2_000,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    openEntry: async (targetPage) => {
      await targetPage.setContent(entryHtml);
      return { httpStatus: 200 };
    },
    inspect: async (_targetPage, province) => ({
      province: province.name,
      status: "PROCEDURE_UNAVAILABLE",
      reasonCode: "HUELLAS_NOT_LISTED",
      httpStatus: 200,
      pagePath: "/icpplus/citar",
      procedureMatches: [],
    }),
  });

  assert.deepEqual(sleeps, [5_000]);
  await page.close();
});

test("clamps every non-fixture source and never converts a non-finite delay to zero", async () => {
  for (const { sourceUrl, delayMs } of [
    { sourceUrl: "https://example.com/public-entry", delayMs: 1 },
    { sourceUrl: "https://fixture.invalid/public-entry", delayMs: Number.NaN },
    { sourceUrl: "https://fixture.invalid/public-entry", delayMs: Number.POSITIVE_INFINITY },
  ]) {
    const page = await fixturePage(entryHtml);
    const sleeps: number[] = [];
    try {
      await runProvinceScout(page, {
        sourceUrl,
        delayMs,
        jitterMs: 0,
        timeoutMs: 2_000,
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
        openEntry: async (targetPage) => {
          await targetPage.setContent(entryHtml);
          return { httpStatus: 200 };
        },
        inspect: async (_targetPage, province) => ({
          province: province.name,
          status: "PROCEDURE_UNAVAILABLE",
          reasonCode: "HUELLAS_NOT_LISTED",
          httpStatus: 200,
          pagePath: "/icpplus/citar",
          procedureMatches: [],
        }),
      });

      assert.deepEqual(sleeps, [5_000]);
    } finally {
      await page.close();
    }
  }
});

test("uses the injected monotonic clock for polling budgets", async () => {
  const page = await fixturePage(entryHtml);
  let monotonicReads = 0;
  try {
    await runProvinceScout(page, {
      sourceUrl: "https://fixture.invalid/icpplus/index.html",
      delayMs: 0,
      maxProvinces: 1,
      timeoutMs: 2_000,
      monotonicNow: () => {
        monotonicReads += 1;
        return 100;
      },
      openEntry: async (targetPage) => {
        await targetPage.setContent(entryHtml);
        return { httpStatus: 200 };
      },
      inspect: async (_targetPage, province) => ({
        province: province.name,
        status: "PROCEDURE_UNAVAILABLE",
        reasonCode: "HUELLAS_NOT_LISTED",
        httpStatus: 200,
        pagePath: "/icpplus/citar",
        procedureMatches: [],
      }),
    });

    assert.ok(monotonicReads > 0);
  } finally {
    await page.close();
  }
});

test("caps the final delay plus jitter before handing it to the timer", async () => {
  const page = await fixturePage(entryHtml);
  const sleeps: number[] = [];
  try {
    await runProvinceScout(page, {
      sourceUrl: "https://fixture.invalid/icpplus/index.html",
      delayMs: Number.MAX_SAFE_INTEGER,
      jitterMs: Number.MAX_SAFE_INTEGER,
      random: () => 1,
      timeoutMs: 2_000,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
      openEntry: async (targetPage) => {
        await targetPage.setContent(entryHtml);
        return { httpStatus: 200 };
      },
      inspect: async (_targetPage, province) => ({
        province: province.name,
        status: "PROCEDURE_UNAVAILABLE",
        reasonCode: "HUELLAS_NOT_LISTED",
        httpStatus: 200,
        pagePath: "/icpplus/citar",
        procedureMatches: [],
      }),
    });

    assert.deepEqual(sleeps, [MAX_TIMER_DELAY_MS]);
  } finally {
    await page.close();
  }
});

test("rejects an unsafe programmatic source before any browser contact or report", async () => {
  const page = await fixturePage(entryHtml);
  let openCalls = 0;
  const unsafeSource = `https://user:secret${String.fromCharCode(64)}fixture.invalid/entry`;
  try {
    await assert.rejects(
      runProvinceScout(page, {
        sourceUrl: unsafeSource,
        delayMs: 0,
        openEntry: async () => {
          openCalls += 1;
          return { httpStatus: 200 };
        },
      }),
      /INVALID_SOURCE_URL/,
    );
    assert.equal(openCalls, 0);
  } finally {
    await page.close();
  }
});

test("reuses the same AdsPower page for every province", async () => {
  const page = await fixturePage(entryHtml);
  const contextIds = new Set<object>();
  const inspected: string[] = [];

  const matrix = await runProvinceScout(page, {
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    delayMs: 1_000,
    timeoutMs: 2_000,
    settleMs: 0,
    sleep: async () => undefined,
    openEntry: async (targetPage) => {
      await targetPage.setContent(entryHtml);
      return { httpStatus: 200 };
    },
    inspect: async (targetPage, province) => {
      contextIds.add(targetPage.context());
      inspected.push(province.name);
      return {
        province: province.name,
        status: "PROCEDURE_UNAVAILABLE",
        reasonCode: "HUELLAS_NOT_LISTED",
        httpStatus: 200,
        pagePath: "/icpplus/citar",
        procedureMatches: [],
      };
    },
  });

  assert.deepEqual(inspected, ["Asturias", "Barcelona"]);
  assert.equal(contextIds.size, 1);
  assert.equal(matrix.results.length, 2);
  await page.close();
});

test("can bound a diagnostic run to one province on the shared page", async () => {
  const page = await fixturePage(entryHtml);
  const attempted: string[] = [];
  const matrix = await runProvinceScout(page, {
    sourceUrl: "https://fixture.invalid/icpplus/index.html",
    delayMs: 0,
    maxProvinces: 1,
    timeoutMs: 1_000,
    openEntry: async (targetPage) => {
      await targetPage.setContent(entryHtml);
      return { httpStatus: 200 };
    },
    inspect: async (_targetPage, province) => {
      attempted.push(province.name);
      return {
        province: province.name,
        status: "PAGE_CHANGED",
        reasonCode: "SUBMIT_MISMATCH",
        httpStatus: 200,
        pagePath: "/icpplus/index.html",
        procedureMatches: [],
      };
    },
  });

  assert.deepEqual(attempted, ["Asturias"]);
  assert.deepEqual(matrix.resumeCursor?.completedProvinceCodes, []);
  assert.deepEqual(matrix.resumeCursor?.remainingProvinceCodes, ["33", "08"]);
  await page.close();
});

test("reports rate limiting and origin failures distinctly", async () => {
  const page = await fixturePage(entryHtml);
  try {
    const rateLimited = await runProvinceScout(page, {
      sourceUrl: "https://fixture.invalid/icpplus/index.html",
      timeoutMs: 1_000,
      openEntry: async (targetPage) => {
        await targetPage.setContent("<h1>Too many requests</h1>");
        return { httpStatus: 429, retryAfterMs: 120_000 };
      },
    });
    assert.equal(rateLimited.stopReason, "RATE_LIMITED");
    assert.equal(rateLimited.retryAfterMs, 120_000);

    const originError = await runProvinceScout(page, {
      sourceUrl: "https://fixture.invalid/icpplus/index.html",
      timeoutMs: 1_000,
      openEntry: async (targetPage) => {
        await targetPage.setContent("<h1>Service unavailable</h1>");
        return { httpStatus: 503 };
      },
    });
    assert.equal(originError.stopReason, "ORIGIN_ERROR");
  } finally {
    await page.close();
  }
});

test("emits a resumable public-code cursor and skips completed provinces", async () => {
  const page = await fixturePage(entryHtml);
  const openEntry = async (targetPage: Page) => {
    await targetPage.setContent(entryHtml);
    return { httpStatus: 200 };
  };
  try {
    const partial = await runProvinceScout(page, {
      sourceUrl: "https://fixture.invalid/icpplus/index.html",
      delayMs: 0,
      timeoutMs: 1_000,
      openEntry,
      inspect: async (_targetPage, province) => province.name === "Barcelona"
        ? {
            province: province.name,
            status: "RATE_LIMITED",
            reasonCode: "RATE_LIMITED",
            httpStatus: 429,
            pagePath: "/icpplus/index.html",
            procedureMatches: [],
            retryAfterMs: 120_000,
          }
        : {
            province: province.name,
            status: "PROCEDURE_UNAVAILABLE",
            reasonCode: "HUELLAS_NOT_LISTED",
            httpStatus: 200,
            pagePath: "/icpplus/citar",
            procedureMatches: [],
          },
    });
    assert.deepEqual(partial.resumeCursor, {
      completedProvinceCodes: ["33"],
      remainingProvinceCodes: ["08"],
      nextProvinceCode: "08",
      retryAfterMs: 120_000,
    });

    const resumedAttempts: string[] = [];
    const resumed = await runProvinceScout(page, {
      sourceUrl: "https://fixture.invalid/icpplus/index.html",
      delayMs: 0,
      timeoutMs: 1_000,
      openEntry,
      skipProvinceCodes: partial.resumeCursor?.completedProvinceCodes,
      inspect: async (_targetPage, province) => {
        resumedAttempts.push(province.name);
        return {
          province: province.name,
          status: "PROCEDURE_UNAVAILABLE",
          reasonCode: "HUELLAS_NOT_LISTED",
          httpStatus: 200,
          pagePath: "/icpplus/citar",
          procedureMatches: [],
        };
      },
    });
    assert.deepEqual(resumedAttempts, ["Barcelona"]);
    assert.deepEqual(resumed.resumeCursor?.remainingProvinceCodes, []);
  } finally {
    await page.close();
  }
});

test("does not mark page-change diagnostics as completed province checks", async () => {
  const page = await fixturePage(entryHtml);
  try {
    const matrix = await runProvinceScout(page, {
      sourceUrl: "https://fixture.invalid/icpplus/index.html",
      delayMs: 0,
      timeoutMs: 1_000,
      openEntry: async (targetPage) => {
        await targetPage.setContent(entryHtml);
        return { httpStatus: 200 };
      },
      inspect: async (_targetPage, province) => province.name === "Asturias"
        ? {
            province: province.name,
            status: "PAGE_CHANGED",
            reasonCode: "UNSAFE_ENTRY_FORM",
            httpStatus: 200,
            pagePath: "/icpplus/index.html",
            procedureMatches: [],
          }
        : {
            province: province.name,
            status: "RATE_LIMITED",
            reasonCode: "RATE_LIMITED",
            httpStatus: 429,
            pagePath: "/icpplus/index.html",
            procedureMatches: [],
          },
    });

    assert.deepEqual(matrix.resumeCursor?.completedProvinceCodes, []);
    assert.deepEqual(matrix.resumeCursor?.remainingProvinceCodes, ["33", "08"]);
  } finally {
    await page.close();
  }
});

test("uses proxy status only for an explicit proxy transport signal", async () => {
  const page = await fixturePage(entryHtml);
  try {
    const matrix = await runProvinceScout(page, {
      sourceUrl: "https://fixture.invalid/icpplus/index.html",
      timeoutMs: 1_000,
      openEntry: async () => {
        throw new Error("net::ERR_PROXY_CONNECTION_FAILED");
      },
    });
    assert.equal(matrix.stopReason, "PROXY_TRANSPORT_ERROR");
    assert.equal(matrix.entryStatus, "PROXY_TRANSPORT_ERROR");
  } finally {
    await page.close();
  }
});

test("blocks a cross-origin document navigation before the other origin is contacted", async () => {
  let externalDocumentRequests = 0;
  const external = await localServer((_request, response) => {
    externalDocumentRequests += 1;
    response.end("external");
  });
  const entry = await localServer((_request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(`${entryHtml}<script>
      document.querySelector('#btnAceptar').onclick = () => {
        location.href = '${external.origin}/unexpected';
      };
    </script>`);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${entry.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "asturias" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "CROSS_ORIGIN_REDIRECT");
    assert.equal(externalDocumentRequests, 0);
  } finally {
    await page.close();
    await entry.close();
    await external.close();
  }
});

test("blocks any same-origin final-submit endpoint before it is contacted", async () => {
  let finalEndpointRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url?.startsWith("/acCitar")) {
      finalEndpointRequests += 1;
      response.end("should never be reached");
      return;
    }
    response.end(`${entryHtml}<script>
      document.querySelector('#btnAceptar').onclick = () => location.href = '/acCitar';
    </script>`);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "asturias" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
    assert.equal(finalEndpointRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("classifies an action-bearing hidden field without exposing its name or value", async () => {
  let postRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "POST") {
      postRequests += 1;
      response.end("should never be reached");
      return;
    }
    response.end(`
      <h1>PROVINCIAS DISPONIBLES</h1>
      <form method="post" action="/citar">
        <label for="form">Seleccione provincia</label>
        <select id="form" name="provincia"><option value="asturias">Asturias</option></select>
        <input type="hidden" name="action" value="book">
        <input type="hidden" name="case" value="123">
        <button type="submit">Aceptar</button>
      </form>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "asturias" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "NONEMPTY_HIDDEN_FIELD");
    assert.equal(postRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("allows only a proven province-only POST with its fresh same-origin session", async () => {
  let postRequests = 0;
  let receivedCookie: string | undefined;
  let receivedReferer: string | undefined;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "POST" && request.url === "/citar") {
      postRequests += 1;
      receivedCookie = request.headers.cookie;
      receivedReferer = request.headers.referer;
      response.end(`
        <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <label for="tramite">Tramite</label>
        <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
      `);
      return;
    }
    response.setHeader("set-cookie", "ambient=private; Path=/");
    response.end(`
      <h1>PROVINCIAS DISPONIBLES</h1>
      <form method="post" action="/citar">
        <label for="form">Seleccione provincia</label>
        <select id="form" name="provincia"><option value="asturias">Asturias</option></select>
        <input type="hidden" name="idCaptcha" value="">
        <button id="btnAceptar" type="submit" name="continue" value="accept">Aceptar</button>
      </form>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "asturias" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "SUPPORTED");
    assert.equal(postRequests, 1);
    assert.equal(receivedCookie, "ambient=private");
    assert.equal(receivedReferer, `${server.origin}/index.html`);
  } finally {
    await page.close();
    await server.close();
  }
});

test("allows each exact DOM-proven public province GET once, including another product path", async () => {
  for (const targetPath of [
    "/icpplus/citar?p=1&locale=es",
    "/icpco/citar?p=38&locale=es",
  ]) {
    let targetRequests = 0;
    const requestBodies: string[] = [];
    const server = await localServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.method === "GET" && request.url === targetPath) {
        targetRequests += 1;
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          requestBodies.push(body);
          response.end(`
            <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
            <label for="tramite">Tramite</label>
            <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
          `);
        });
        return;
      }
      response.end(`
        <main id="divProvincias">
          <h1>PROVINCIAS DISPONIBLES</h1>
          <label for="form">Seleccione provincia</label>
          <select id="form"><option value="${targetPath}">Province fixture</option></select>
          <button id="btnAceptar" type="button"
            onclick="location.href = document.querySelector('#form').value">Aceptar</button>
        </main>
      `);
    });
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/icpplus/index.html`);
      const result = await inspectProvince(
        page,
        { name: targetPath.includes("p=1&") ? "Araba" : "S.Cruz Tenerife", value: targetPath },
        { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
      );

      assert.equal(result.status, "SUPPORTED");
      assert.equal(targetRequests, 1);
      assert.deepEqual(requestBodies, [""]);

      await page.goto(`${server.origin}/icpplus/index.html`);
      await page.goto(`${server.origin}${targetPath}`).catch(() => undefined);
      await page.waitForTimeout(50);
      assert.equal(targetRequests, 1);
    } finally {
      await page.close();
      await server.close();
    }
  }
});

test("allows one exact HTTP-proven query-stripping redirect to the public procedure route", async () => {
  let selectedRequests = 0;
  let redirectedRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/icpplus/citar?p=33&locale=es") {
      selectedRequests += 1;
      response.statusCode = 302;
      response.setHeader("location", "/icpplus/citar");
      response.end();
      return;
    }
    if (request.url === "/icpplus/citar") {
      redirectedRequests += 1;
      response.end(`
        <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <label for="tramite">Tramite</label>
        <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
      `);
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form">
          <option value="/icpplus/citar?p=33&amp;locale=es">Asturias</option>
        </select>
        <button id="btnAceptar" type="button"
          onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "/icpplus/citar?p=33&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "SUPPORTED");
    assert.equal(selectedRequests, 1);
    assert.equal(redirectedRequests, 1);
  } finally {
    await page.close();
    await server.close();
  }
});

test("does not generalize the HTTP-proven public redirect beyond one exact hop", async () => {
  let querylessRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/icpplus/citar?p=33&locale=es") {
      response.statusCode = 302;
      response.setHeader("location", "/icpplus/citar");
      response.end();
      return;
    }
    if (request.url === "/icpplus/citar") {
      querylessRequests += 1;
      response.statusCode = 302;
      response.setHeader("location", "/icpplus/citar");
      response.end();
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form">
          <option value="/icpplus/citar?p=33&amp;locale=es">Asturias</option>
        </select>
        <button id="btnAceptar" type="button"
          onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "/icpplus/citar?p=33&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
    assert.equal(querylessRequests, 1);
  } finally {
    await page.close();
    await server.close();
  }
});

test("reports blocked post-transition navigation using category and hash only", async () => {
  const cases = [
    {
      category: "SAME_ORIGIN_PUBLIC_REDIRECT",
      destination: "/icpplus/citar?p=33&locale=es&extra=1",
    },
    {
      category: "TSPD_BOOT",
      destination: `/TSPD/${"a".repeat(64)}`,
    },
    { category: "FINAL_ENDPOINT", destination: "/acEntrada" },
    { category: "OTHER", destination: "/unexpected" },
  ] as const;
  const hashes = new Set<string>();

  for (const fixture of cases) {
    let destinationRequests = 0;
    const server = await localServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/icpplus/citar?p=33&locale=es") {
        response.statusCode = 302;
        response.setHeader("location", fixture.destination);
        response.end();
        return;
      }
      if (request.url === fixture.destination) {
        destinationRequests += 1;
        response.end("must not be reached");
        return;
      }
      response.end(`
        <main id="divProvincias">
          <h1>PROVINCIAS DISPONIBLES</h1>
          <label for="form">Seleccione provincia</label>
          <select id="form">
            <option value="/icpplus/citar?p=33&amp;locale=es">Asturias</option>
          </select>
          <button id="btnAceptar" type="button"
            onclick="location.href = document.querySelector('#form').value">Aceptar</button>
        </main>
      `);
    });
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/icpplus/index.html`);
      const result = await inspectProvince(
        page,
        { name: "Asturias", value: "/icpplus/citar?p=33&locale=es" },
        { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
      );

      assert.equal(result.status, "PAGE_CHANGED");
      assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
      assert.equal(result.navigationCategory, fixture.category);
      assert.match(result.navigationHash ?? "", /^sha256:[0-9a-f]{64}$/);
      assert.equal(JSON.stringify(result).includes(fixture.destination), false);
      assert.equal(destinationRequests, 0);
      hashes.add(result.navigationHash ?? "");
    } finally {
      await page.close();
      await server.close();
    }
  }
  assert.equal(hashes.size, cases.length);
});

test("round-trips a blocked non-document final request as category and hash only", async () => {
  let finalRequests = 0;
  const blockedTarget = "/acValidarEntrada?opaque=do-not-report";
  const bodyMarker = "DO_NOT_REPORT_BODY";
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === blockedTarget) {
      finalRequests += 1;
      response.end("must not be reached");
      return;
    }
    if (request.url === "/icpplus/citar?p=5&locale=es") {
      response.end(`
        <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <label for="tramite">Tramite</label>
        <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
        <script>
          fetch(${JSON.stringify(blockedTarget)}, {
            method: 'POST',
            body: ${JSON.stringify(bodyMarker)},
          }).catch(() => {});
        </script>
      `);
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form">
          <option value="/icpplus/citar?p=5&amp;locale=es">Ávila</option>
        </select>
        <button id="btnAceptar" type="button"
          onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Ávila", value: "/icpplus/citar?p=5&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );
    const report = buildJsonMatrix({
      schemaVersion: "1.0",
      mode: "public-read-only",
      sourceUrl: `${server.origin}/icpplus/index.html`,
      generatedAt: "2026-07-20T15:00:00.000Z",
      stoppedEarly: true,
      stopReason: "PAGE_CHANGED",
      results: [result],
      summary: { PAGE_CHANGED: 1 },
    });
    const serializedResult = JSON.parse(report).results[0] as Record<string, unknown>;

    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
    assert.equal(result.navigationCategory, "FINAL_ENDPOINT");
    assert.match(result.navigationHash ?? "", /^sha256:[0-9a-f]{64}$/);
    assert.equal(serializedResult.navigationCategory, "FINAL_ENDPOINT");
    assert.equal(serializedResult.navigationHash, result.navigationHash);
    assert.equal(report.includes(blockedTarget), false);
    assert.equal(report.includes("do-not-report"), false);
    assert.equal(report.includes(bodyMarker), false);
    assert.equal(finalRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("keeps a generic blocked background POST critical with an OTHER diagnostic", async () => {
  let telemetryRequests = 0;
  const telemetryPath = "/telemetry";
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === telemetryPath) {
      telemetryRequests += 1;
      response.end("must not be reached");
      return;
    }
    if (request.url === "/icpplus/citar?p=5&locale=es") {
      response.end(`
        <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <label for="tramite">Tramite</label>
        <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
        <script>
          fetch(${JSON.stringify(telemetryPath)}, {
            method: 'POST',
            body: 'generic-background-post',
          }).catch(() => {});
        </script>
      `);
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form">
          <option value="/icpplus/citar?p=5&amp;locale=es">Avila</option>
        </select>
        <button id="btnAceptar" type="button"
          onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Avila", value: "/icpplus/citar?p=5&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
    assert.equal(result.navigationCategory, "OTHER");
    assert.match(result.navigationHash ?? "", /^sha256:[0-9a-f]{64}$/);
    assert.equal(telemetryRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("blocks background TSPD telemetry without overriding a recognized procedure result", async () => {
  let telemetryRequests = 0;
  const telemetryPath = `/TSPD/${"b".repeat(64)}`;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === telemetryPath) {
      telemetryRequests += 1;
      response.end("must not be reached");
      return;
    }
    if (request.url === "/icpplus/citar?p=5&locale=es") {
      response.end(`
        <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <label for="tramite">Tramite</label>
        <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
        <script>
          fetch(${JSON.stringify(telemetryPath)}, {
            method: 'POST',
            body: 'blocked-telemetry-fixture',
          }).catch(() => {});
        </script>
      `);
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form">
          <option value="/icpplus/citar?p=5&amp;locale=es">Ávila</option>
        </select>
        <button id="btnAceptar" type="button"
          onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Ávila", value: "/icpplus/citar?p=5&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "SUPPORTED");
    assert.equal(result.reasonCode, "HUELLAS_LISTED");
    assert.equal(result.navigationCategory, undefined);
    assert.equal(result.navigationHash, undefined);
    assert.equal(telemetryRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("classifies a province route returning to public entry as incomplete and resumable", async () => {
  let entryRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/icpplus/citar?p=2&locale=es") {
      response.statusCode = 302;
      response.setHeader("location", "/icpplus/index.html");
      response.end();
      return;
    }
    if (request.url === "/icpplus/index.html") entryRequests += 1;
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form">
          <option value="/icpplus/citar?p=2&amp;locale=es">Albacete</option>
        </select>
        <button id="btnAceptar" type="button"
          onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    const matrix = await runProvinceScout(page, {
      sourceUrl: `${server.origin}/icpplus/index.html`,
      delayMs: 0,
      maxProvinces: 1,
      settleMs: 0,
      timeoutMs: 2_000,
    });

    assert.equal(matrix.results[0]?.status, "PAGE_CHANGED");
    assert.equal(matrix.results[0]?.reasonCode, "PROVINCE_ROUTE_RETURNED_TO_ENTRY");
    assert.deepEqual(matrix.resumeCursor?.completedProvinceCodes, []);
    assert.deepEqual(matrix.resumeCursor?.remainingProvinceCodes, ["02"]);
    assert.ok(entryRequests >= 3);
  } finally {
    await page.close();
    await server.close();
  }
});

test("keeps the exact GET armed across local selection on the real public form shape", async () => {
  let selectedGets = 0;
  let unexpectedPosts = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "GET" && request.url === "/icpplus/citar?p=2&locale=es") {
      selectedGets += 1;
      response.end(`
        <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <label for="tramite">Tramite</label>
        <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
      `);
      return;
    }
    if (request.method === "POST") {
      unexpectedPosts += 1;
      response.end("must not be reached");
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>CITA PREVIA EXTRANJERÍA</h1>
        <p>Seleccione provincia para consultar los trámites disponibles.</p>
        <form method="post" action="/icpplus/index.html">
          <label for="form">Seleccione provincia</label>
          <select id="form" name="form">
            <option value="">Seleccione provincia</option>
            <option value="/icpplus/citar?p=2&amp;locale=es">Albacete</option>
          </select>
          <input type="hidden" name="opaqueState" value="fresh-public-state">
          <input type="hidden" name="emptyState" value="">
          <input id="btnAceptar" type="button" value="Aceptar"
            onclick="location.href = document.querySelector('#form').value">
          <input id="btnVolver" type="button" value="Volver">
        </form>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Albacete", value: "/icpplus/citar?p=2&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "SUPPORTED");
    assert.equal(selectedGets, 1);
    assert.equal(unexpectedPosts, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("marks a province unavailable only from an explicit public no-procedures notice", async () => {
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/icpplus/citar?p=2&locale=es") {
      response.end("<main>No hay trámites disponibles para la provincia seleccionada.</main>");
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form">
          <option value="/icpplus/citar?p=2&amp;locale=es">Albacete</option>
        </select>
        <button id="btnAceptar" type="button"
          onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Albacete", value: "/icpplus/citar?p=2&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PROCEDURE_UNAVAILABLE");
    assert.equal(result.reasonCode, "NO_PROCEDURES_FOR_PROVINCE");
  } finally {
    await page.close();
    await server.close();
  }
});

test("blocks a public province GET when the exact DOM-proven query is changed after arming", async () => {
  let alteredRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url?.includes("action=book")) {
      alteredRequests += 1;
      response.end("must not be reached");
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form">
          <option value="/icpplus/citar?p=15&locale=es">A Coruña</option>
        </select>
        <button id="btnAceptar" type="button"
          onclick="location.href = '/icpplus/citar?p=15&amp;locale=es&amp;action=book'">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/icpplus/index.html`);
    const result = await inspectProvince(
      page,
      { name: "A Coruña", value: "/icpplus/citar?p=15&locale=es" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
    assert.equal(alteredRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("blocks a province POST whose submit field carries an action command", async () => {
  let postRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "POST") {
      postRequests += 1;
      response.end("should never be reached");
      return;
    }
    response.end(`
      <h1>PROVINCIAS DISPONIBLES</h1>
      <form method="post" action="/citar">
        <label for="form">Seleccione provincia</label>
        <select id="form" name="provincia"><option value="asturias">Asturias</option></select>
        <button id="btnAceptar" type="submit" name="action" value="book">Aceptar</button>
      </form>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "asturias" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );
    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "SUBMIT_MISMATCH");
    assert.equal(postRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("reports only bounded transition-proof failure categories", async () => {
  const cases = [
    {
      expected: "MULTIPLE_PROVINCE_SELECTS",
      html: `
        <form method="post" action="/citar">
          <select name="_pd"><option value="asturias">Asturias</option></select>
          <select name="other"><option value="asturias">Asturias mirror</option></select>
          <button type="submit">Aceptar</button>
        </form>`,
    },
    {
      expected: "EXTRA_ENABLED_SELECT",
      html: `
        <form method="post" action="/citar">
          <select name="_pd"><option value="asturias">Asturias</option></select>
          <select name="other"><option value="x">Other</option></select>
          <button type="submit">Aceptar</button>
        </form>`,
    },
    {
      expected: "NONEMPTY_HIDDEN_FIELD",
      html: `
        <form method="post" action="/citar">
          <select name="_pd"><option value="asturias">Asturias</option></select>
          <input type="hidden" name="action" value="book">
          <button type="submit">Aceptar</button>
        </form>`,
    },
    {
      expected: "UNSAFE_VISIBLE_FIELD",
      html: `
        <form method="post" action="/citar">
          <select name="_pd"><option value="asturias">Asturias</option></select>
          <input name="documentNumber" value="fixture">
          <button type="submit">Aceptar</button>
        </form>`,
    },
    {
      expected: "SUBMIT_MISMATCH",
      html: `
        <form method="post" action="/citar">
          <select name="_pd"><option value="asturias">Asturias</option></select>
          <button type="submit" name="action" value="book">Aceptar</button>
        </form>`,
    },
    {
      expected: "ACTION_MISMATCH",
      html: `
        <form method="post" action="/acInfo">
          <select name="_pd"><option value="asturias">Asturias</option></select>
          <button type="submit">Aceptar</button>
        </form>`,
    },
  ] as const;

  for (const fixture of cases) {
    const page = await fixturePage(fixture.html);
    try {
      const guard = await ensureReadOnlyNetworkGuard(
        page,
        "https://fixture.invalid/icpplus/index.html",
      );
      assert.equal(await guard.armProvinceTransition("asturias"), false);
      assert.equal(guard.transitionFailureReason(), fixture.expected);
      assert.match(guard.transitionFailureReason() ?? "", /^[A-Z_]+$/);
    } finally {
      await page.close();
    }
  }
});

test("openPublicEntry blocks the manual Aceptar POST until its read-only guard is armed", async () => {
  let postRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "POST" && request.url === "/citar") {
      postRequests += 1;
      response.end(`
        <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
        <label for="tramite">Tramite</label>
        <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
      `);
      return;
    }
    response.end(`
      <h1>PROVINCIAS DISPONIBLES</h1>
      <form method="post" action="/citar">
        <label for="form">Seleccione provincia</label>
        <select id="form" name="_pd"><option value="barcelona">Barcelona</option></select>
        <button id="btnAceptar" type="submit">Aceptar</button>
      </form>
    `);
  });
  const entryUrl = `${server.origin}/index.html`;
  const unarmedPage = await browser.newPage();
  const armedPage = await browser.newPage();
  try {
    await openPublicEntry(unarmedPage, entryUrl, 2_000);
    await unarmedPage.getByLabel("Seleccione provincia").selectOption("barcelona");
    await unarmedPage.getByRole("button", { name: "Aceptar" }).click().catch(() => undefined);
    await unarmedPage.waitForTimeout(50);
    const unarmedGuard = await ensureReadOnlyNetworkGuard(unarmedPage, entryUrl);
    assert.equal(unarmedGuard.violationReason(), "UNSAFE_REQUEST_BLOCKED");
    assert.equal(postRequests, 0);

    await openPublicEntry(armedPage, entryUrl, 2_000);
    const armedGuard = await ensureReadOnlyNetworkGuard(armedPage, entryUrl);
    assert.equal(await armedGuard.armProvinceTransition("barcelona"), true);
    await armedPage.getByLabel("Seleccione provincia").selectOption("barcelona");
    await armedPage.getByRole("button", { name: "Aceptar" }).click();
    await armedPage.getByText(/TRAMITES DISPONIBLES/i).waitFor({ timeout: 2_000 });
    assert.equal(armedGuard.observedTransitionCount(), 1);
    assert.equal(postRequests, 1);
  } finally {
    await unarmedPage.close();
    await armedPage.close();
    await server.close();
  }
});

test("allows a fresh _pd province POST exactly once and blocks replay", async () => {
  let postRequests = 0;
  const bodies: string[] = [];
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "POST" && request.url === "/citar") {
      postRequests += 1;
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        bodies.push(body);
        response.end(`
          <h1>TRAMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA</h1>
          <label for="tramite">Tramite</label>
          <select id="tramite"><option value="h">POLICIA - TOMA DE HUELLAS</option></select>
        `);
      });
      return;
    }
    response.end(`
      <h1>PROVINCIAS DISPONIBLES</h1>
      <form method="post" action="/citar">
        <label for="form">Seleccione provincia</label>
        <select id="form" name="_pd"><option value="asturias">Asturias</option></select>
        <button id="btnAceptar" type="submit">Aceptar</button>
      </form>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "asturias" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );
    assert.equal(result.status, "SUPPORTED");
    assert.deepEqual(bodies, ["_pd=asturias"]);

    await page.evaluate(() => {
      document.body.innerHTML = `
        <form method="post" action="/citar">
          <select name="_pd"><option value="asturias" selected>Asturias</option></select>
        </form>`;
      document.querySelector("form")?.submit();
    });
    await page.waitForTimeout(50);
    assert.equal(postRequests, 1);
  } finally {
    await page.close();
    await server.close();
  }
});

test("blocks an added POST field and a province value changed after arming", async () => {
  for (const mutation of [
    `const extra = document.createElement('input'); extra.name = 'extra'; extra.value = 'x'; this.form.append(extra);`,
    `document.querySelector('select').value = 'barcelona';`,
  ]) {
    let postRequests = 0;
    const server = await localServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.method === "POST") {
        postRequests += 1;
        response.end("must not be reached");
        return;
      }
      response.end(`
        <h1>PROVINCIAS DISPONIBLES</h1>
        <form method="post" action="/citar">
          <label for="form">Seleccione provincia</label>
          <select id="form" name="_pd">
            <option value="asturias">Asturias</option>
            <option value="barcelona">Barcelona</option>
          </select>
          <button id="btnAceptar" type="submit" onclick="${mutation}">Aceptar</button>
        </form>
      `);
    });
    const page = await browser.newPage();
    try {
      await page.goto(`${server.origin}/index.html`);
      const result = await inspectProvince(
        page,
        { name: "Asturias", value: "asturias" },
        { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
      );
      assert.equal(result.status, "PAGE_CHANGED");
      assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
      assert.equal(postRequests, 0);
    } finally {
      await page.close();
      await server.close();
    }
  }
});

test("default-denies unknown same-origin resources before contact", async () => {
  let unknownRequests = 0;
  const server = await localServer((request, response) => {
    if (request.url === "/telemetry") unknownRequests += 1;
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end("ok");
  });
  const page = await browser.newPage();
  try {
    const guard = await ensureReadOnlyNetworkGuard(page, `${server.origin}/index.html`);
    await page.goto(`${server.origin}/index.html`);
    await page.evaluate(() => fetch("/telemetry").catch(() => undefined));
    await page.waitForTimeout(50);
    assert.equal(unknownRequests, 0);
    assert.equal(guard.violationReason(), undefined);
  } finally {
    await page.close();
    await server.close();
  }
});

test("default-denies unknown origins and subframe documents before contact", async () => {
  let externalRequests = 0;
  let frameRequests = 0;
  const external = await localServer((_request, response) => {
    externalRequests += 1;
    response.end("external");
  });
  const entry = await localServer((request, response) => {
    if (request.url === "/frame.html") frameRequests += 1;
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end("<main>public</main>");
  });
  const page = await browser.newPage();
  try {
    const guard = await ensureReadOnlyNetworkGuard(page, `${entry.origin}/index.html`);
    await page.goto(`${entry.origin}/index.html`);
    await page.evaluate((origin) => {
      const image = document.createElement("img");
      image.src = `${origin}/pixel.png`;
      document.body.append(image);
      const frame = document.createElement("iframe");
      frame.src = "/frame.html";
      document.body.append(frame);
    }, external.origin);
    await page.waitForTimeout(100);
    assert.equal(externalRequests, 0);
    assert.equal(frameRequests, 0);
    assert.equal(guard.violationReason(), undefined);
  } finally {
    await page.close();
    await entry.close();
    await external.close();
  }
});

test("allows an explicitly public same-origin static GET", async () => {
  let staticRequests = 0;
  const server = await localServer((request, response) => {
    if (request.url === "/assets/public.css") {
      staticRequests += 1;
      response.setHeader("content-type", "text/css");
      response.end("body { color: black; }");
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end('<link rel="stylesheet" href="/assets/public.css"><main>public</main>');
  });
  const page = await browser.newPage();
  try {
    await ensureReadOnlyNetworkGuard(page, `${server.origin}/index.html`);
    await page.goto(`${server.origin}/index.html`);
    assert.equal(staticRequests, 1);
  } finally {
    await page.close();
    await server.close();
  }
});

test("allows only the templated same-origin public boot script", async () => {
  let bootRequests = 0;
  const publicAsset = `/TSPD/${"a".repeat(64)}`;
  const server = await localServer((request, response) => {
    if (request.url === publicAsset) {
      bootRequests += 1;
      response.setHeader("content-type", "application/javascript");
      response.end("window.__publicBootLoaded = true;");
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(`<script src="${publicAsset}"></script><main>public</main>`);
  });
  const page = await browser.newPage();
  try {
    const guard = await ensureReadOnlyNetworkGuard(page, `${server.origin}/index.html`);
    await page.goto(`${server.origin}/index.html`);
    assert.equal(bootRequests, 1);
    assert.equal(
      await page.evaluate(() => (window as Window & { __publicBootLoaded?: boolean }).__publicBootLoaded),
      true,
    );
    assert.equal(guard.violationReason(), undefined);
  } finally {
    await page.close();
    await server.close();
  }
});

test("does not trust an unsafe citar URL supplied by a province option", async () => {
  let bookedRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url?.includes("action=book")) {
      bookedRequests += 1;
      response.end("should never be reached");
      return;
    }
    response.end(`
      <main id="divProvincias">
        <h1>PROVINCIAS DISPONIBLES</h1>
        <label for="form">Seleccione provincia</label>
        <select id="form"><option value="/citar?p=33&action=book">Asturias</option></select>
        <button id="btnAceptar" type="button" onclick="location.href = document.querySelector('#form').value">Aceptar</button>
      </main>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "/citar?p=33&action=book" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PAGE_CHANGED");
    assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
    assert.equal(bookedRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("does not follow a public citar redirect to a final endpoint", async () => {
  let finalEndpointRequests = 0;
  const requestedUrls: string[] = [];
  const server = await localServer((request, response) => {
    requestedUrls.push(request.url ?? "");
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "POST" && request.url === "/citar") {
      response.statusCode = 302;
      response.setHeader("location", "/acCitar");
      response.end();
      return;
    }
    if (request.url === "/acCitar") {
      finalEndpointRequests += 1;
      response.end("should never be reached");
      return;
    }
    response.end(`
      <h1>PROVINCIAS DISPONIBLES</h1>
      <form method="post" action="/citar">
        <label for="form">Seleccione provincia</label>
        <select id="form" name="_pd"><option value="asturias">Asturias</option></select>
        <button id="btnAceptar" type="submit">Aceptar</button>
      </form>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "asturias" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "PAGE_CHANGED");
    assert.deepEqual(requestedUrls, ["/index.html", "/citar"]);
    assert.equal(result.reasonCode, "UNSAFE_NAVIGATION_BLOCKED");
    assert.equal(finalEndpointRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("guards the first entry navigation and never follows its redirect", async () => {
  let redirectedRequests = 0;
  const external = await localServer((_request, response) => {
    redirectedRequests += 1;
    response.end("should never be reached");
  });
  const entry = await localServer((_request, response) => {
    response.statusCode = 302;
    response.setHeader("location", `${external.origin}/external`);
    response.end();
  });
  const page = await browser.newPage();
  try {
    const matrix = await runProvinceScout(page, {
      sourceUrl: `${entry.origin}/index.html`,
      delayMs: 1_000,
      timeoutMs: 2_000,
      settleMs: 0,
    });

    assert.equal(matrix.stoppedEarly, true);
    assert.equal(matrix.stopReason, "PAGE_CHANGED");
    assert.equal(matrix.entryStatus, "CROSS_ORIGIN_REDIRECT");
    assert.equal(redirectedRequests, 0);
  } finally {
    await page.close();
    await entry.close();
    await external.close();
  }
});

test("blocks a POST emitted by entry-page JavaScript during the first load", async () => {
  let postRequests = 0;
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "POST") {
      postRequests += 1;
      response.end("should never be reached");
      return;
    }
    response.end(`${entryHtml}<script>
      fetch('/citar?province=asturias', { method: 'POST', body: 'action=book' }).catch(() => {});
    </script>`);
  });
  const page = await browser.newPage();
  try {
    const matrix = await runProvinceScout(page, {
      sourceUrl: `${server.origin}/index.html`,
      delayMs: 1_000,
      timeoutMs: 2_000,
      settleMs: 0,
    });

    assert.equal(matrix.stoppedEarly, true);
    assert.equal(matrix.stopReason, "PAGE_CHANGED");
    assert.ok([
      "UNSAFE_REQUEST_BLOCKED",
      "UNSAFE_NAVIGATION_BLOCKED",
    ].includes(matrix.entryStatus ?? matrix.results[0]?.reasonCode ?? ""));
    assert.equal(postRequests, 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("records the actual procedure-page HTTP status", async () => {
  const server = await localServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.method === "POST" && request.url === "/citar") {
      response.statusCode = 503;
      response.end("Servicio temporalmente no disponible");
      return;
    }
    response.end(`
      <h1>PROVINCIAS DISPONIBLES</h1>
      <form method="post" action="/citar">
        <label for="form">Seleccione provincia</label>
        <select id="form" name="_pd"><option value="asturias">Asturias</option></select>
        <button id="btnAceptar" type="submit">Aceptar</button>
      </form>
    `);
  });
  const page = await browser.newPage();
  try {
    await page.goto(`${server.origin}/index.html`);
    const result = await inspectProvince(
      page,
      { name: "Asturias", value: "asturias" },
      { settleMs: 0, timeoutMs: 2_000, httpStatus: 200 },
    );

    assert.equal(result.status, "ORIGIN_ERROR");
    assert.equal(result.reasonCode, "ORIGIN_ERROR");
    assert.equal(result.httpStatus, 503);
  } finally {
    await page.close();
    await server.close();
  }
});
