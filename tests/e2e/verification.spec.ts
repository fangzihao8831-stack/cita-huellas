import { expect, test } from "@playwright/test";

import { findEarliestSlot } from "../../src/handlers/index.js";
import {
  discardVerification,
  verification,
} from "../../src/interaction/index.js";

const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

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

function readPngSize(image: Buffer): { width: number; height: number } {
  return {
    width: image.readUInt32BE(16),
    height: image.readUInt32BE(20),
  };
}
