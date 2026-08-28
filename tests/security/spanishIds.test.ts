import { describe, expect, it } from "vitest";

import { nie, phone } from "../../src/security/spanishIds.js";

const LETTER_TABLE = "TRWAGMYFPDXBNJZSQVHLCKE";

describe("nie", () => {
  it("generates a valid NIE with the checksum required by its prefix and digits", () => {
    for (let index = 0; index < 100; index += 1) {
      const generated = nie();
      expect(generated).toMatch(/^[XYZ]\d{7}[A-Z]$/);

      const prefixValue = { X: 0, Y: 1, Z: 2 }[generated[0] as "X" | "Y" | "Z"];
      const checksumNumber = Number(`${prefixValue}${generated.slice(1, 8)}`);
      expect(generated[8]).toBe(LETTER_TABLE[checksumNumber % 23]);
    }
  });
});

describe("phone", () => {
  it("generates a nine-digit Spanish mobile number beginning with six or seven", () => {
    for (let index = 0; index < 100; index += 1) {
      expect(phone()).toMatch(/^[67]\d{8}$/);
    }
  });
});
