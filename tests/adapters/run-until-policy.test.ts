import { describe, expect, it } from "vitest";

import {
  parseRunUntilCheckpoint,
  type RunUntilCheckpoint,
} from "../../src/adapters/run-until-policy.js";

describe("start run-until policy", () => {
  it.each<RunUntilCheckpoint>([
    "OPTIONS",
    "SLOT",
    "VERIFICATION",
    "VERIFICATION_FILLED",
    "REVIEW",
  ])("accepts the supported stop point %s", (checkpoint) => {
    expect(parseRunUntilCheckpoint(checkpoint)).toBe(checkpoint);
  });

  it.each([undefined, "", "   "])(
    "treats %j as the complete workflow",
    (value) => {
      expect(parseRunUntilCheckpoint(value)).toBeNull();
    },
  );

  it.each([null, "CONFIRMED", "options", 1, {}, []])(
    "rejects invalid policy input %j",
    (value) => {
      expect(() => parseRunUntilCheckpoint(value)).toThrow(
        /run-until checkpoint/i,
      );
    },
  );
});
