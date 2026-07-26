import { describe, expect, it } from "vitest";

import { identityNameInput } from "../../src/handlers/index.js";

describe("identityNameInput", () => {
  it("matches the live form's uppercase and whitespace canonicalization", () => {
    expect(identityNameInput("  Ana  Garci\u0301a\nLo\u0301pez  ")).toBe(
      "ANA GARCÍA LÓPEZ",
    );
  });
});
