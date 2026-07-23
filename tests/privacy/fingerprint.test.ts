import { describe, expect, it } from "vitest";

import { emptyCapabilities, markCapability } from "../../src/recognition/capabilities.js";
import { sanitizedPageFingerprint } from "../../src/privacy/fingerprint.js";

describe("sanitizedPageFingerprint", () => {
  it("is deterministic over sanitized semantic capabilities", () => {
    const page = markCapability(
      emptyCapabilities({ title: "cita previa", path: "/icpplus/citar" }),
      "provinceSelection",
      "label:provincia",
    );
    expect(sanitizedPageFingerprint(page)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(sanitizedPageFingerprint(page)).toBe(sanitizedPageFingerprint(page));
  });

  it("ignores raw titles, headings, evidence values, locators and numeric path segments", () => {
    const first = markCapability(
      emptyCapabilities({
        title: "Private title A",
        path: "/icpplus/citar/123456/2026-07-20T12:34:56Z",
        headings: ["Locator AAA-123"],
        semanticText: ["solicitar cita", "private marker A"],
      }),
      "provinceSelection",
      "label:Private Person A",
    );
    const second = markCapability(
      emptyCapabilities({
        title: "Private title B",
        path: "/icpplus/citar/999999/2027-01-01T01:02:03Z",
        headings: ["Locator BBB-999"],
        semanticText: ["solicitar cita", "private marker B"],
      }),
      "provinceSelection",
      "label:Private Person B",
    );

    expect(sanitizedPageFingerprint(first)).toBe(sanitizedPageFingerprint(second));
  });
});
