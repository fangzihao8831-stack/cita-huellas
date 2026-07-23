import { describe, expect, it } from "vitest";

import { normalizeText } from "../../src/recognition/normalize.js";

describe("normalizeText", () => {
  it("normalizes unicode, accents, punctuation, dashes, case and whitespace", () => {
    expect(normalizeText("  POLICÍA\u00a0–\nTOMA de HUELLAS… ")).toBe(
      "policia toma de huellas",
    );
  });

  it("normalizes compatibility characters", () => {
    expect(normalizeText("ＣＩＴＡ  PREVIA")).toBe("cita previa");
  });
});
