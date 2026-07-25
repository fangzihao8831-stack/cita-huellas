import type { Locator, Page } from "playwright";

type VerificationSource =
  | "IMAGE"
  | "CANVAS"
  | "IFRAME"
  | "SVG"
  | "CONTAINER";

export interface VerificationOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface VerificationResult {
  readonly image: Buffer;
  readonly source: VerificationSource;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

export type VerificationWorkflowErrorCode =
  | "VERIFICATION_IMAGE_NOT_FOUND"
  | "VERIFICATION_MODEL_NOT_STARTED"
  | "VERIFICATION_MODEL_REJECTED"
  | "VERIFICATION_RELOAD_FAILED"
  | "VERIFICATION_ADVANCE_FAILED"
  | "VERIFICATION_INPUT_NOT_FOUND"
  | "VERIFICATION_FILL_FAILED"
  | "VERIFICATION_CLEARED_AFTER_FILL";

export class VerificationWorkflowError extends Error {
  public constructor(readonly code: VerificationWorkflowErrorCode) {
    super(code);
    this.name = "VerificationWorkflowError";
  }
}

export interface VerificationRecognitionDecision {
  readonly answer: string;
  readonly confidence: number;
  readonly accepted: boolean;
  readonly review: boolean;
}

export interface VerificationFillResult {
  readonly answer: string;
  readonly selector: "#captcha" | 'input[name="txtCaptcha"]';
  readonly immediateValue: string;
  readonly settledValue: string;
}

export interface VerificationFillOptions {
  readonly inputTimeoutMs?: number;
}

export interface VerificationReloadOptions {
  readonly timeoutMs?: number;
}

export interface VerificationAdvanceOptions {
  readonly timeoutMs?: number;
}

interface VerificationCandidate {
  readonly locator: Locator;
  readonly source: VerificationSource;
  readonly score: number;
  readonly width: number;
  readonly height: number;
}

interface VerificationCandidateSnapshot {
  readonly source: VerificationSource;
  readonly score: number;
  readonly width: number;
  readonly height: number;
}

interface VerificationCapture {
  readonly image: Buffer;
  readonly width: number;
  readonly height: number;
  readonly key: string;
}

const VERIFICATION_VISUAL_SELECTOR = [
  "img",
  "canvas",
  "iframe",
  "svg",
  'object[type*="image" i]',
  '[id*="captcha" i]:not(input):not(textarea):not(select):not(script):not(style)',
  '[class*="captcha" i]:not(input):not(textarea):not(select):not(script):not(style)',
].join(",");

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export async function verification(
  page: Page,
  options: VerificationOptions = {},
): Promise<VerificationResult | null> {
  const timeoutMs = nonNegativeInteger(options.timeoutMs ?? 5_000, "timeoutMs");
  const pollIntervalMs = positiveInteger(
    options.pollIntervalMs ?? 200,
    "pollIntervalMs",
  );
  const deadlineAt = Date.now() + timeoutMs;

  do {
    const candidates = await findVerificationCandidates(page);
    for (const candidate of candidates) {
      try {
        const capture = await captureStableVerification(page, candidate);
        if (capture === null) continue;
        return {
          image: capture.image,
          source: candidate.source,
          width: capture.width,
          height: capture.height,
          bytes: capture.image.length,
        };
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "VERIFICATION_IMAGE_INVALID"
        ) {
          throw error;
        }
      }
    }

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(pollIntervalMs, remainingMs));
  } while (true);
}

export function discardVerification(
  result: VerificationResult | null,
): void {
  result?.image.fill(0);
}

export async function fillVerificationAnswer(
  page: Page,
  decision: VerificationRecognitionDecision,
  options: VerificationFillOptions = {},
): Promise<VerificationFillResult> {
  if (!decision.accepted) {
    throw new VerificationWorkflowError("VERIFICATION_MODEL_REJECTED");
  }

  const target = await findVerificationInput(
    page,
    nonNegativeInteger(options.inputTimeoutMs ?? 5_000, "inputTimeoutMs"),
  );
  if (target === null) {
    throw new VerificationWorkflowError("VERIFICATION_INPUT_NOT_FOUND");
  }

  try {
    await target.locator.fill(decision.answer);
  } catch {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }

  let immediateValue: string;
  try {
    immediateValue = await target.locator.inputValue();
  } catch {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }
  if (immediateValue !== decision.answer) {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }

  await page.waitForTimeout(150);

  let settledValue: string;
  try {
    settledValue = await target.locator.inputValue();
  } catch {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }
  if (settledValue.length === 0) {
    throw new VerificationWorkflowError("VERIFICATION_CLEARED_AFTER_FILL");
  }
  if (settledValue !== decision.answer) {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }

  return {
    answer: decision.answer,
    selector: target.selector,
    immediateValue,
    settledValue,
  };
}

export async function reloadVerificationChallenge(
  page: Page,
  options: VerificationReloadOptions = {},
): Promise<void> {
  const timeoutMs = nonNegativeInteger(options.timeoutMs ?? 5_000, "timeoutMs");
  const imageSelector = 'img[alt="captcha" i]';
  const image = page.locator(imageSelector).first();
  const previousSource = await image.getAttribute("src").catch(() => null);
  const reload = page.locator('a[title="Recargar Captcha" i]').first();

  if (
    previousSource === null ||
    await reload.count() === 0 ||
    !(await reload.isVisible().catch(() => false))
  ) {
    throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
  }

  try {
    await reload.click();
    await page.waitForFunction(
      ({ selector, previous }) => {
        const element = document.querySelector(selector);
        return element instanceof HTMLImageElement &&
          element.complete &&
          element.naturalWidth > 0 &&
          element.naturalHeight > 0 &&
          element.getAttribute("src") !== previous;
      },
      { selector: imageSelector, previous: previousSource },
      { timeout: timeoutMs },
    );
  } catch {
    throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
  }
}

export async function advanceAfterVerification(
  page: Page,
  options: VerificationAdvanceOptions = {},
): Promise<void> {
  const timeoutMs = nonNegativeInteger(options.timeoutMs ?? 5_000, "timeoutMs");
  const next = page.locator([
    "#btnSiguiente",
    'input[type="submit"][value="Siguiente" i]',
    'input[type="button"][value="Siguiente" i]',
    'button:has-text("Siguiente")',
  ].join(",")).first();
  if (
    await next.count() === 0 ||
    !(await next.isVisible().catch(() => false)) ||
    !(await next.isEnabled().catch(() => false))
  ) {
    throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
  }

  try {
    await next.click();
    const deadlineAt = Date.now() + timeoutMs;
    do {
      const yes = await findVisibleSlotConfirmation(page);
      if (yes !== null) {
        await yes.click();
        await waitUntilControlLeaves(page, next, deadlineAt);
        return;
      }
      if (!(await next.isVisible().catch(() => false))) return;
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) break;
      await page.waitForTimeout(Math.min(50, remainingMs));
    } while (true);
  } catch (error) {
    if (
      error instanceof VerificationWorkflowError &&
      error.code === "VERIFICATION_ADVANCE_FAILED"
    ) {
      throw error;
    }
    throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
  }

  throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
}

async function findVisibleSlotConfirmation(page: Page): Promise<Locator | null> {
  const buttons = page.locator("button:visible");
  let match: Locator | null = null;
  for (let index = 0; index < await buttons.count(); index += 1) {
    const button = buttons.nth(index);
    const label = (await button.innerText())
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .trim()
      .toLocaleLowerCase("es");
    if (label !== "si") continue;
    if (match !== null) {
      throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
    }
    match = button;
  }
  return match;
}

async function waitUntilControlLeaves(
  page: Page,
  control: Locator,
  deadlineAt: number,
): Promise<void> {
  do {
    if (!(await control.isVisible().catch(() => false))) return;
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
    }
    await page.waitForTimeout(Math.min(50, remainingMs));
  } while (true);
}

async function findVerificationInput(
  page: Page,
  timeoutMs: number,
): Promise<{
  readonly locator: Locator;
  readonly selector: "#captcha" | 'input[name="txtCaptcha"]';
} | null> {
  const candidates = [
    {
      selector: "#captcha" as const,
      locator: page.locator("input#captcha, textarea#captcha"),
    },
    {
      selector: 'input[name="txtCaptcha"]' as const,
      locator: page.locator('input[name="txtCaptcha"]'),
    },
  ];

  const deadlineAt = Date.now() + timeoutMs;
  do {
    for (const candidate of candidates) {
      const count = await candidate.locator.count();
      for (let index = 0; index < count; index += 1) {
        const locator = candidate.locator.nth(index);
        if (
          await locator.isVisible().catch(() => false) &&
          await locator.isEditable().catch(() => false)
        ) {
          return { locator, selector: candidate.selector };
        }
      }
    }

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(50, remainingMs));
  } while (true);
}

async function captureStableVerification(
  page: Page,
  candidate: VerificationCandidate,
): Promise<VerificationCapture | null> {
  const first = await captureVerification(candidate);
  if (first === null) return null;
  await page.waitForTimeout(120);
  const second = await captureVerification(candidate);
  if (
    second === null ||
    first.key !== second.key ||
    first.width !== second.width ||
    first.height !== second.height ||
    !first.image.equals(second.image)
  ) {
    first.image.fill(0);
    second?.image.fill(0);
    return null;
  }
  first.image.fill(0);
  return second;
}

async function captureVerification(
  candidate: VerificationCandidate,
): Promise<VerificationCapture | null> {
  const raster = await candidate.locator
    .evaluate(async (element) => {
      if (
        !(element instanceof HTMLImageElement) &&
        !(element instanceof HTMLCanvasElement)
      ) {
        return null;
      }
      if (element instanceof HTMLImageElement) {
        if (!element.complete) return null;
        await element.decode().catch(() => undefined);
        if (element.naturalWidth === 0 || element.naturalHeight === 0) return null;
      }
      const rectangle = element.getBoundingClientRect();
      const useNaturalImageSize =
        element instanceof HTMLImageElement &&
        element.naturalWidth >= 20 &&
        element.naturalHeight >= 10;
      const width = useNaturalImageSize
        ? element.naturalWidth
        : Math.max(1, Math.round(rectangle.width));
      const height = useNaturalImageSize
        ? element.naturalHeight
        : Math.max(1, Math.round(rectangle.height));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (context === null) return null;
      try {
        context.drawImage(element, 0, 0, width, height);
        return {
          data: canvas.toDataURL("image/png").slice("data:image/png;base64,".length),
          width,
          height,
          key:
            element instanceof HTMLImageElement
              ? `${element.currentSrc}|${element.naturalWidth}x${element.naturalHeight}`
              : `${element.width}x${element.height}`,
        };
      } catch {
        return null;
      }
    })
    .catch(() => null);

  if (raster !== null) {
    const image = Buffer.from(raster.data, "base64");
    validatePng(image);
    return { image, width: raster.width, height: raster.height, key: raster.key };
  }

  const box = await candidate.locator.boundingBox().catch(() => null);
  if (box === null) return null;
  const image = await candidate.locator.screenshot({
    type: "png",
    animations: "disabled",
    scale: "css",
  });
  validatePng(image);
  const width = Math.max(1, Math.round(box.width));
  const height = Math.max(1, Math.round(box.height));
  return { image, width, height, key: `${width}x${height}` };
}

function validatePng(image: Buffer): void {
  if (
    image.length < PNG_SIGNATURE.length ||
    !image.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    image.fill(0);
    throw new Error("VERIFICATION_IMAGE_INVALID");
  }
}

async function findVerificationCandidates(
  page: Page,
): Promise<VerificationCandidate[]> {
  const visuals = page.locator(VERIFICATION_VISUAL_SELECTOR);
  const count = await visuals.count();
  const candidates: VerificationCandidate[] = [];

  for (let index = 0; index < count; index += 1) {
    const locator = visuals.nth(index);
    const snapshot = await locator
      .evaluate<VerificationCandidateSnapshot | null>((element) => {
        const marker =
          /\b(captcha|recaptcha|hcaptcha|verificacion humana|codigo de verificacion|introduzca el codigo|comprobacion de seguridad)\b/;
        const html = element as HTMLElement;
        const style = getComputedStyle(element);
        const rectangle = element.getBoundingClientRect();
        if (
          rectangle.width < 20 ||
          rectangle.height < 10 ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.opacity === "0"
        ) {
          return null;
        }

        const directCorpus = [
          element.id,
          element.getAttribute("name") ?? "",
          element.getAttribute("class") ?? "",
          element.getAttribute("src") ?? "",
          element.getAttribute("alt") ?? "",
          element.getAttribute("title") ?? "",
          element.getAttribute("aria-label") ?? "",
          element.getAttribute("data-sitekey") ?? "",
        ].join(" ");
        const normalizedDirectCorpus = directCorpus
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLocaleLowerCase("es");
        if (
          element instanceof HTMLImageElement &&
          (
            element.naturalWidth === 0 ||
            element.naturalHeight === 0 ||
            /\b(escuchar|recargar|actualizar|sonora|audio|speaker|reload|refresh)\b/.test(
              normalizedDirectCorpus,
            )
          )
        ) {
          return null;
        }
        const directMarker = marker.test(
          normalizedDirectCorpus,
        );

        let contextDistance: number | null = null;
        let ancestor = html.parentElement;
        for (let distance = 1; distance <= 3 && ancestor; distance += 1) {
          const text = (ancestor.innerText || ancestor.textContent || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 2_000);
          if (
            marker.test(
              text
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .toLocaleLowerCase("es"),
            )
          ) {
            contextDistance = distance;
            break;
          }
          ancestor = ancestor.parentElement;
        }
        if (!directMarker && contextDistance === null) return null;

        const tag = element.tagName.toLocaleLowerCase("en");
        const source: VerificationSource =
          tag === "img" || tag === "object"
            ? "IMAGE"
            : tag === "canvas"
              ? "CANVAS"
              : tag === "iframe"
                ? "IFRAME"
                : tag === "svg"
                  ? "SVG"
                  : "CONTAINER";
        const visual = source !== "CONTAINER";
        let score = visual ? 100 : 0;
        if (directMarker) score += visual ? 200 : 60;
        if (contextDistance !== null) score += 60 - contextDistance * 10;
        if (
          rectangle.width >= 80 &&
          rectangle.width <= 500 &&
          rectangle.height >= 25 &&
          rectangle.height <= 180
        ) {
          score += 10;
        }
        return {
          source,
          score,
          width: rectangle.width,
          height: rectangle.height,
        };
      })
      .catch(() => null);
    if (snapshot) candidates.push({ locator, ...snapshot });
  }

  if (candidates.length === 0) {
    const region = await findVerificationRegion(page);
    if (region) candidates.push(region);
  }

  return candidates.sort(
    (left, right) =>
      right.score - left.score ||
      left.width * left.height - right.width * right.height,
  );
}

async function findVerificationRegion(
  page: Page,
): Promise<VerificationCandidate | null> {
  const markers = page.getByText(
    /captcha|recaptcha|hcaptcha|verificaci[oó]n humana|c[oó]digo de verificaci[oó]n|introduzca el c[oó]digo|comprobaci[oó]n de seguridad/i,
  );
  let best: VerificationCandidate | null = null;
  for (let index = 0; index < (await markers.count()); index += 1) {
    const marker = markers.nth(index);
    if (!(await marker.isVisible().catch(() => false))) continue;
    const fieldset = marker.locator("xpath=ancestor-or-self::fieldset[1]");
    const region = (await fieldset.count()) > 0
      ? fieldset
      : marker.locator("xpath=..");
    const box = await region.boundingBox().catch(() => null);
    const tag = await region
      .evaluate((element) => element.tagName.toLocaleLowerCase("en"))
      .catch(() => "");
    if (
      box === null ||
      box.width < 20 ||
      box.height < 10 ||
      tag === "body" ||
      tag === "html"
    ) {
      continue;
    }
    const candidate: VerificationCandidate = {
      locator: region,
      source: "CONTAINER",
      score: 50,
      width: box.width,
      height: box.height,
    };
    if (
      best === null ||
      candidate.width * candidate.height < best.width * best.height
    ) {
      best = candidate;
    }
  }
  return best;
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}
