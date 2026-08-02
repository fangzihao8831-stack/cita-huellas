import type { Locator, Page } from "playwright";

export const LIVE_BROWSER_ACTION_DELAY_MS = 1_000;
export const LIVE_BROWSER_ACTION_JITTER_MS = 500;
export const LIVE_BROWSER_CLICK_DELAY_MS = 120;
export const LIVE_BROWSER_INITIAL_DWELL_MS = 1_000;
const LIVE_BROWSER_SCROLL_STEP_PX = 180;
const LIVE_BROWSER_SCROLL_PAUSE_MS = 80;
const LIVE_BROWSER_MOUSE_MOVE_STEPS = 12;
export const LIVE_BROWSER_TARGET_SETTLE_MS = 300;
export const LIVE_BROWSER_TARGET_SETTLE_JITTER_MS = 400;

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
  readonly pauseMs: number | null;
  readonly pauseReason:
    | "AFTER_SUCCESS"
    | "DESTINATION_HANDOFF"
    | "ACTION_FAILED"
    | "DISABLED"
    | null;
}

export interface BrowserActionSequenceOptions {
  readonly delayMs: number;
  readonly jitterMs?: number;
  readonly initialDwellMs?: number;
  readonly typingDelayMs?: number;
  readonly typingJitterMs?: number;
  readonly targetSettleMs?: number;
  readonly targetSettleJitterMs?: number;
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

async function documentTimeOrigin(page: Page): Promise<number | null> {
  try {
    const value = await page.evaluate(() => performance.timeOrigin);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export class BrowserActionSequence {
  readonly #delayMs: number;
  readonly #jitterMs: number;
  readonly #initialDwellMs: number;
  readonly #typingDelayMs: number;
  readonly #typingJitterMs: number;
  readonly #targetSettleMs: number;
  readonly #targetSettleJitterMs: number;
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
    this.#typingDelayMs = validDelay(
      options.typingDelayMs ?? Math.min(60, Math.floor(this.#delayMs / 20)),
    );
    this.#typingJitterMs = validDelay(
      options.typingJitterMs ?? Math.min(80, Math.floor(this.#jitterMs / 5)),
    );
    validDelay(this.#typingDelayMs + this.#typingJitterMs);
    this.#targetSettleMs = validDelay(options.targetSettleMs ?? 0);
    this.#targetSettleJitterMs = validDelay(
      options.targetSettleJitterMs ?? 0,
    );
    validDelay(this.#targetSettleMs + this.#targetSettleJitterMs);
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
    const documentBeforeAction = await documentTimeOrigin(page);
    let outcome: "SUCCEEDED" | "FAILED" = "SUCCEEDED";
    let shouldPauseAfterAction = false;
    try {
      const result = await action();
      this.#emit(sequence, kind, "ACTION_COMPLETED", outcome);
      const documentAfterAction = await documentTimeOrigin(page);
      shouldPauseAfterAction = documentBeforeAction === null ||
        documentAfterAction === documentBeforeAction;
      return result;
    } catch (error) {
      outcome = "FAILED";
      this.#emit(sequence, kind, "ACTION_COMPLETED", outcome);
      throw error;
    } finally {
      let pauseMs = 0;
      let pauseReason: NonNullable<BrowserActionTimingEvent["pauseReason"]>;
      if (outcome === "SUCCEEDED" && this.#delayMs > 0) {
        pauseMs = this.#nextDelayMs(this.#delayMs);
        pauseReason = shouldPauseAfterAction
          ? "AFTER_SUCCESS"
          : "DESTINATION_HANDOFF";
        await this.#sleep(page, pauseMs);
      } else if (outcome === "FAILED") {
        pauseReason = "ACTION_FAILED";
      } else if (!shouldPauseAfterAction) {
        pauseReason = "DESTINATION_HANDOFF";
      } else {
        pauseReason = "DISABLED";
      }
      this.#emit(
        sequence,
        kind,
        "DELAY_COMPLETED",
        outcome,
        pauseMs,
        pauseReason,
      );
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
      for (const character of characters) {
        await locator.pressSequentially(character, {
          delay: this.#randomizedDelayMs(
            this.#typingDelayMs,
            this.#typingJitterMs,
          ),
          ...options,
        });
      }
      if (await locator.inputValue(options) !== value) {
        throw new Error("keyboard input did not commit the intended value");
      }
    }, "fill");
  }

  #nextDelayMs(baseMs: number): number {
    return this.#randomizedDelayMs(baseMs, this.#jitterMs);
  }

  #randomizedDelayMs(baseMs: number, jitterMs: number): number {
    if (jitterMs === 0) return baseMs;
    const fraction = this.#random();
    if (!Number.isFinite(fraction) || fraction < 0 || fraction >= 1) {
      throw new TypeError("browser action random value must be in [0, 1)");
    }
    return baseMs + Math.floor(fraction * (jitterMs + 1));
  }

  async #beforeInteractiveAction(page: Page): Promise<void> {
    if (this.#initialDwellMs === 0) return;
    const timeOrigin = await documentTimeOrigin(page);
    if (timeOrigin === null) return;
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
        if (gradualScrollStarted && this.#targetSettleMs > 0) {
          await this.#sleep(
            page,
            this.#randomizedDelayMs(
              this.#targetSettleMs,
              this.#targetSettleJitterMs,
            ),
          );
        }
        return;
      }
      if (step === LIVE_BROWSER_MAX_SCROLL_STEPS) break;
      gradualScrollStarted = true;

      unchangedSteps = previousY === null || Math.abs(previousY - box.y) >= 1
        ? 0
        : unchangedSteps + 1;
      if (unchangedSteps >= 3) {
        // Wheel scrolling can stop a few pixels before the browser's exact
        // scroll limit (notably after a modal expands at the document bottom).
        // Use the browser's native reveal only as a bounded final correction.
        await locator.scrollIntoViewIfNeeded();
        const revealed = await locator.boundingBox();
        if (
          revealed !== null &&
          requiredVerticalScroll(revealed, viewport.height, false) === 0
        ) {
          await page.mouse.move(
            clamp(
              revealed.x + revealed.width / 2,
              LIVE_BROWSER_TARGET_MARGIN_PX,
              viewport.width - LIVE_BROWSER_TARGET_MARGIN_PX,
            ),
            clamp(
              revealed.y + revealed.height / 2,
              LIVE_BROWSER_TARGET_MARGIN_PX,
              viewport.height - LIVE_BROWSER_TARGET_MARGIN_PX,
            ),
            { steps: LIVE_BROWSER_MOUSE_MOVE_STEPS },
          );
          return;
        }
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
    pauseMs: number | null = null,
    pauseReason: BrowserActionTimingEvent["pauseReason"] = null,
  ): void {
    this.#onTimingEvent?.({
      sequence,
      kind,
      phase,
      at: this.#now(),
      outcome,
      pauseMs,
      pauseReason,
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
