import type { PageState } from "../domain/index.js";
import type { PageCapabilities } from "./capabilities.js";

export interface HandlerContext {
  readonly state: PageState;
  readonly capabilities: PageCapabilities;
  readonly procedure: string;
}

export interface HandlerResult {
  readonly changed: boolean;
  readonly marker: string;
}

export interface PageHandler {
  readonly id: string;
  supports(context: HandlerContext): boolean;
  execute(context: HandlerContext): Promise<HandlerResult>;
}

export class HandlerResolutionError extends Error {
  constructor(
    readonly kind: "ZERO_MATCH" | "MULTIPLE_MATCHES",
    readonly candidates: readonly string[],
  ) {
    super(
      kind === "ZERO_MATCH"
        ? "zero handlers matched the current page"
        : `multiple handlers matched the current page: ${candidates.join(", ")}`,
    );
    this.name = "HandlerResolutionError";
  }
}

export class HandlerRegistry {
  constructor(private readonly handlers: readonly PageHandler[]) {}

  resolve(
    state: PageState,
    capabilities: PageCapabilities,
    procedure: string,
  ): PageHandler {
    const context = { state, capabilities, procedure };
    const matches = this.handlers.filter((handler) => handler.supports(context));
    if (matches.length === 0) {
      throw new HandlerResolutionError("ZERO_MATCH", []);
    }
    if (matches.length > 1) {
      throw new HandlerResolutionError(
        "MULTIPLE_MATCHES",
        matches.map(({ id }) => id),
      );
    }
    return matches[0]!;
  }
}
