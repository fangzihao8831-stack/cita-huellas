import type { BrowserContext } from "playwright";
import { describe, expect, it, vi } from "vitest";

import {
  prepareLiveRouteTransport,
} from "../../src/network/prepared-live-route-transport.js";
import { createLiveNetworkRoutes } from "../../src/network/live-network-route.js";

interface FakeCdpSession {
  readonly listeners: Map<string, (event: Record<string, unknown>) => void>;
  readonly send: ReturnType<typeof vi.fn>;
  readonly detach: ReturnType<typeof vi.fn>;
}

function fakeBrowserContext(addresses: readonly string[]): {
  readonly context: BrowserContext;
  readonly gotoUrls: string[];
  readonly pages: readonly Record<string, unknown>[];
  readonly sessions: readonly FakeCdpSession[];
} {
  const gotoUrls: string[] = [];
  const pages: Record<string, unknown>[] = [];
  const sessions: FakeCdpSession[] = [];
  const context = {
    newPage: vi.fn(async () => {
      const page: Record<string, unknown> = {
        goto: vi.fn(async (url: string) => {
          gotoUrls.push(url);
          const session = sessions[sessions.length - 1]!;
          const listener = session.listeners.get("Fetch.requestPaused");
          listener?.({
            requestId: `request-${sessions.length}`,
            responseStatusCode: 200,
          });
        }),
        close: vi.fn(async () => undefined),
      };
      pages.push(page);
      return page;
    }),
    newCDPSession: vi.fn(async () => {
      const address = addresses[sessions.length] ?? addresses[addresses.length - 1]!;
      const listeners = new Map<string, (event: Record<string, unknown>) => void>();
      const send = vi.fn(async (method: string) => {
        if (method === "Fetch.takeResponseBodyAsStream") return { stream: "stream" };
        if (method === "IO.read") {
          return {
            data: Buffer.from(`fl=cloudflare\nip=${address}\n`, "utf8").toString("base64"),
            base64Encoded: true,
            eof: true,
          };
        }
        return {};
      });
      const session: FakeCdpSession = {
        listeners,
        send,
        detach: vi.fn(async () => undefined),
      };
      sessions.push(session);
      return {
        on: (event: string, listener: (value: Record<string, unknown>) => void) => {
          listeners.set(event, listener);
        },
        send,
        detach: session.detach,
      };
    }),
  } as unknown as BrowserContext;
  return { context, gotoUrls, pages, sessions };
}

async function prepareTransport() {
  const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
  return prepareLiveRouteTransport(route, {}, {
    prepareProxyEnvironment: async () => ({
      environment: { CITA_FORCE_DIRECT: "1" },
      close: vi.fn(async () => undefined),
    }),
  });
}

describe("production browser exit identity wiring", () => {
  it("uses one BrowserContext and three sequential CDP observers for a stable exit", async () => {
    const transport = await prepareTransport();
    const fake = fakeBrowserContext(["1.1.1.1", "1.1.1.1", "1.1.1.1"]);
    try {
      await expect(transport.resolveExitIdentityInContext(fake.context)).resolves.toEqual({
        address: "1.1.1.1",
        samples: ["1.1.1.1", "1.1.1.1", "1.1.1.1"],
        stable: true,
      });
      expect(fake.context.newPage).toHaveBeenCalledTimes(3);
      expect(fake.context.newCDPSession).toHaveBeenCalledTimes(3);
      expect(fake.gotoUrls).toEqual([
        "https://www.cloudflare.com/cdn-cgi/trace",
        "https://www.cloudflare.com/cdn-cgi/trace",
        "https://www.cloudflare.com/cdn-cgi/trace",
      ]);
      expect(fake.sessions.every((session) => session.detach.mock.calls.length === 1)).toBe(true);
      expect(fake.pages.every((page) =>
        (page.close as ReturnType<typeof vi.fn>).mock.calls.length === 1)).toBe(true);
    } finally {
      await transport.close();
    }
  });

  it("fails after three sequential CDP observers when the BrowserContext exit rotates", async () => {
    const transport = await prepareTransport();
    const fake = fakeBrowserContext(["1.1.1.1", "2.2.2.2", "1.1.1.1"]);
    try {
      await expect(transport.resolveExitIdentityInContext(fake.context))
        .rejects.toThrow("EXIT_IP_UNSTABLE");
      expect(fake.context.newPage).toHaveBeenCalledTimes(3);
      expect(fake.context.newCDPSession).toHaveBeenCalledTimes(3);
    } finally {
      await transport.close();
    }
  });
});
