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

    expect(events).toEqual([
      "click-that-navigates",
      "sleep:1000",
      "sleep:1000",
      "move-to-target",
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
    const sequence = new BrowserActionSequence({
      delayMs: 0,
      typingDelayMs: 50,
      typingJitterMs: 80,
      random: () => fractions.shift()!,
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

    expect(typed).toEqual([
      { character: "A", delay: 50 },
      { character: "B", delay: 90 },
      { character: "C", delay: 130 },
    ]);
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
});
