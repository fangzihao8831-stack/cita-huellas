import { describe, expect, it } from "vitest";

import {
  deriveProductionSubkeys as deriveFromApp,
} from "../../src/app/index.js";
import {
  deriveProductionSubkeys as deriveFromRuntime,
} from "../../src/app/production-runtime.js";
import {
  deriveProductionSubkeys,
} from "../../src/app/production-subkeys.js";

describe("production subkey compatibility", () => {
  it("keeps the existing HKDF output and public import paths", () => {
    const master = Buffer.alloc(32, 7);
    const expected = {
      state: "ca28dbd82fc53da64d2f478215e6e87c761cea245c30812c0276bbfd5f0fac15",
      receipt: "dd680676f8f51046b1edf492e7e5b9970b1c23e75ac1e623308119316601bede",
    };

    for (const derive of [
      deriveProductionSubkeys,
      deriveFromRuntime,
      deriveFromApp,
    ]) {
      const keys = derive(master);
      expect(keys.state.toString("hex")).toBe(expected.state);
      expect(keys.receipt.toString("hex")).toBe(expected.receipt);
      keys.state.fill(0);
      keys.receipt.fill(0);
    }
  });

  it("still requires an exact 32-byte master key", () => {
    for (const length of [31, 33]) {
      expect(() => deriveProductionSubkeys(Buffer.alloc(length))).toThrow(
        "production master key must be 32 bytes",
      );
    }
  });
});
