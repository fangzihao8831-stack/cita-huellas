import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { once } from "node:events";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";

import { createLiveNetworkRoutes } from "../../src/network/live-network-route.js";
import {
  type PreparedTlsConnect,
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

  it("sends an HTTPS request through the CONNECT tunnel instead of opening a direct connection", async () => {
    let directHits = 0;
    let tunneledHits = 0;
    let proxyConnects = 0;
    const directTarget = createHttpsServer(
      { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
      (_request, response) => {
        directHits += 1;
        response.end("direct-target");
      },
    );
    const tunneledTarget = createHttpsServer(
      { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
      (_request, response) => {
        tunneledHits += 1;
        response.end("proxy-target");
      },
    );
    const directPort = await listen(directTarget);
    const tunneledPort = await listen(tunneledTarget);
    const proxy = createServer();
    proxy.on("connect", (_request, client, head) => {
      proxyConnects += 1;
      const upstream = connect(tunneledPort, "127.0.0.1", () => {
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
    const transport = await prepareLiveRouteTransport(route, {}, testTlsDependencies());
    transports.push(transport);

    await expect(transport.request(
      `https://localhost:${directPort}/exit`,
      { signal: new AbortController().signal, maxResponseBytes: 65_536 },
    )).resolves.toMatchObject({ status: 200, body: "proxy-target" });

    expect(proxyConnects).toBe(1);
    expect(tunneledHits).toBe(1);
    expect(directHits).toBe(0);
  });

  it.each([
    {
      label: "a DNS hostname",
      url: "https://localhost:443/dns-host",
      host: "localhost",
      servername: "localhost",
    },
    {
      label: "an IPv4 address",
      url: "https://127.0.0.1:443/ipv4-host",
      host: "127.0.0.1",
      servername: undefined,
    },
    {
      label: "an IPv6 address",
      url: "https://[::1]:443/ipv6-host",
      host: "::1",
      servername: undefined,
    },
  ])("passes the normalized target host to TLS for $label", async ({ url, host, servername }) => {
    let resolveConnected: (() => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    let resolveTlsStarted: (() => void) | undefined;
    const tlsStarted = new Promise<void>((resolve) => {
      resolveTlsStarted = resolve;
    });
    let capturedOptions: {
      readonly host: string;
      readonly servername: string | undefined;
    } | undefined;
    let tlsSocket: TLSSocket | undefined;
    const proxy = createServer();
    proxy.on("connect", (_request, client) => {
      client.on("error", () => undefined);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      resolveConnected?.();
    });
    const proxyPort = await listen(proxy);
    const route = createLiveNetworkRoutes([
      `http://127.0.0.1:${proxyPort}`,
    ], { includeDirect: false })[0]!;
    const controller = new AbortController();
    const transport = await prepareLiveRouteTransport(route, {}, {
      tlsConnect: (options) => {
        capturedOptions = {
          host: options.host,
          servername: options.servername,
        };
        tlsSocket = tlsConnect({
          socket: options.socket,
          rejectUnauthorized: false,
        });
        resolveTlsStarted?.();
        return tlsSocket;
      },
    });
    transports.push(transport);

    const pending = transport.request(
      url,
      { signal: controller.signal, maxResponseBytes: 65_536 },
    ).catch((value: unknown) => value);
    await connected;
    await tlsStarted;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ message: "EXIT_IP_REQUEST_ABORTED" });
    await waitFor(() => tlsSocket?.destroyed === true);

    expect(capturedOptions?.host).toBe(host);
    expect(capturedOptions?.servername).toBe(servername);
  });

  it("reports a CONNECT tunnel TLS reset without an uncaught socket error", async () => {
    const uncaughtErrors: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaughtErrors.push(error);
    };
    process.on("uncaughtException", onUncaught);
    const proxy = createServer();
    proxy.on("connect", (_request, client) => {
      client.on("error", () => undefined);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      setImmediate(() => client.destroy());
    });
    const proxyPort = await listen(proxy);
    const route = createLiveNetworkRoutes([
      `http://127.0.0.1:${proxyPort}`,
    ], { includeDirect: false })[0]!;
    const transport = await prepareLiveRouteTransport(route, {}, testTlsDependencies());
    transports.push(transport);

    let error: unknown;
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      error = await transport.request(
        "https://localhost:443/reset",
        { signal: new AbortController().signal, maxResponseBytes: 65_536 },
      ).catch((value: unknown) => value);
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandledRejection);
    }

    expect(error).toBeInstanceOf(Error);
    expect(uncaughtErrors).toEqual([]);
    expect(unhandledRejections).toEqual([]);
  });

  it("aborts an HTTPS CONNECT TLS handshake and closes its tunnel", async () => {
    const uncaughtErrors: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaughtErrors.push(error);
    };
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    let resolveConnected: (() => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    let resolveTlsStarted: (() => void) | undefined;
    const tlsStarted = new Promise<void>((resolve) => {
      resolveTlsStarted = resolve;
    });
    let tlsConnectCalls = 0;
    let tlsSocket: TLSSocket | undefined;
    const proxy = createServer();
    proxy.on("connect", (_request, client) => {
      client.on("error", () => undefined);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      resolveConnected?.();
    });
    const proxyPort = await listen(proxy);
    const route = createLiveNetworkRoutes([
      `http://127.0.0.1:${proxyPort}`,
    ], { includeDirect: false })[0]!;
    const controller = new AbortController();
    const transport = await prepareLiveRouteTransport(route, {}, {
      ...testTlsDependencies(),
      tlsConnect: (options) => {
        tlsConnectCalls += 1;
        resolveTlsStarted?.();
        tlsSocket = tlsConnect({ ...options, rejectUnauthorized: false });
        return tlsSocket;
      },
    });
    transports.push(transport);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const pending = transport.request(
        "https://localhost:443/abort",
        { signal: controller.signal, maxResponseBytes: 65_536 },
      ).catch((value: unknown) => value);
      await connected;
      await Promise.race([
        tlsStarted,
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);
      controller.abort();
      await expect(pending).resolves.toMatchObject({ message: "EXIT_IP_REQUEST_ABORTED" });
      await waitFor(() => tlsSocket?.destroyed === true);
      expect(tlsSocket?.destroyed).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandledRejection);
    }
    expect(tlsConnectCalls).toBe(1);
    expect(uncaughtErrors).toEqual([]);
    expect(unhandledRejections).toEqual([]);
  });

  it("uses the injected short request timeout for a CONNECT that never completes", async () => {
    let tunnelClosed = false;
    const proxy = createServer();
    proxy.on("connect", (_request, client) => {
      client.on("error", () => undefined);
      client.once("close", () => { tunnelClosed = true; });
      setTimeout(() => client.destroy(), 100);
    });
    const proxyPort = await listen(proxy);
    const route = createLiveNetworkRoutes([
      `http://127.0.0.1:${proxyPort}`,
    ], { includeDirect: false })[0]!;
    const transport = await prepareLiveRouteTransport(route, {}, {
      requestTimeoutMilliseconds: 20,
    });
    transports.push(transport);

    await expect(transport.request(
      "http://localhost:80/timeout",
      { signal: new AbortController().signal, maxResponseBytes: 65_536 },
    )).rejects.toMatchObject({ message: "EXIT_IP_REQUEST_TIMEOUT" });
    await waitFor(() => tunnelClosed);
    expect(tunnelClosed).toBe(true);
  });

  it("ends an in-flight request with an explicit close error and closes its tunnel", async () => {
    const uncaughtErrors: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaughtErrors.push(error);
    };
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    let resolveConnected: (() => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    let tunnelClosed = false;
    const proxy = createServer();
    proxy.on("connect", (_request, client) => {
      client.on("error", () => undefined);
      client.once("close", () => { tunnelClosed = true; });
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      resolveConnected?.();
    });
    const proxyPort = await listen(proxy);
    const route = createLiveNetworkRoutes([
      `http://127.0.0.1:${proxyPort}`,
    ], { includeDirect: false })[0]!;
    const transport = await prepareLiveRouteTransport(route, {});
    transports.push(transport);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const pending = transport.request(
        "http://localhost:80/close",
        { signal: new AbortController().signal, maxResponseBytes: 65_536 },
      ).catch((value: unknown) => value);
      await connected;
      await transport.close();
      await expect(pending).resolves.toMatchObject({ message: "PREPARED_LIVE_ROUTE_CLOSED" });
      await waitFor(() => tunnelClosed);
      expect(tunnelClosed).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandledRejection);
    }
    expect(uncaughtErrors).toEqual([]);
    expect(unhandledRejections).toEqual([]);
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

function testTlsDependencies(): { readonly tlsConnect: PreparedTlsConnect } {
  return {
    tlsConnect: (options: {
      readonly socket: Socket;
      readonly host: string;
      readonly servername?: string;
    }) =>
      tlsConnect({ ...options, rejectUnauthorized: false }),
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("fixture condition timeout");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDB5EgRAZOeMrOA
MGkUk5X4zjc4P8/DlodfmdPvDaOrbKFoA0ndchEPkCnCKeTtnNuGjZhx/PKbPOgr
kD7U3T5Udab8uVT4/haMVUDywlCsANDtGV62bfuL7zVBc61nhtLK0yNaB0qRMSE5
np3lkoAbyS1j2hXwVaWuWVWkrkGDDdEOkWcO1xiyqS6SDeLGnFfHjzSEWv9pSnn+
QnsheueAc6oSmLELQaRWMQ1tXAQqXYKqenkvBET4WOPRleowJipQqEQlghAfPIMb
mz0Lce4hxIhWeQibv7axoC1F7olvdAM6rcpw+2vLqq9Z+H/kL8U/phcdimZFZdwV
dI4cpVH1AgMBAAECggEABIZIjZJf2NKOEHEQwq4pqG4HfoSJW02+naMqqEAakFGE
ordmQzNPj/FpSA1Pjkvuw4ENDFE+yBNFHQnMrY2herm+yn74q1F37TvAEZTUlRmf
xn36Zn9tM01tt2Kfqp7MJHeGMlT2jyolAFc3Org5zRbbZvfGiJ6MXePadRwBOLGm
D0ap+83H785WEZFWFNKVZcmfwzMPxYXUkWVUoHL4A0oKuKRNO5QiYUzzhdf2hf3h
EolkDlB4eGNKa86PxyahnLwkt01fiW65qOW1kcTr+zukhjIoG8tcpLCSmQlgiUNc
2doE868fXbPzyDIPe0qmBdG8FDamVwLX3KcvWX/+AQKBgQD26J4WWqVBtkWQuKDU
tRZqCtrrTd6PUIw8meCKPIz2DYwiDV5xsK+kp6ghv+wjWUx5ZSLP2CvFdRkl4zUq
UvXlfU+8AfEEreOfnVRzvw4yAOTNHk27jFNDJkUg2UNYA78tDBsT+bCJQmqlGelq
Oe7cNRSzkz18b5W9vEiBgpUHYQKBgQDJB+v2WEeIYVZbk+PZ7UFCtfL3YxkRJIb8
IHAcHltz3Fpcfs6UL7ZGMW/JD7ojq4DJ0KXKa7zNfF692+lpbPdzWvmn7MIeKuL4
+5edasXeeVILtO41E054ciecViFxtEKnxzOcSmsu89OLOtceJKbpaMuMDt2PY1dW
dB1RdAIXFQKBgGbLoA2kfYrnLP08sND996/8hvpSOCeonEoasm47GWDTcRU4RarF
qcq+dnReqBxrcDhWT/ECie6yet7YQmk1kuSRkGGw2TxefRcV9HQgBfPxhVCUnj5I
BN4/D6bGbZA2NyC1Goztdn8e5LGKITC1n+mUO+MrmPy2pDwTKIiq6grhAoGAfJ/A
lDMeBVnyY0tHUW5XqreJK/vvKkVuuRaS6ZuYLjdIfVbPUeZSJSm4lvh8+Gf1qycB
4H7xyKF1SlXuWUEIFicr5gJMRM9pbdjqoNf0WnrzdfZwRc72MozyKWTrzsVlHQXM
5PLth2n4lrOfcDxgjQo+RVFh4OZA2oOZOUmlkhECgYAd2ex3A2mVsb5Q7cuJYBNo
4/StyfJy3J2hDzgdoEXaofmCDb50gZHWQW7f/CPXUNZFrJSlhVjPm0pBcOIyMI69
AQe31Mw/BrreyD1Kstp5+ay/Ab4zl1zzXFC8VTbZSRLYIqc+X2zQl4twaAoIHvuO
0WnylPHwR1QWt6gyM7qFnA==
-----END PRIVATE KEY-----`;

const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDCTCCAfGgAwIBAgIUAaZZTLKHnpjOwv1fGQtVGatUy+owDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDkwMjEyMzQ0OVoXDTI2MDkw
MzEyMzQ0OVowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAweRIEQGTnjKzgDBpFJOV+M43OD/Pw5aHX5nT7w2jq2yh
aANJ3XIRD5Apwink7Zzbho2YcfzymzzoK5A+1N0+VHWm/LlU+P4WjFVA8sJQrADQ
7Rletm37i+81QXOtZ4bSytMjWgdKkTEhOZ6d5ZKAG8ktY9oV8FWlrllVpK5Bgw3R
DpFnDtcYsqkukg3ixpxXx480hFr/aUp5/kJ7IXrngHOqEpixC0GkVjENbVwEKl2C
qnp5LwRE+Fjj0ZXqMCYqUKhEJYIQHzyDG5s9C3HuIcSIVnkIm7+2saAtRe6Jb3QD
Oq3KcPtry6qvWfh/5C/FP6YXHYpmRWXcFXSOHKVR9QIDAQABo1MwUTAdBgNVHQ4E
FgQUEE2s5mlYR/RdS7FcRZQsJyCWSeQwHwYDVR0jBBgwFoAUEE2s5mlYR/RdS7Fc
RZQsJyCWSeQwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAfGSP
bucSEEST4nJcobg6EEHNoRZV2vsWCBrydeDb6QybTlEAVs7itlXBGSKfpK6ZohiF
bpGXSQB5H//v5vjC506DX27Ga6037Ys7upMF+IYj9rHPs2e4SPIfhBrfAm6KQNN3
s8x6KF187EHEc6yLVYaqqdgTjBrK14TBfrasAvXcI+R8PFj0cWsaf0UKUK/kFct1
Wdq47MeUJ6XAgehv7yxeQG2WooC9Kg5e7+LBWzb4RmOD2aViHcuaXvriXXTsbL79
+wWoN16ECPETjHFRxBHARmIfzVm+7NKv9l//L8SA5GA5J7vJ4LDm+/X5574yml6h
Hb2WnKP+fyzHk494gw==
-----END CERTIFICATE-----`;
