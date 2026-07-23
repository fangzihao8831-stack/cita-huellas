import type { Locator, Page } from "playwright";

export const LIVE_BROWSER_ACTION_DELAY_MS = 1_000;
export const LIVE_BROWSER_ACTION_JITTER_MS = 500;
export const LIVE_BROWSER_CLICK_DELAY_MS = 120;
export const LIVE_BROWSER_INITIAL_DWELL_MS = 5_000;
export const LIVE_BROWSER_SCROLL_STEP_PX = 180;
export const LIVE_BROWSER_SCROLL_PAUSE_MS = 80;
export const LIVE_BROWSER_MOUSE_MOVE_STEPS = 12;

const LIVE_BROWSER_TARGET_MARGIN_PX = 32;
const LIVE_BROWSER_MAX_SCROLL_STEPS = 80;

export type BrowserActionSleep = (
  page: Page,
  milliseconds: number,
) => Promise<void>;

export type BrowserActionKind =
  | "goto"
  | "select"
  | "click"
  | "fill"
  | "check"
  | "custom";

export interface BrowserActionTimingEvent {
  readonly sequence: number;
  readonly kind: BrowserActionKind;
  readonly phase: "STARTED" | "ACTION_COMPLETED" | "DELAY_COMPLETED";
  readonly at: number;
  readonly outcome: "PENDING" | "SUCCEEDED" | "FAILED";
}

export interface BrowserActionSequenceOptions {
  readonly delayMs: number;
  readonly jitterMs?: number;
  readonly initialDwellMs?: number;
  readonly sleep?: BrowserActionSleep;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly onTimingEvent?: (event: BrowserActionTimingEvent) => void;
}

function validDelay(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("browser action delay must be a non-negative safe integer");
  }
  return value;
}

async function preciseSleep(_page: Page, milliseconds: number): Promise<void> {
  const deadline = performance.now() + milliseconds;
  let remaining = milliseconds;
  while (remaining > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(remaining)));
    remaining = deadline - performance.now();
  }
}

export class BrowserActionSequence {
  readonly #delayMs: number;
  readonly #jitterMs: number;
  readonly #initialDwellMs: number;
  readonly #sleep: BrowserActionSleep;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #onTimingEvent: ((event: BrowserActionTimingEvent) => void) | undefined;
  #sequence = 0;
  readonly #settledDocuments = new WeakMap<Page, number>();

  public constructor(options: BrowserActionSequenceOptions) {
    this.#delayMs = validDelay(options.delayMs);
    this.#jitterMs = validDelay(options.jitterMs ?? 0);
    validDelay(this.#delayMs + this.#jitterMs);
    this.#initialDwellMs = validDelay(options.initialDwellMs ?? 0);
    validDelay(this.#initialDwellMs + this.#jitterMs);
    this.#sleep = options.sleep ?? preciseSleep;
    this.#now = options.now ?? performance.now.bind(performance);
    this.#random = options.random ?? Math.random;
    this.#onTimingEvent = options.onTimingEvent;
  }

  public async perform<T>(
    page: Page,
    action: () => Promise<T>,
    kind: BrowserActionKind = "custom",
  ): Promise<T> {
    const sequence = this.#sequence += 1;
    this.#emit(sequence, kind, "STARTED", "PENDING");
    let outcome: "SUCCEEDED" | "FAILED" = "SUCCEEDED";
    try {
      const result = await action();
      this.#emit(sequence, kind, "ACTION_COMPLETED", outcome);
      return result;
    } catch (error) {
      outcome = "FAILED";
      this.#emit(sequence, kind, "ACTION_COMPLETED", outcome);
      throw error;
    } finally {
      if (this.#delayMs > 0) {
        await this.#sleep(page, this.#nextDelayMs(this.#delayMs));
      }
      this.#emit(sequence, kind, "DELAY_COMPLETED", outcome);
    }
  }

  public async performAt<T>(
    page: Page,
    locator: Locator,
    action: () => Promise<T>,
    kind: Exclude<BrowserActionKind, "goto" | "custom">,
  ): Promise<T> {
    return this.perform(page, async () => {
      await this.#beforeInteractiveAction(page);
      await this.#prepareInteractiveTarget(page, locator);
      return action();
    }, kind);
  }

  /** Types one field progressively, then applies the same post-action delay. */
  public async fill(
    page: Page,
    locator: Locator,
    value: string,
    options: { readonly timeout?: number } = {},
  ): Promise<void> {
    await this.perform(page, async () => {
      await this.#beforeInteractiveAction(page);
      await this.#prepareInteractiveTarget(page, locator);
      await locator.click({ ...options, delay: LIVE_BROWSER_CLICK_DELAY_MS });
      if (await locator.inputValue(options) !== "") {
        await locator.press(
          process.platform === "darwin" ? "Meta+A" : "Control+A",
          options,
        );
        await locator.press("Backspace", options);
        if (await locator.inputValue(options) !== "") {
          throw new Error("keyboard input did not clear the field");
        }
      }
      const characters = Array.from(value);
      if (characters.length === 0) return;
      const typingDurationMs = Math.floor(this.#delayMs / 2);
      const keyDelayMs = characters.length === 1
        ? 0
        : Math.ceil(typingDurationMs / (characters.length - 1));
      await locator.pressSequentially(value, {
        delay: keyDelayMs,
        ...options,
      });
      if (await locator.inputValue(options) !== value) {
        throw new Error("keyboard input did not commit the intended value");
      }
    }, "fill");
  }

  #nextDelayMs(baseMs: number): number {
    if (this.#jitterMs === 0) return baseMs;
    const fraction = this.#random();
    if (!Number.isFinite(fraction) || fraction < 0 || fraction >= 1) {
      throw new TypeError("browser action random value must be in [0, 1)");
    }
    return baseMs + Math.floor(fraction * (this.#jitterMs + 1));
  }

  async #beforeInteractiveAction(page: Page): Promise<void> {
    if (this.#initialDwellMs === 0) return;
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    if (this.#settledDocuments.get(page) === timeOrigin) return;
    this.#settledDocuments.set(page, timeOrigin);
    await this.#sleep(page, this.#nextDelayMs(this.#initialDwellMs));
  }

  async #prepareInteractiveTarget(page: Page, locator: Locator): Promise<void> {
    await locator.waitFor({ state: "visible" });
    const viewport = await visibleViewport(page);
    let previousY: number | null = null;
    let unchangedSteps = 0;
    let gradualScrollStarted = false;

    for (let step = 0; step <= LIVE_BROWSER_MAX_SCROLL_STEPS; step += 1) {
      const box = await locator.boundingBox();
      if (box === null) throw new Error("interactive target has no visible bounds");
      const deltaY = requiredVerticalScroll(
        box,
        viewport.height,
        gradualScrollStarted,
      );
      if (deltaY === 0) {
        const targetX = clamp(
          box.x + box.width / 2,
          LIVE_BROWSER_TARGET_MARGIN_PX,
          viewport.width - LIVE_BROWSER_TARGET_MARGIN_PX,
        );
        const targetY = clamp(
          box.y + box.height / 2,
          LIVE_BROWSER_TARGET_MARGIN_PX,
          viewport.height - LIVE_BROWSER_TARGET_MARGIN_PX,
        );
        await page.mouse.move(targetX, targetY, {
          steps: LIVE_BROWSER_MOUSE_MOVE_STEPS,
        });
        return;
      }
      if (step === LIVE_BROWSER_MAX_SCROLL_STEPS) break;
      gradualScrollStarted = true;

      unchangedSteps = previousY === null || Math.abs(previousY - box.y) >= 1
        ? 0
        : unchangedSteps + 1;
      if (unchangedSteps >= 3) {
        throw new Error("interactive target could not be revealed by gradual scrolling");
      }
      previousY = box.y;
      await page.mouse.wheel(0, deltaY);
      await preciseSleep(page, LIVE_BROWSER_SCROLL_PAUSE_MS);
    }

    throw new Error("interactive target exceeded the gradual scroll limit");
  }

  #emit(
    sequence: number,
    kind: BrowserActionKind,
    phase: BrowserActionTimingEvent["phase"],
    outcome: BrowserActionTimingEvent["outcome"],
  ): void {
    this.#onTimingEvent?.({
      sequence,
      kind,
      phase,
      at: this.#now(),
      outcome,
    });
  }
}

interface VisibleViewport {
  readonly width: number;
  readonly height: number;
}

async function visibleViewport(page: Page): Promise<VisibleViewport> {
  const configured = page.viewportSize();
  if (configured !== null) return configured;
  return page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
}

function requiredVerticalScroll(
  box: { readonly y: number; readonly height: number },
  viewportHeight: number,
  keepMargin: boolean,
): number {
  const upperEdge = keepMargin ? LIVE_BROWSER_TARGET_MARGIN_PX : 0;
  const lowerEdge = keepMargin
    ? viewportHeight - LIVE_BROWSER_TARGET_MARGIN_PX
    : viewportHeight;
  const center = box.y + box.height / 2;
  if (center < upperEdge) {
    return -Math.min(LIVE_BROWSER_SCROLL_STEP_PX, Math.ceil(upperEdge - center));
  }
  if (center > lowerEdge) {
    return Math.min(LIVE_BROWSER_SCROLL_STEP_PX, Math.ceil(center - lowerEdge));
  }
  return 0;
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (maximum < minimum) return Math.max(0, value);
  return Math.min(maximum, Math.max(minimum, value));
}
