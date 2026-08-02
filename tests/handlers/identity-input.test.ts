import { describe, expect, it } from "vitest";

import {
  identityDocumentInput,
  identityNameInput,
} from "../../src/handlers/index.js";

describe("identityNameInput", () => {
  it("matches the live form's uppercase and whitespace canonicalization", () => {
    expect(identityNameInput("  Ana  Garci\u0301a\nLo\u0301pez  ")).toBe(
      "ANA GARCÍA LÓPEZ",
    );
  });
});

describe("identityDocumentInput", () => {
  it("uses the uppercase form committed by the live identity page", () => {
    expect(identityDocumentInput("  x1234567m  ")).toBe("X1234567M");
  });
});
