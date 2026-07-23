import { describe, expect, it } from "vitest";

import { PageState } from "../../src/domain/index.js";
import { emptyCapabilities } from "../../src/recognition/capabilities.js";
import {
  HandlerRegistry,
  HandlerResolutionError,
  type PageHandler,
} from "../../src/recognition/handler-registry.js";

function handler(id: string, matches = true): PageHandler {
  return {
    id,
    supports: () => matches,
    execute: async () => ({ changed: true, marker: id }),
  };
}

describe("HandlerRegistry", () => {
  it("resolves exactly one handler", () => {
    const registry = new HandlerRegistry([handler("province")]);
    expect(
      registry.resolve(
        PageState.PROVINCE,
        emptyCapabilities(),
        "POLICÍA - TOMA DE HUELLAS",
      ).id,
    ).toBe("province");
  });

  it("rejects zero matching handlers", () => {
    const registry = new HandlerRegistry([handler("other", false)]);
    expect(() =>
      registry.resolve(
        PageState.PROVINCE,
        emptyCapabilities(),
        "POLICÍA - TOMA DE HUELLAS",
      ),
    ).toThrowError(HandlerResolutionError);
  });

  it("rejects multiple matching handlers instead of choosing the first", () => {
    const registry = new HandlerRegistry([handler("a"), handler("b")]);
    expect(() =>
      registry.resolve(
        PageState.PROVINCE,
        emptyCapabilities(),
        "POLICÍA - TOMA DE HUELLAS",
      ),
    ).toThrowError(/multiple handlers/i);
  });
});
