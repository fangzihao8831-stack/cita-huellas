import { describe, expect, it } from "vitest";

import { waitForControlReadiness } from "../../src/runtime/control-readiness.js";

describe("control readiness", () => {
  it("continues past the former fixed 2.5-second window while the state budget remains", async () => {
    const startedAt = Date.now();
    const page = {
      waitForTimeout: async (milliseconds: number) =>
        await new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
    };

    await expect(waitForControlReadiness(
      page as never,
      async () => Date.now() - startedAt >= 3_100,
      { timeoutMs: 5_000 },
    )).resolves.toBe(true);
  });
});
