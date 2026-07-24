import { expect, test } from "@playwright/test";

import {
  BrowserActionSequence,
  LIVE_BROWSER_CLICK_DELAY_MS,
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
  await sequence.performAt(
    page,
    page.locator("#office"),
    () => selectOptionBySemanticTarget(page.locator("#office"), ["B"]),
    "select",
  );
  await sequence.fill(page, page.locator("#email"), "person@example.test");
  await sequence.perform(
    page,
    () => page.getByRole("button", { name: "Continue" }).click({
      delay: LIVE_BROWSER_CLICK_DELAY_MS,
    }),
    "click",
  );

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
  expect(buttonUp!.at - buttonDown!.at).toBeGreaterThanOrEqual(100);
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

  await selectOptionBySemanticTarget(
    page.locator("#nationality"),
    ["Zeta Target"],
  );

  expect(await page.locator("#nationality").inputValue()).toBe("target");
  expect(await page.evaluate(() =>
    (window as unknown as { changeTrusted: boolean | null }).changeTrusted
  )).toBe(true);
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
  await sequence.performAt(
    page,
    target,
    () => target.click({ delay: LIVE_BROWSER_CLICK_DELAY_MS }),
    "click",
  );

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
  expect(click!.at - wheels.at(-1)!.at).toBeGreaterThanOrEqual(350);
  expect(box).not.toBeNull();
  expect(box!.y + box!.height / 2).toBeGreaterThanOrEqual(32);
  expect(box!.y + box!.height / 2).toBeLessThanOrEqual(568);
});
