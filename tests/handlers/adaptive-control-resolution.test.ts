import { describe, expect, it } from "vitest";

import { bookingProcedureTargets } from "../../src/handlers/index.js";

describe("bookingProcedureTargets", () => {
  it("uses only the configured procedure for a non-huellas choice", () => {
    expect(
      bookingProcedureTargets({
        procedure: "POLICÍA-SOLICITUD ASILO",
        provincePreference: "ASTURIAS",
      }),
    ).toEqual(["POLICÍA-SOLICITUD ASILO"]);
  });
});
