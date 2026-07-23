import { describe, expect, it } from "vitest";

import { resolveProcedureChoice } from "../../src/config/procedure-options.js";

describe("resolveProcedureChoice", () => {
  it("turns a short human-facing choice into the website procedure text", () => {
    expect(resolveProcedureChoice("solicitud_asilo"))
      .toBe("POLICÍA-SOLICITUD ASILO");
  });

  it("keeps a complete website option for choices outside the built-in list", () => {
    expect(resolveProcedureChoice("POLICÍA - OTRO TRÁMITE"))
      .toBe("POLICÍA - OTRO TRÁMITE");
  });
});
