import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { resolveOpaqueReceiptDestination } from "../../src/app/default-live-site.js";

describe("default live receipt archive naming", () => {
  it("uses both case and locator so a replacement appointment cannot overwrite the old archive", () => {
    const first = resolveOpaqueReceiptDestination(
      "C:\\private\\receipts",
      "case-1",
      "LOCATOR-1",
    );
    const second = resolveOpaqueReceiptDestination(
      "C:\\private\\receipts",
      "case-1",
      "LOCATOR-2",
    );
    expect(first).not.toBe(second);
    expect(fileURLToPath(first)).toMatch(/\.receipt\.enc\.json$/);
    expect(fileURLToPath(second)).toMatch(/\.receipt\.enc\.json$/);
    expect(first).not.toContain("case-1");
    expect(first).not.toContain("LOCATOR-1");
  });
});
