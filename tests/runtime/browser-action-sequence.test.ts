import { describe, expect, it } from "vitest";

import { BrowserActionSequence } from "../../src/runtime/index.js";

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

  it("waits after both a failed action and its retry", async () => {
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
      "sleep",
      "first-success",
      "sleep",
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
