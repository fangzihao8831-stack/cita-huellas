import type { Dialog, Locator, Page } from "playwright";

export const LIVE_BROWSER_ACTION_DELAY_MS = 1_000;
export const LIVE_BROWSER_ACTION_JITTER_MS = 500;
export const LIVE_BROWSER_CLICK_DELAY_MS = 70;
export const LIVE_BROWSER_CLICK_JITTER_MS = 110;
export const LIVE_BROWSER_INITIAL_DWELL_MS = 1_000;
const LIVE_BROWSER_SCROLL_STEP_MIN_PX = 120;
const LIVE_BROWSER_SCROLL_STEP_JITTER_PX = 140;
const LIVE_BROWSER_SCROLL_STEP_MAX_PX =
  LIVE_BROWSER_SCROLL_STEP_MIN_PX + LIVE_BROWSER_SCROLL_STEP_JITTER_PX;
const LIVE_BROWSER_SCROLL_PAUSE_MIN_MS = 55;
const LIVE_BROWSER_SCROLL_PAUSE_JITTER_MS = 105;
const LIVE_BROWSER_MOUSE_MOVE_MIN_STEPS = 8;
const LIVE_BROWSER_MOUSE_MOVE_MAX_STEPS = 30;
const LIVE_BROWSER_MOUSE_STEP_PAUSE_MIN_MS = 4;
const LIVE_BROWSER_MOUSE_STEP_PAUSE_JITTER_MS = 10;
const LIVE_BROWSER_DIALOG_DELAY_MS = 350;
const LIVE_BROWSER_DIALOG_JITTER_MS = 650;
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
  | "dialog"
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
  readonly clickDelayMs?: number;
  readonly clickJitterMs?: number;
  readonly dialogDelayMs?: number;
  readonly dialogJitterMs?: number;
  readonly targetSettleMs?: number;
  readonly targetSettleJitterMs?: number;
  readonly sleep?: BrowserActionSleep;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly onTimingEvent?: (event: BrowserActionTimingEvent) => void;
}

export interface BrowserSelectOption {
  readonly index: number;
  readonly value: string;
  readonly label: string;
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
  readonly #clickDelayMs: number;
  readonly #clickJitterMs: number;
  readonly #dialogDelayMs: number;
  readonly #dialogJitterMs: number;
  readonly #targetSettleMs: number;
  readonly #targetSettleJitterMs: number;
  readonly #sleep: BrowserActionSleep;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #onTimingEvent: ((event: BrowserActionTimingEvent) => void) | undefined;
  #sequence = 0;
  readonly #settledDocuments = new WeakMap<Page, number>();
  readonly #pointerPositions = new WeakMap<Page, PointerPosition>();
  readonly #activeDeadlines = new WeakMap<Page, number>();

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
    this.#clickDelayMs = validDelay(
      options.clickDelayMs ?? LIVE_BROWSER_CLICK_DELAY_MS,
    );
    this.#clickJitterMs = validDelay(
      options.clickJitterMs ?? LIVE_BROWSER_CLICK_JITTER_MS,
    );
    validDelay(this.#clickDelayMs + this.#clickJitterMs);
    this.#dialogDelayMs = validDelay(
      options.dialogDelayMs ?? LIVE_BROWSER_DIALOG_DELAY_MS,
    );
    this.#dialogJitterMs = validDelay(
      options.dialogJitterMs ?? LIVE_BROWSER_DIALOG_JITTER_MS,
    );
    validDelay(this.#dialogDelayMs + this.#dialogJitterMs);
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
    kind: Exclude<BrowserActionKind, "goto" | "custom" | "dialog">,
  ): Promise<T> {
    return this.perform(page, async () => {
      await this.#beforeInteractiveAction(page);
      await this.#prepareInteractiveTarget(page, locator);
      return action();
    }, kind);
  }

  /** Performs one visible pointer click through the same paced action path. */
  public async click(
    page: Page,
    locator: Locator,
    options: { readonly timeout?: number } = {},
  ): Promise<void> {
    const deadline = actionDeadline(options.timeout);
    await this.perform(page, async () => {
      await this.#beforeInteractiveAction(page, deadline);
      const target = await this.#prepareInteractiveTarget(page, locator, deadline);
      if (deadline !== null) this.#activeDeadlines.set(page, deadline);
      try {
        await locator.click({
          ...options,
          ...this.#remainingTimeoutOption(deadline),
          position: target.relative,
          delay: this.#randomizedDelayMs(
            this.#clickDelayMs,
            this.#clickJitterMs,
          ),
        });
      } finally {
        this.#activeDeadlines.delete(page);
      }
      this.#pointerPositions.set(page, target.viewport);
    }, "click");
  }

  /** Checks a visible checkbox/radio by pointer and verifies the committed state. */
  public async check(
    page: Page,
    locator: Locator,
    options: { readonly timeout?: number } = {},
  ): Promise<void> {
    if (await locator.isChecked()) return;
    const deadline = actionDeadline(options.timeout);
    await this.perform(page, async () => {
      await this.#beforeInteractiveAction(page, deadline);
      const target = await this.#prepareInteractiveTarget(page, locator, deadline);
      await locator.click({
        ...options,
        ...this.#remainingTimeoutOption(deadline),
        position: target.relative,
        delay: this.#randomizedDelayMs(
          this.#clickDelayMs,
          this.#clickJitterMs,
        ),
      });
      this.#pointerPositions.set(page, target.viewport);
      if (!(await locator.isChecked())) {
        throw new Error("pointer input did not check the intended control");
      }
    }, "check");
  }

  /** Selects a native option with visible pointer and keyboard input. */
  public async selectOption(
    page: Page,
    locator: Locator,
    option: BrowserSelectOption,
    options: { readonly timeout?: number } = {},
  ): Promise<void> {
    if (!Number.isSafeInteger(option.index) || option.index < 0) {
      throw new TypeError("browser select option index must be a non-negative integer");
    }
    const deadline = actionDeadline(options.timeout);
    await this.perform(page, async () => {
      const navigationSteps = await this.#withinActionDeadline(
        () => locator.locator("option").evaluateAll((elements, expected) => {
          let enabledIndex = -1;
          for (let index = 0; index < elements.length; index += 1) {
            const element = elements[index];
            if (!(element instanceof HTMLOptionElement)) continue;
            if (element.matches(":disabled")) {
              if (index === expected.index) return null;
              continue;
            }
            enabledIndex += 1;
            if (
              index === expected.index &&
              element.value === expected.value
            ) return enabledIndex;
          }
          return null;
        }, option),
        deadline,
      );
      if (navigationSteps === null) {
        throw new Error("browser select option is missing or disabled");
      }
      const optionCount = await this.#withinActionDeadline(
        () => locator.locator("option").count(),
        deadline,
      );
      await this.#beforeInteractiveAction(page, deadline);
      const target = await this.#prepareInteractiveTarget(page, locator, deadline);
      await locator.click({
        ...options,
        ...this.#remainingTimeoutOption(deadline),
        position: target.relative,
        delay: this.#randomizedDelayMs(
          this.#clickDelayMs,
          this.#clickJitterMs,
        ),
      });
      this.#pointerPositions.set(page, target.viewport);
      const acceptCommittedTransition = async (): Promise<boolean> => {
        if (page.isClosed()) return false;
        return await locator.count() === 0;
      };
      const label = option.label.trim();
      if (label.length === 0) {
        throw new Error("browser select option label is empty");
      }
      try {
        const boundaryKey = option.index === 0
          ? "Home"
          : option.index === optionCount - 1
            ? "End"
            : null;
        if (boundaryKey !== null) {
          // A single native boundary key selects the first/last option without
          // visiting every intermediate option. The live huellas option is the
          // last entry and has a long label that Chrome typeahead may not commit.
          await locator.press(boundaryKey, {
            ...options,
            ...this.#remainingTimeoutOption(deadline),
          });
        } else {
          // Keep the native select's typeahead buffer active until the complete
          // label is matched, then commit once with Enter. Stepping through
          // options would fire the site's change handler for every intermediate
          // procedure and create a burst of backend requests.
          await locator.pressSequentially(label, {
            ...options,
            ...this.#remainingTimeoutOption(deadline),
            delay: 0,
          });
        }
      } catch (error) {
        if (await acceptCommittedTransition()) return;
        throw error;
      }
      if (await locator.count() === 0) return;
      await locator.press("Enter", {
        ...options,
        ...this.#remainingTimeoutOption(deadline),
        delay: this.#randomizedDelayMs(
          this.#typingDelayMs,
          this.#typingJitterMs,
        ),
      });
      if (await locator.count() === 0) return;

      let selected: Array<{ index: number; value: string }>;
      try {
        selected = await this.#withinActionDeadline(
          () => locator.locator("option:checked").evaluateAll(
            (elements) => elements.map((element) => ({
              index: (element as HTMLOptionElement).index,
              value: (element as HTMLOptionElement).value,
            })),
          ),
          deadline,
        );
      } catch (error) {
        if (!page.isClosed() && await locator.count() === 0) return;
        throw error;
      }
      // A trusted change handler may replace or navigate the document before
      // the selected option can be read back. That transition is verified by
      // the caller's page-state postcondition instead.
      if (
        selected.length !== 1 ||
        selected[0]!.index !== option.index ||
        selected[0]!.value !== option.value
      ) {
        throw new Error("keyboard input did not select the intended option");
      }
    }, "select");
  }

  /** Types one field progressively, then applies the same post-action delay. */
  public async fill(
    page: Page,
    locator: Locator,
    value: string,
    options: { readonly timeout?: number } = {},
  ): Promise<void> {
    const deadline = actionDeadline(options.timeout);
    await this.perform(page, async () => {
      await this.#beforeInteractiveAction(page, deadline);
      const target = await this.#prepareInteractiveTarget(page, locator, deadline);
      await locator.click({
        ...options,
        ...this.#remainingTimeoutOption(deadline),
        position: target.relative,
        delay: this.#randomizedDelayMs(
          this.#clickDelayMs,
          this.#clickJitterMs,
        ),
      });
      this.#pointerPositions.set(page, target.viewport);
      if (await locator.inputValue(options) !== "") {
        await locator.press(
          process.platform === "darwin" ? "Meta+A" : "Control+A",
          { ...options, ...this.#remainingTimeoutOption(deadline) },
        );
        await locator.press("Backspace", {
          ...options,
          ...this.#remainingTimeoutOption(deadline),
        });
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
          ...this.#remainingTimeoutOption(deadline),
        });
      }
      if (await locator.inputValue(options) !== value) {
        throw new Error("keyboard input did not commit the intended value");
      }
    }, "fill");
  }

  public async acceptDialog(page: Page, dialog: Dialog): Promise<void> {
    await this.#respondToDialog(page, dialog, true);
  }

  public async dismissDialog(page: Page, dialog: Dialog): Promise<void> {
    await this.#respondToDialog(page, dialog, false);
  }

  #nextDelayMs(baseMs: number): number {
    return this.#randomizedDelayMs(baseMs, this.#jitterMs);
  }

  #randomizedDelayMs(baseMs: number, jitterMs: number): number {
    if (jitterMs === 0) return baseMs;
    const fraction = this.#randomFraction();
    return baseMs + Math.floor(fraction * (jitterMs + 1));
  }

  #randomFraction(): number {
    const fraction = this.#random();
    if (!Number.isFinite(fraction) || fraction < 0 || fraction >= 1) {
      throw new TypeError("browser action random value must be in [0, 1)");
    }
    return fraction;
  }

  async #beforeInteractiveAction(
    page: Page,
    deadline: number | null = null,
  ): Promise<void> {
    if (this.#initialDwellMs === 0) return;
    const timeOrigin = await this.#withinActionDeadline(
      () => documentTimeOrigin(page),
      deadline,
    );
    if (timeOrigin === null) return;
    if (this.#settledDocuments.get(page) === timeOrigin) return;
    this.#settledDocuments.set(page, timeOrigin);
    await this.#withinActionDeadline(
      () => this.#sleep(page, this.#nextDelayMs(this.#initialDwellMs)),
      deadline,
    );
  }

  async #prepareInteractiveTarget(
    page: Page,
    locator: Locator,
    deadline: number | null = null,
  ): Promise<PreparedInteractiveTarget> {
    await this.#withinActionDeadline(() => locator.waitFor({
        state: "visible",
        ...this.#remainingTimeoutOption(deadline),
      }), deadline);
    const viewport = await this.#withinActionDeadline(
      () => visibleViewport(page),
      deadline,
    );
    let previousY: number | null = null;
    let unchangedSteps = 0;
    let gradualScrollStarted = false;
    let scrollAnchor: PointerPosition | null = null;

    for (let step = 0; step <= LIVE_BROWSER_MAX_SCROLL_STEPS; step += 1) {
      const box = await this.#withinActionDeadline(
        () => locator.boundingBox(),
        deadline,
      );
      if (box === null) throw new Error("interactive target has no visible bounds");
      const deltaY = requiredVerticalScroll(
        box,
        viewport.height,
        gradualScrollStarted,
      );
      if (deltaY === 0) {
        const relative = this.#targetPoint(box.width, box.height);
        const targetX = clamp(
          box.x + relative.x,
          1,
          viewport.width - 1,
        );
        const targetY = clamp(
          box.y + relative.y,
          1,
          viewport.height - 1,
        );
        await this.#movePointer(
          page,
          viewport,
          { x: targetX, y: targetY },
          deadline,
        );
        if (gradualScrollStarted && this.#targetSettleMs > 0) {
          await this.#withinActionDeadline(
            () => this.#sleep(
              page,
              this.#randomizedDelayMs(
                this.#targetSettleMs,
                this.#targetSettleJitterMs,
              ),
            ),
            deadline,
          );
        }
        return {
          relative: {
            x: clamp(targetX - box.x, 1, Math.max(1, box.width - 1)),
            y: clamp(targetY - box.y, 1, Math.max(1, box.height - 1)),
          },
          viewport: { x: targetX, y: targetY },
        };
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
      if (scrollAnchor === null) {
        scrollAnchor = await this.#withinActionDeadline(
          () => visibleScrollAnchor(locator, viewport),
          deadline,
        );
        await this.#movePointer(page, viewport, scrollAnchor, deadline);
      }
      const boundedDelta = Math.sign(deltaY) * Math.min(
        Math.abs(deltaY),
        LIVE_BROWSER_SCROLL_STEP_MIN_PX + Math.floor(
          this.#randomFraction() * (LIVE_BROWSER_SCROLL_STEP_JITTER_PX + 1),
        ),
      );
      await this.#withinActionDeadline(
        () => page.mouse.wheel(0, boundedDelta),
        deadline,
      );
      await this.#withinActionDeadline(
        () => this.#sleep(
          page,
          this.#randomizedDelayMs(
            LIVE_BROWSER_SCROLL_PAUSE_MIN_MS,
            LIVE_BROWSER_SCROLL_PAUSE_JITTER_MS,
          ),
        ),
        deadline,
      );
    }

    throw new Error("interactive target exceeded the gradual scroll limit");
  }

  #targetPoint(width: number, height: number): PointerPosition {
    const horizontalInset = Math.min(Math.max(2, width * 0.2), width / 2);
    const verticalInset = Math.min(Math.max(2, height * 0.2), height / 2);
    return {
      x: horizontalInset + this.#randomFraction() * Math.max(0, width - 2 * horizontalInset),
      y: verticalInset + this.#randomFraction() * Math.max(0, height - 2 * verticalInset),
    };
  }

  async #movePointer(
    page: Page,
    viewport: VisibleViewport,
    target: PointerPosition,
    deadline: number | null = null,
  ): Promise<void> {
    const start = this.#pointerPositions.get(page) ?? {
      x: viewport.width / 2,
      y: viewport.height / 2,
    };
    const distance = Math.hypot(target.x - start.x, target.y - start.y);
    const naturalSteps = clampInteger(
      Math.round(8 + distance / 35 + this.#randomFraction() * 5),
      LIVE_BROWSER_MOUSE_MOVE_MIN_STEPS,
      LIVE_BROWSER_MOUSE_MOVE_MAX_STEPS,
    );
    const steps = deadline === null
      ? naturalSteps
      : Math.min(
          naturalSteps,
          Math.max(
            2,
            Math.floor((deadline - performance.now() - 200) / 20),
          ),
        );
    const normalX = distance === 0 ? 0 : -(target.y - start.y) / distance;
    const normalY = distance === 0 ? 0 : (target.x - start.x) / distance;
    const bend = (this.#randomFraction() * 2 - 1) * Math.min(90, distance * 0.22);
    const control = {
      x: (start.x + target.x) / 2 + normalX * bend,
      y: (start.y + target.y) / 2 + normalY * bend,
    };

    for (let index = 1; index <= steps; index += 1) {
      const raw = index / steps;
      const t = raw * raw * (3 - 2 * raw);
      const inverse = 1 - t;
      await this.#withinActionDeadline(
        () => page.mouse.move(
          inverse * inverse * start.x + 2 * inverse * t * control.x + t * t * target.x,
          inverse * inverse * start.y + 2 * inverse * t * control.y + t * t * target.y,
        ),
        deadline,
      );
      if (index < steps) {
        const configuredPause = this.#randomizedDelayMs(
          LIVE_BROWSER_MOUSE_STEP_PAUSE_MIN_MS,
          LIVE_BROWSER_MOUSE_STEP_PAUSE_JITTER_MS,
        );
        const remainingSteps = steps - index;
        const pause = deadline === null
          ? configuredPause
          : Math.min(
              configuredPause,
              Math.max(
                0,
                Math.floor(
                  (deadline - performance.now() - 200) / remainingSteps,
                ),
              ),
            );
        await this.#withinActionDeadline(
          () => this.#sleep(
            page,
            pause,
          ),
          deadline,
        );
      }
    }
    this.#pointerPositions.set(page, target);
  }

  async #respondToDialog(
    page: Page,
    dialog: Dialog,
    accept: boolean,
  ): Promise<void> {
    const sequence = this.#sequence += 1;
    this.#emit(sequence, "dialog", "STARTED", "PENDING");
    let outcome: "SUCCEEDED" | "FAILED" = "SUCCEEDED";
    try {
      const configuredDelay = this.#randomizedDelayMs(
        this.#dialogDelayMs,
        this.#dialogJitterMs,
      );
      const actionDeadline = this.#activeDeadlines.get(page);
      const delay = actionDeadline === undefined
        ? configuredDelay
        : Math.min(
            configuredDelay,
            Math.max(0, Math.floor(actionDeadline - performance.now() - 50)),
          );
      await this.#sleep(
        page,
        delay,
      );
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      this.#emit(sequence, "dialog", "ACTION_COMPLETED", outcome);
    } catch (error) {
      outcome = "FAILED";
      this.#emit(sequence, "dialog", "ACTION_COMPLETED", outcome);
      throw error;
    } finally {
      this.#emit(
        sequence,
        "dialog",
        "DELAY_COMPLETED",
        outcome,
        0,
        outcome === "FAILED"
          ? "ACTION_FAILED"
          : "DISABLED",
      );
    }
  }

  #remainingTimeoutOption(
    deadline: number | null,
  ): { readonly timeout?: number } {
    if (deadline === null) return {};
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("browser action timed out");
    return { timeout: Math.max(1, remaining) };
  }

  async #withinActionDeadline<T>(
    start: () => Promise<T>,
    deadline: number | null,
  ): Promise<T> {
    if (deadline === null) return await start();
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("browser action timed out");
    const operation = start();
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("browser action timed out")),
          Math.max(1, Math.ceil(remaining)),
        );
      });
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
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

interface PointerPosition {
  readonly x: number;
  readonly y: number;
}

interface PreparedInteractiveTarget {
  readonly relative: PointerPosition;
  readonly viewport: PointerPosition;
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
    return -Math.min(
      LIVE_BROWSER_SCROLL_STEP_MAX_PX,
      Math.ceil(upperEdge - center),
    );
  }
  if (center > lowerEdge) {
    return Math.min(
      LIVE_BROWSER_SCROLL_STEP_MAX_PX,
      Math.ceil(center - lowerEdge),
    );
  }
  return 0;
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (maximum < minimum) return Math.max(0, value);
  return Math.min(maximum, Math.max(minimum, value));
}

async function visibleScrollAnchor(
  locator: Locator,
  viewport: VisibleViewport,
): Promise<PointerPosition> {
  const anchor = await locator.evaluate((element) => {
    let candidate = element.parentElement;
    while (candidate !== null) {
      const style = getComputedStyle(candidate);
      if (
        /(auto|scroll)/.test(style.overflowY) &&
        candidate.scrollHeight > candidate.clientHeight
      ) {
        const bounds = candidate.getBoundingClientRect();
        if (
          bounds.width > 0 &&
          bounds.height > 0 &&
          bounds.bottom > 0 &&
          bounds.right > 0 &&
          bounds.top < window.innerHeight &&
          bounds.left < window.innerWidth
        ) {
          const left = Math.max(bounds.left, 0);
          const right = Math.min(bounds.right, window.innerWidth);
          const top = Math.max(bounds.top, 0);
          const bottom = Math.min(bounds.bottom, window.innerHeight);
          return {
            x: (left + right) / 2,
            y: (top + bottom) / 2,
          };
        }
      }
      candidate = candidate.parentElement;
    }
    return null;
  });
  return anchor === null
    ? { x: viewport.width / 2, y: viewport.height / 2 }
    : {
        x: clamp(anchor.x, 1, viewport.width - 1),
        y: clamp(anchor.y, 1, viewport.height - 1),
      };
}

function actionDeadline(timeout: number | undefined): number | null {
  if (timeout === undefined || timeout === 0) return null;
  if (!Number.isSafeInteger(timeout) || timeout < 0) {
    throw new TypeError("browser action timeout must be a non-negative safe integer");
  }
  return performance.now() + timeout;
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  return Math.trunc(clamp(value, minimum, maximum));
}
