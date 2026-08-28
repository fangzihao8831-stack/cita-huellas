import { describe, expect, it, vi } from "vitest";

import { findSemanticControl } from "../../src/handlers/semantic-locator.js";

describe("semantic control actionability", () => {
  it("propagates an unexpected enabled-state evaluation failure instead of treating it as ready", async () => {
    const locator = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => locator),
      isVisible: vi.fn(async () => true),
      isEnabled: vi.fn(async () => { throw new Error("target page has been closed"); }),
    };
    const page = {
      getByRole: vi.fn(() => locator),
    };

    await expect(findSemanticControl(page as never, {
      role: "button",
      roleNames: ["Continuar"],
    })).rejects.toThrow("target page has been closed");
  });

  it("propagates an unexpected editable-state evaluation failure for a textbox", async () => {
    const locator = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => locator),
      isVisible: vi.fn(async () => true),
      isEnabled: vi.fn(async () => true),
      isEditable: vi.fn(async () => { throw new Error("execution context was destroyed"); }),
    };
    const page = {
      getByRole: vi.fn(() => locator),
    };

    await expect(findSemanticControl(page as never, {
      role: "textbox",
      roleNames: ["Correo electrónico"],
    })).rejects.toThrow("execution context was destroyed");
  });
});
