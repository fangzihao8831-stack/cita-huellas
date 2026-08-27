import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { connect } from "node:net";
import type { Socket } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";

import { createLiveNetworkRoutes } from "../../src/network/live-network-route.js";
import {
  prepareLiveRouteTransport,
  resolvePreparedProxyPort,
  type PreparedLiveRouteTransport,
} from "../../src/network/prepared-live-route-transport.js";

const servers: Server[] = [];
const transports: PreparedLiveRouteTransport[] = [];
const serverSockets = new Map<Server, Set<Socket>>();

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.close()));
  for (const sockets of serverSockets.values()) {
    for (const socket of sockets) socket.destroy();
  }
  await Promise.all(servers.splice(0).map((server) =>
    new Promise<void>((resolveClose, rejectClose) => server.close((error) =>
      error === undefined ? resolveClose() : rejectClose(error)
    ))
  ));
  serverSockets.clear();
});

describe("prepared live route transport", () => {
  it("sends one Cloudflare exit observation through the exact prepared proxy route", async () => {
    const seen: string[] = [];
    const target = createServer((request, response) => {
      response.setHeader("connection", "close");
      response.end("ip=80.24.1.2\nloc=PT\n");
    });
    const targetPort = await listen(target);
    const proxy = createServer();
    proxy.on("connect", (request, client, head) => {
      seen.push(request.url ?? "");
      const upstream = connect(targetPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    const proxyPort = await listen(proxy);
    const route = createLiveNetworkRoutes([
      `http://127.0.0.1:${proxyPort}`,
    ], { includeDirect: false })[0]!;
    const transport = await prepareLiveRouteTransport(route, {});
    transports.push(transport);

    const identity = await transport.resolveExitIdentity({
      observer: async (request, signal) => parseTrace(await request(
          `http://127.0.0.1:${targetPort}/cloudflare`,
          { signal, maxResponseBytes: 65_536 },
        )),
    });

    expect(identity).toEqual({ address: "80.24.1.2" });
    expect(seen).toEqual([`127.0.0.1:${targetPort}`]);
    expect(transport.route.kind).toBe("PROXY");
  });

  it("makes DIRECT explicit and ignores inherited system proxy variables", async () => {
    let proxyHits = 0;
    const unwantedProxy = createServer((_request, response) => {
      proxyHits += 1;
      response.statusCode = 502;
      response.end("unexpected proxy");
    });
    const proxyPort = await listen(unwantedProxy);
    const target = createServer((_request, response) => response.end("direct"));
    const targetPort = await listen(target);
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const transport = await prepareLiveRouteTransport(route, {
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      ALL_PROXY: `http://127.0.0.1:${proxyPort}`,
    });
    transports.push(transport);

    await expect(transport.request(
      `http://127.0.0.1:${targetPort}/direct`,
      { signal: new AbortController().signal, maxResponseBytes: 65_536 },
    )).resolves.toMatchObject({ status: 200, body: "direct" });
    expect(proxyHits).toBe(0);
    expect(transport.route).toEqual({ kind: "DIRECT" });
  });

  it("destroys a chunked response immediately after reading the 65,537th byte", async () => {
    const order: string[] = [];
    const target = createServer((_request, response) => {
      response.setHeader("transfer-encoding", "chunked");
      for (let index = 0; index < 80; index += 1) response.write(Buffer.alloc(1024));
      response.end();
    });
    const port = await listen(target);
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const transport = await prepareLiveRouteTransport(route, {}, {
      prepareProxyEnvironment: async () => ({
        environment: { CITA_FORCE_DIRECT: "1" },
        close: async () => { order.push("bridge"); },
      }),
    });

    const error = await transport.request(
      `http://127.0.0.1:${port}/oversized`,
      { signal: new AbortController().signal, maxResponseBytes: 65_536 },
    ).catch((value: unknown) => value);
    expect(error).toMatchObject({
      message: "EXIT_IP_RESPONSE_TOO_LARGE",
      bytesRead: 65_537,
    });
    await transport.close();
    expect(order).toEqual(["bridge"]);
  });

  it("bounds the browser-routed observer stream before it reaches the renderer", async () => {
    const target = createServer((_request, response) => {
      response.setHeader("transfer-encoding", "chunked");
      for (let index = 0; index < 80; index += 1) response.write(Buffer.alloc(1024));
      response.end();
    });
    const port = await listen(target);
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const transport = await prepareLiveRouteTransport(route, {});
    transports.push(transport);
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const error = await transport.requestInContext(
        context,
        `http://127.0.0.1:${port}/large`,
        { signal: new AbortController().signal, maxResponseBytes: 65_536 },
      ).catch((value: unknown) => value);
      expect(error).toMatchObject({
        message: "EXIT_IP_RESPONSE_TOO_LARGE",
        bytesRead: 65_537,
      });
      await context.close();
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("bypasses a persistent context cache for every browser exit observation", async () => {
    let hits = 0;
    const cacheControlHeaders: Array<string | undefined> = [];
    const target = createServer((request, response) => {
      hits += 1;
      cacheControlHeaders.push(request.headers["cache-control"]);
      response.setHeader("cache-control", "public, max-age=3600");
      response.end(`version-${hits}`);
    });
    const port = await listen(target);
    const url = `http://127.0.0.1:${port}/cacheable-exit`;
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const transport = await prepareLiveRouteTransport(route, {});
    transports.push(transport);
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const warm = await context.newPage();
      await warm.goto(url);
      await expect(warm.textContent("body")).resolves.toBe("version-1");
      await warm.close();

      await expect(transport.requestInContext(
        context,
        url,
        { signal: new AbortController().signal, maxResponseBytes: 65_536 },
      )).resolves.toMatchObject({ status: 200, body: "version-2" });
      expect(hits).toBe(2);
      expect(cacheControlHeaders[1]).toContain("no-cache");
      expect(cacheControlHeaders[1]).toContain("no-store");
      await context.close();
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("does not create the observer request context when persistence never resolves an IP", async () => {
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const closeBridge = vi.fn(async () => undefined);
    const transport = await prepareLiveRouteTransport(route, {}, {
      prepareProxyEnvironment: async () => ({
        environment: { CITA_FORCE_DIRECT: "1" },
        close: closeBridge,
      }),
    });

    await transport.close();

    expect(closeBridge).toHaveBeenCalledOnce();
  });

  it("allows bridge close to be retried and applies protocol default ports", async () => {
    const closeBridge = vi.fn()
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(undefined);
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const transport = await prepareLiveRouteTransport(route, {}, {
      prepareProxyEnvironment: async () => ({
        environment: { CITA_FORCE_DIRECT: "1" },
        close: closeBridge,
      }),
    });
    await expect(transport.close()).rejects.toThrow("busy");
    await expect(transport.close()).resolves.toBeUndefined();
    expect(closeBridge).toHaveBeenCalledTimes(2);
    expect(resolvePreparedProxyPort(new URL("http://proxy.example"))).toBe(80);
    expect(resolvePreparedProxyPort(new URL("https://proxy.example"))).toBe(443);
  });
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  const sockets = new Set<Socket>();
  serverSockets.set(server, sockets);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("listen failed");
  return address.port;
}

function parseTrace(response: { readonly status: number; readonly body: string }) {
  if (response.status !== 200) throw new Error("bad trace");
  const values = new Map(response.body.trim().split("\n").map((line) =>
    line.split("=", 2) as [string, string]
  ));
  return values.get("ip")!;
}
