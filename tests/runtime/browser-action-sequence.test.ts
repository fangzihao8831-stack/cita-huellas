import { describe, expect, it } from "vitest";

import {
  BrowserActionSequence,
  type BrowserActionTimingEvent,
} from "../../src/runtime/index.js";

describe("BrowserActionSequence", () => {
  it("waits exactly one second after every action", async () => {
    const events: string[] = [];
    const sequence = new BrowserActionSequence({
      delayMs: 1_000,
      sleep: async (_page, milliseconds) => {
        events.push(`sleep:${milliseconds}`);
      },
    });
    const page = {} as never;

    await sequence.perform(page, async () => events.push("select"));
    await sequence.perform(page, async () => events.push("click"));
    await sequence.perform(page, async () => events.push("fill"));

    expect(events).toEqual([
      "select",
      "sleep:1000",
      "click",
      "sleep:1000",
      "fill",
      "sleep:1000",
    ]);
  });

  it("does not imitate a pause after an action that never happened", async () => {
    const events: string[] = [];
    const sequence = new BrowserActionSequence({
      delayMs: 1_000,
      sleep: async () => {
        events.push("sleep");
      },
    });
    const page = {} as never;

    await expect(sequence.perform(page, async () => {
      events.push("failed-action");
      throw new Error("failed");
    })).rejects.toThrow("failed");
    await sequence.perform(page, async () => events.push("first-success"));

    expect(events).toEqual([
      "failed-action",
      "first-success",
      "sleep",
    ]);
  });

  it("pauses after navigation before continuing on the destination", async () => {
    const events: string[] = [];
    const timing: BrowserActionTimingEvent[] = [];
    let documentTimeOrigin = 1;
    const sequence = new BrowserActionSequence({
      delayMs: 1_000,
      initialDwellMs: 1_000,
      onTimingEvent: (event) => timing.push(event),
      sleep: async (_page, milliseconds) => {
        events.push(`sleep:${milliseconds}`);
      },
    });
    const page = {
      evaluate: async () => documentTimeOrigin,
      viewportSize: () => ({ width: 800, height: 600 }),
      mouse: {
        move: async () => {
          events.push("move-to-target");
        },
        wheel: async () => undefined,
      },
    } as never;
    const target = {
      waitFor: async () => undefined,
      boundingBox: async () => ({ x: 20, y: 20, width: 100, height: 30 }),
    } as never;

    await sequence.perform(page, async () => {
      events.push("click-that-navigates");
      documentTimeOrigin = 2;
    }, "click");
    await sequence.performAt(
      page,
      target,
      async () => {
        events.push("first-action-on-destination");
      },
      "click",
    );

    expect(events.slice(0, 3)).toEqual([
      "click-that-navigates",
      "sleep:1000",
      "sleep:1000",
    ]);
    expect(events.filter((event) => event === "move-to-target").length)
      .toBeGreaterThan(3);
    expect(events.slice(-2)).toEqual([
      "first-action-on-destination",
      "sleep:1000",
    ]);
    expect(
      timing
        .filter(({ phase }) => phase === "DELAY_COMPLETED")
        .map(({ pauseReason, pauseMs }) => ({ pauseReason, pauseMs })),
    ).toEqual([
      { pauseReason: "DESTINATION_HANDOFF", pauseMs: 1_000 },
      { pauseReason: "AFTER_SUCCESS", pauseMs: 1_000 },
    ]);
  });

  it("types with a varied human cadence instead of one mechanical interval", async () => {
    const typed: Array<{ character: string; delay: number }> = [];
    let value = "";
    const fractions = [0, 0.5, 0.999999];
    let fractionIndex = 0;
    const sequence = new BrowserActionSequence({
      delayMs: 0,
      typingDelayMs: 50,
      typingJitterMs: 80,
      random: () => fractions[fractionIndex++ % fractions.length]!,
    });
    const page = {
      evaluate: async () => 1,
      viewportSize: () => ({ width: 800, height: 600 }),
      mouse: {
        move: async () => undefined,
        wheel: async () => undefined,
      },
    } as never;
    const field = {
      waitFor: async () => undefined,
      boundingBox: async () => ({ x: 20, y: 20, width: 100, height: 30 }),
      click: async () => undefined,
      inputValue: async () => value,
      pressSequentially: async (
        character: string,
        options: { readonly delay: number },
      ) => {
        typed.push({ character, delay: options.delay });
        value += character;
      },
    } as never;

    await sequence.fill(page, field, "ABC");

    expect(typed.map(({ character }) => character)).toEqual(["A", "B", "C"]);
    expect(typed.every(({ delay }) => delay >= 50 && delay <= 130)).toBe(true);
    expect(new Set(typed.map(({ delay }) => delay)).size).toBeGreaterThan(1);
  });

  it("varies pointer target and click hold within configured bounds", async () => {
    const clicks: Array<{
      position: { x: number; y: number };
      delay: number;
    }> = [];
    const fractions = [0.1, 0.8, 0.3, 0.7, 0.2, 0.9];
    let fractionIndex = 0;
    const sequence = new BrowserActionSequence({
      delayMs: 0,
      clickDelayMs: 50,
      clickJitterMs: 100,
      random: () => fractions[fractionIndex++ % fractions.length]!,
    });
    const page = {
      evaluate: async () => 1,
      viewportSize: () => ({ width: 800, height: 600 }),
      mouse: {
        move: async () => undefined,
        wheel: async () => undefined,
      },
    } as never;
    const target = {
      waitFor: async () => undefined,
      boundingBox: async () => ({ x: 100, y: 100, width: 200, height: 60 }),
      click: async (options: {
        position: { x: number; y: number };
        delay: number;
      }) => {
        clicks.push(options);
      },
    } as never;

    await sequence.click(page, target);
    await sequence.click(page, target);

    expect(clicks).toHaveLength(2);
    expect(clicks.every(({ delay }) => delay >= 50 && delay <= 150)).toBe(true);
    expect(clicks[0]!.position).not.toEqual(clicks[1]!.position);
    expect(clicks.every(({ position }) =>
      position.x > 0 && position.x < 200 &&
      position.y > 0 && position.y < 60
    )).toBe(true);
  });

  it("adds bounded jitter without ever reducing the one-second floor", async () => {
    const sleeps: number[] = [];
    const fractions = [0, 0.5, 0.999999];
    const sequence = new BrowserActionSequence({
      delayMs: 1_000,
      jitterMs: 500,
      random: () => fractions.shift()!,
      sleep: async (_page, milliseconds) => {
        sleeps.push(milliseconds);
      },
    });
    const page = {} as never;

    await sequence.perform(page, async () => undefined);
    await sequence.perform(page, async () => undefined);
    await sequence.perform(page, async () => undefined);

    expect(sleeps).toEqual([1_000, 1_250, 1_500]);
  });

  it("uses each action's Page for its delay when shared across a workflow", async () => {
    const events: string[] = [];
    const sequence = new BrowserActionSequence({
      delayMs: 1_000,
      sleep: async (page, milliseconds) => {
        events.push(
          `sleep:${String((page as unknown as { id: string }).id)}:${milliseconds}`,
        );
      },
    });
    const firstPage = { id: "first" } as never;
    const secondPage = { id: "second" } as never;

    await sequence.perform(firstPage, async () => events.push("first:one"));
    await sequence.perform(secondPage, async () => events.push("second:one"));
    await sequence.perform(firstPage, async () => events.push("first:two"));

    expect(events).toEqual([
      "first:one",
      "sleep:first:1000",
      "second:one",
      "sleep:second:1000",
      "first:two",
      "sleep:first:1000",
    ]);
  });

  it("does not turn a select protocol failure into a successful detach", async () => {
    const sequence = new BrowserActionSequence({
      delayMs: 0,
      clickDelayMs: 0,
      clickJitterMs: 0,
      typingDelayMs: 0,
      typingJitterMs: 0,
    });
    const page = {
      evaluate: async () => 1,
      viewportSize: () => ({ width: 800, height: 600 }),
      isClosed: () => false,
      mouse: {
        move: async () => undefined,
        wheel: async () => undefined,
      },
    } as never;
    const options = {
      evaluateAll: async () => 0,
      count: async () => 1,
    };
    const select = {
      locator: () => options,
      count: async () => {
        throw new Error("browser disconnected");
      },
      waitFor: async () => undefined,
      boundingBox: async () => ({ x: 20, y: 20, width: 100, height: 30 }),
      click: async () => undefined,
      press: async () => {
        throw new Error("browser disconnected");
      },
    } as never;

    await expect(sequence.selectOption(page, select, {
      index: 0,
      value: "a",
      label: "A",
    })).rejects.toThrow("browser disconnected");
  });

  it("paces native dialog decisions through the action sequence", async () => {
    const sleeps: number[] = [];
    const timing: BrowserActionTimingEvent[] = [];
    let accepted = false;
    const sequence = new BrowserActionSequence({
      delayMs: 0,
      dialogDelayMs: 300,
      dialogJitterMs: 200,
      random: () => 0.5,
      sleep: async (_page, milliseconds) => {
        sleeps.push(milliseconds);
      },
      onTimingEvent: (event) => timing.push(event),
    });

    await sequence.acceptDialog({} as never, {
      accept: async () => {
        accepted = true;
      },
    } as never);

    expect(accepted).toBe(true);
    expect(sleeps).toEqual([400]);
    expect(timing.map(({ kind, phase }) => `${kind}:${phase}`)).toEqual([
      "dialog:STARTED",
      "dialog:ACTION_COMPLETED",
      "dialog:DELAY_COMPLETED",
    ]);
  });

  it("keeps a native select label inside one typeahead buffer", async () => {
    const typed: Array<{ character: string; delay: number }> = [];
    const fractions = [0, 0.5, 0.999999];
    let fractionIndex = 0;
    const sequence = new BrowserActionSequence({
      delayMs: 0,
      typingDelayMs: 20,
      typingJitterMs: 60,
      clickDelayMs: 0,
      clickJitterMs: 0,
      random: () => fractions[fractionIndex++ % fractions.length]!,
    });
    const page = {
      evaluate: async () => 1,
      viewportSize: () => ({ width: 800, height: 600 }),
      isClosed: () => false,
      mouse: {
        move: async () => undefined,
        wheel: async () => undefined,
      },
    } as never;
    const select = {
      locator: (selector: string) => ({
        count: async () => 30,
        evaluateAll: async () => selector === "option" ? 21 : [{
          index: 24,
          value: "target",
        }],
      }),
      waitFor: async () => undefined,
      boundingBox: async () => ({ x: 20, y: 20, width: 100, height: 30 }),
      click: async () => undefined,
      pressSequentially: async (
        character: string,
        options: { readonly delay: number },
      ) => typed.push({ character, delay: options.delay }),
      press: async () => undefined,
      count: async () => 1,
    } as never;

    await sequence.selectOption(page, select, {
      index: 24,
      value: "target",
      label: "Zeta",
    });

    expect(typed).toEqual([{ character: "Zeta", delay: 0 }]);
  });

  it("uses one native typeahead commit instead of stepping through nearby options", async () => {
    const pressed: string[] = [];
    const typed: string[] = [];
    const sequence = new BrowserActionSequence({
      delayMs: 0,
      typingDelayMs: 0,
      typingJitterMs: 0,
      clickDelayMs: 0,
      clickJitterMs: 0,
    });
    const page = {
      evaluate: async () => 1,
      viewportSize: () => ({ width: 800, height: 600 }),
      isClosed: () => false,
      mouse: {
        move: async () => undefined,
        wheel: async () => undefined,
      },
    } as never;
    const select = {
      locator: (selector: string) => ({
        count: async () => 20,
        evaluateAll: async () => selector === "option"
          ? 17
          : [{ index: 17, value: "target" }],
      }),
      waitFor: async () => undefined,
      boundingBox: async () => ({ x: 20, y: 20, width: 100, height: 30 }),
      click: async () => undefined,
      pressSequentially: async (character: string) => typed.push(character),
      press: async (key: string) => pressed.push(key),
      count: async () => 1,
    } as never;

    await sequence.selectOption(page, select, {
      index: 17,
      value: "target",
      label: "Target procedure",
    });

    expect(typed.join("")).toBe("Target procedure");
    expect(pressed).toEqual(["Enter"]);
  });

  it("selects a last procedure with one native End key instead of typing its long label", async () => {
    const pressed: string[] = [];
    const typed: string[] = [];
    const sequence = new BrowserActionSequence({
      delayMs: 0,
      typingDelayMs: 0,
      typingJitterMs: 0,
      clickDelayMs: 0,
      clickJitterMs: 0,
    });
    const page = {
      evaluate: async () => 1,
      viewportSize: () => ({ width: 800, height: 600 }),
      isClosed: () => false,
      mouse: {
        move: async () => undefined,
        wheel: async () => undefined,
      },
    } as never;
    const select = {
      locator: (selector: string) => selector === "option"
        ? {
            count: async () => 18,
            evaluateAll: async () => 17,
          }
        : {
            evaluateAll: async () => [{ index: 17, value: "target" }],
          },
      waitFor: async () => undefined,
      boundingBox: async () => ({ x: 20, y: 20, width: 100, height: 30 }),
      click: async () => undefined,
      pressSequentially: async (value: string) => typed.push(value),
      press: async (key: string) => pressed.push(key),
      count: async () => 1,
    } as never;

    await sequence.selectOption(page, select, {
      index: 17,
      value: "target",
      label:
        "POLICÍA-TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA) INICIAL, RENOVACIÓN, DUPLICADO Y LEY 14/2013",
    });

    expect(typed).toEqual([]);
    expect(pressed).toEqual(["End", "Enter"]);
  });
});
