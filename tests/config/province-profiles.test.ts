import { describe, expect, it } from "vitest";

import {
  provinceProfile,
  resolveProvinceAlias,
} from "../../src/config/province-profiles.js";

describe("province profiles", () => {
  it("contains aliases and fixture-verified fallbacks, not copied workflows", () => {
    expect(resolveProvinceAlias("Asturias")).toBe("ASTURIAS");
    expect(resolveProvinceAlias("Barcelona")).toBe("BARCELONA");
    expect(provinceProfile("ASTURIAS")).toMatchObject({
      aliases: expect.arrayContaining(["ASTURIAS"]),
      procedureAliases: expect.arrayContaining(["POLICIA TOMA DE HUELLAS"]),
    });
    expect(provinceProfile("ASTURIAS")).not.toHaveProperty("steps");
    expect(provinceProfile("ASTURIAS")).not.toHaveProperty("handler");
  });

  it("does not guess an unknown province", () => {
    expect(resolveProvinceAlias("unknown fixture province")).toBeNull();
  });
});
