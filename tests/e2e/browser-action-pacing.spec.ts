import { expect, test } from "@playwright/test";

import {
  BrowserActionSequence,
} from "../../src/runtime/index.js";
import { selectOptionBySemanticTarget } from "../../src/handlers/index.js";

test("real UI effects are separated by one second and filling is visibly progressive", async ({
  page,
}) => {
  await page.setContent(`
    <label>Office
      <select id="office">
        <option value="A">A</option>
        <option value="B">B</option>
      </select>
    </label>
    <label>Email <input id="email"></label>
    <button type="button">Continue</button>
    <script>
      window.actionEvents = [];
      for (const type of [
        "mousemove",
        "keydown",
        "keyup",
        "pointerdown",
        "pointerup",
        "change",
        "input",
        "click",
      ]) {
        document.addEventListener(type, (event) => {
          window.actionEvents.push({
            type,
            id: event.target.id || event.target.tagName,
            at: performance.now(),
            trusted: event.isTrusted,
          });
        }, true);
      }
    </script>
  `);

  const sequence = new BrowserActionSequence({ delayMs: 1_000 });
  await selectOptionBySemanticTarget(
    page.locator("#office"),
    ["B"],
    false,
    sequence,
  );
  await sequence.fill(page, page.locator("#email"), "person@example.test");
  await sequence.click(page, page.getByRole("button", { name: "Continue" }));

  const events = await page.evaluate(() =>
    (window as unknown as {
      actionEvents: Array<{
        type: string;
        id: string;
        at: number;
        trusted: boolean;
      }>;
    }).actionEvents
  );
  const selectChange = events.find(({ type, id }) =>
    type === "change" && id === "office"
  );
  const inputEvents = events.filter(({ type, id }) =>
    type === "input" && id === "email"
  );
  const keyboardEvents = events.filter(({ type, id }) =>
    ["keydown", "keyup"].includes(type) && id === "email"
  );
  const buttonClick = events.find(({ type, id }) =>
    type === "click" && id === "BUTTON"
  );
  const buttonDown = events.find(({ type, id }) =>
    type === "pointerdown" && id === "BUTTON"
  );
  const buttonUp = events.find(({ type, id }) =>
    type === "pointerup" && id === "BUTTON"
  );

  expect(selectChange).toBeDefined();
  expect(selectChange?.trusted).toBe(true);
  expect(inputEvents).toHaveLength("person@example.test".length);
  expect(inputEvents.every(({ trusted }) => trusted)).toBe(true);
  expect(keyboardEvents).toHaveLength("person@example.test".length * 2);
  expect(keyboardEvents.every(({ trusted }) => trusted)).toBe(true);
  expect(buttonClick).toBeDefined();
  expect(buttonUp!.at - buttonDown!.at).toBeGreaterThanOrEqual(60);
  expect(inputEvents[0]!.at - selectChange!.at).toBeGreaterThanOrEqual(900);
  expect(inputEvents.at(-1)!.at - inputEvents[0]!.at).toBeGreaterThanOrEqual(400);
  expect(buttonClick!.at - inputEvents.at(-1)!.at).toBeGreaterThanOrEqual(900);
});

test("zero-delay filling still uses trusted keyboard events instead of DOM assignment", async ({
  page,
}) => {
  await page.setContent(`
    <label>Email <input id="email" value="old@example.test"></label>
    <script>
      window.inputEvidence = [];
      for (const type of ["keydown", "keyup", "input"]) {
        document.querySelector("#email").addEventListener(type, (event) => {
          window.inputEvidence.push({ type, trusted: event.isTrusted });
        });
      }
    </script>
  `);

  const sequence = new BrowserActionSequence({ delayMs: 0 });
  await sequence.fill(page, page.locator("#email"), "new@example.test");

  const evidence = await page.evaluate(() =>
    (window as unknown as {
      inputEvidence: Array<{ type: string; trusted: boolean }>;
    }).inputEvidence
  );
  expect(await page.locator("#email").inputValue()).toBe("new@example.test");
  expect(evidence.filter(({ type }) => type === "keydown").length)
    .toBeGreaterThanOrEqual("new@example.test".length + 2);
  expect(evidence.every(({ trusted }) => trusted)).toBe(true);
});

test("long native selects use trusted keyboard input and commit the exact target", async ({
  page,
}) => {
  const ordinary = Array.from({ length: 24 }, (_, index) =>
    `<option value="${index}">Option ${index}</option>`
  ).join("");
  await page.setContent(`
    <select id="nationality">
      ${ordinary}
      <option value="target">Zeta Target</option>
    </select>
    <script>
      window.changeTrusted = null;
      document.querySelector("#nationality").addEventListener("change", (event) => {
        window.changeTrusted = event.isTrusted;
      });
    </script>
  `);

  const fractions = [0, 0.5, 0.999999];
  let fractionIndex = 0;
  const sequence = new BrowserActionSequence({
    delayMs: 0,
    typingDelayMs: 20,
    typingJitterMs: 60,
    random: () => fractions[fractionIndex++ % fractions.length]!,
  });
  await selectOptionBySemanticTarget(
    page.locator("#nationality"),
    ["Zeta Target"],
    false,
    sequence,
  );

  expect(await page.locator("#nationality").inputValue()).toBe("target");
  expect(await page.evaluate(() =>
    (window as unknown as { changeTrusted: boolean | null }).changeTrusted
  )).toBe(true);
});

test("native typeahead commits one procedure and sends one backend request", async ({
  page,
}) => {
  const procedures = Array.from({ length: 17 }, (_, index) =>
    `<option value="${index}">Procedure ${index}</option>`
  ).join("");
  await page.route("http://fixture.local/**", async (route) => {
    if (route.request().url().endsWith("/procedure")) {
      await route.fulfill({
        contentType: "text/html",
        body: `<select id="procedure">
          ${procedures}
          <option value="4010">Target procedure</option>
        </select>
        <script>
          document.querySelector("#procedure").addEventListener("change", (event) => {
            fetch("/muestraMensajesTramite", {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: "tramite=" + event.target.value,
            });
          });
        </script>`,
      });
      return;
    }
    await route.fulfill({ status: 200, body: "ok" });
  });
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/muestraMensajesTramite")) {
      requests.push(request.postData() ?? "");
    }
  });
  await page.goto("http://fixture.local/procedure");

  const sequence = new BrowserActionSequence({ delayMs: 0 });
  await selectOptionBySemanticTarget(
    page.locator("#procedure"),
    ["Target procedure"],
    false,
    sequence,
  );
  await expect.poll(() => requests).toEqual(["tramite=4010"]);
});

test("native select navigation skips disabled options without overshooting", async ({
  page,
}) => {
  await page.setContent(`
    <select id="office">
      <option value="" disabled>Choose</option>
      <option value="a">Office A</option>
      <option value="b">Office B</option>
      <option value="c">Office C</option>
    </select>
  `);
  const sequence = new BrowserActionSequence({ delayMs: 0 });
  await selectOptionBySemanticTarget(
    page.locator("#office"),
    ["Office B"],
    false,
    sequence,
  );
  expect(await page.locator("#office").inputValue()).toBe("b");
});

test("an action timeout covers target discovery and prevents a late click", async ({
  page,
}) => {
  await page.setContent(`
    <button id="late" hidden type="button">Continue</button>
    <script>
      window.lateClicks = 0;
      document.querySelector("#late").addEventListener("click", () => {
        window.lateClicks += 1;
      });
      setTimeout(() => { document.querySelector("#late").hidden = false; }, 150);
    </script>
  `);
  page.setDefaultTimeout(800);
  const sequence = new BrowserActionSequence({ delayMs: 0 });
  const startedAt = performance.now();
  await expect(sequence.click(page, page.locator("#late"), { timeout: 25 }))
    .rejects.toThrow(/timed out|Timeout/i);
  expect(performance.now() - startedAt).toBeLessThan(300);
  await page.waitForTimeout(250);
  expect(await page.evaluate(() =>
    (window as unknown as { lateClicks: number }).lateClicks
  )).toBe(0);
});

test("off-screen controls are reached through gradual wheel steps before interaction", async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.setContent(`
    <style>
      body { margin: 0; min-height: 3200px; }
      #target { position: absolute; top: 2400px; left: 300px; }
    </style>
    <button id="target" type="button">Continue</button>
    <script>
      window.motionEvidence = [];
      for (const type of ["wheel", "scroll", "mousemove", "click"]) {
        window.addEventListener(type, (event) => {
          window.motionEvidence.push({
            type,
            trusted: event.isTrusted,
            scrollY: window.scrollY,
            at: performance.now(),
          });
        }, true);
      }
    </script>
  `);

  const target = page.locator("#target");
  const sequence = new BrowserActionSequence({
    delayMs: 0,
    targetSettleMs: 300,
    targetSettleJitterMs: 0,
  });
  await sequence.click(page, target);

  const evidence = await page.evaluate(() =>
    (window as unknown as {
      motionEvidence: Array<{
        type: string;
        trusted: boolean;
        scrollY: number;
        at: number;
      }>;
    }).motionEvidence
  );
  const wheels = evidence.filter(({ type }) => type === "wheel");
  const moves = evidence.filter(({ type }) => type === "mousemove");
  const click = evidence.find(({ type }) => type === "click");
  const box = await target.boundingBox();

  expect(wheels.length).toBeGreaterThan(3);
  expect(wheels.every(({ trusted }) => trusted)).toBe(true);
  expect(new Set(wheels.map(({ scrollY }) => scrollY)).size).toBeGreaterThan(3);
  expect(moves.length).toBeGreaterThan(3);
  expect(moves.every(({ trusted }) => trusted)).toBe(true);
  expect(click?.trusted).toBe(true);
  expect(click!.at - wheels.at(-1)!.at).toBeGreaterThanOrEqual(250);
  expect(box).not.toBeNull();
  expect(box!.y + box!.height / 2).toBeGreaterThanOrEqual(32);
  expect(box!.y + box!.height / 2).toBeLessThanOrEqual(568);
});
