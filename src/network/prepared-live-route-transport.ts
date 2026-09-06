import {
  Agent as HttpAgent,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { BrowserContext } from "playwright";

import {
  createCloudflareExitIpObserver,
  resolveExitIdentity,
  resolveExitIdentitySamples,
  type ExitIpResolutionOptions,
  type ExitIpSampleResolution,
  type ExitIpSamplingOptions,
  type RoutedHttpsResponse,
} from "../browser/persistence/exit-ip-resolver.js";
import type { LiveNetworkRoute } from "./live-network-route.js";
import {
  prepareLiveProxyEnvironment,
  type PreparedLiveProxyEnvironment,
} from "./live-proxy-bridge.js";

interface PlaywrightProxy {
  readonly server: string;
  readonly username?: string;
  readonly password?: string;
}

export type PreparedLiveRouteDescriptor =
  | Readonly<{ readonly kind: "DIRECT" }>
  | Readonly<{ readonly kind: "PROXY"; readonly proxy: NonNullable<PlaywrightProxy> }>;

export type PreparedRoutedRequest = (
  url: string,
  options: {
    readonly signal: AbortSignal;
    readonly maxResponseBytes: number;
  },
) => Promise<RoutedHttpsResponse>;

export type PreparedExitIpObserver = (
  request: PreparedRoutedRequest,
  signal: AbortSignal,
) => Promise<string>;

export interface ResolvePreparedExitIdentityOptions extends ExitIpResolutionOptions {
  readonly observer?: PreparedExitIpObserver;
}

export interface PreparedLiveRouteTransportDependencies {
  readonly prepareProxyEnvironment?: (
    source: NodeJS.ProcessEnv,
  ) => Promise<PreparedLiveProxyEnvironment>;
  readonly requestTimeoutMilliseconds?: number;
  readonly tlsConnect?: PreparedTlsConnect;
}

export type PreparedTlsConnect = (options: {
  readonly socket: Socket;
  readonly host: string;
  readonly servername?: string;
}) => TLSSocket;

export interface PreparedLiveRouteTransport {
  readonly route: PreparedLiveRouteDescriptor;
  readonly request: PreparedRoutedRequest;
  requestInContext(
    context: BrowserContext,
    url: string,
    options: Parameters<PreparedRoutedRequest>[1],
  ): Promise<RoutedHttpsResponse>;
  resolveExitIdentity(
    options?: ResolvePreparedExitIdentityOptions,
  ): Promise<{ readonly address: string }>;
  /** Samples the same AdsPower BrowserContext, never the Node transport. */
  resolveExitIdentityInContext(
    context: BrowserContext,
    options?: ExitIpSamplingOptions,
  ): Promise<ExitIpSampleResolution>;
  close(): Promise<void>;
}

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_EXIT_RESPONSE_BYTES = 65_536;

export class ExitIpResponseTooLargeError extends Error {
  public readonly bytesRead: number;
  public constructor(bytesRead: number) {
    super("EXIT_IP_RESPONSE_TOO_LARGE");
    this.name = "ExitIpResponseTooLargeError";
    this.bytesRead = bytesRead;
  }
}

/**
 * Prepares one route exactly once.  The resulting immutable descriptor is the
 * single source used by the bounded Node preflight transport and Chromium.
 */
export async function prepareLiveRouteTransport(
  selectedRoute: LiveNetworkRoute,
  baseEnvironment: NodeJS.ProcessEnv,
  dependencies: PreparedLiveRouteTransportDependencies = {},
): Promise<PreparedLiveRouteTransport> {
  const requestTimeoutMilliseconds = dependencies.requestTimeoutMilliseconds ?? REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(requestTimeoutMilliseconds) || requestTimeoutMilliseconds < 1 ||
    requestTimeoutMilliseconds > 60_000) {
    throw new Error("INVALID_PREPARED_ROUTE_REQUEST_TIMEOUT");
  }
  const connectTls: PreparedTlsConnect = dependencies.tlsConnect ?? ((options) => tlsConnect(options));
  const prepare = dependencies.prepareProxyEnvironment ?? prepareLiveProxyEnvironment;
  const prepared = await prepare(selectedRoute.environment(baseEnvironment));
  let descriptor: PreparedLiveRouteDescriptor;
  try {
    descriptor = parsePreparedRouteDescriptor(prepared.environment, selectedRoute.kind);
  } catch (error) {
    await prepared.close().catch(() => undefined);
    throw error;
  }

  let closePromise: Promise<void> | null = null;
  let closing = false;
  const activeRequests = new Set<ClientRequest | Socket>();
  const routedRequest: PreparedRoutedRequest = async (url, options) => {
    if (closing) throw new Error("PREPARED_LIVE_ROUTE_CLOSED");
    if (
      !Number.isSafeInteger(options.maxResponseBytes) ||
      options.maxResponseBytes < 1 ||
      options.maxResponseBytes > MAX_EXIT_RESPONSE_BYTES
    ) throw new Error("INVALID_EXIT_IP_RESPONSE_BUDGET");
    if (options.signal.aborted) throw new Error("EXIT_IP_REQUEST_ABORTED");

    return streamRoutedRequest(
      descriptor,
      url,
      options.signal,
      options.maxResponseBytes,
      requestTimeoutMilliseconds,
      connectTls,
      activeRequests,
    );
  };
  const requestInContext = (
    context: BrowserContext,
    url: string,
    options: Parameters<PreparedRoutedRequest>[1],
  ): Promise<RoutedHttpsResponse> =>
    streamBrowserContextRequest(
      context,
      url,
      options.signal,
      options.maxResponseBytes,
      requestTimeoutMilliseconds,
    );
  const resolveExitIdentityInContext = (
    context: BrowserContext,
    options: ExitIpSamplingOptions = {},
  ): Promise<ExitIpSampleResolution> => {
    const observer = createCloudflareExitIpObserver(
      async (_route, url, requestOptions) => requestInContext(context, url, requestOptions),
      { maxResponseBytes: MAX_EXIT_RESPONSE_BYTES },
    );
    return resolveExitIdentitySamples(
      {},
      (_route, signal) => observer({}, signal),
      options,
    );
  };

  return Object.freeze({
    route: descriptor,
    request: routedRequest,
    requestInContext,
    resolveExitIdentity: (
      options: ResolvePreparedExitIdentityOptions = {},
    ) => {
      const observer = options.observer ?? defaultPreparedObserver(routedRequest);
      return resolveExitIdentity(
        descriptor,
        (_route, signal) => observer(routedRequest, signal),
        options,
      );
    },
    resolveExitIdentityInContext,
    close: (): Promise<void> => {
      closePromise ??= (async () => {
        closing = true;
        for (const request of activeRequests) request.destroy(new Error("PREPARED_LIVE_ROUTE_CLOSED"));
        let firstError: unknown;
        try {
          await prepared.close();
        } catch (error) {
          firstError ??= error;
        }
        if (firstError !== undefined) throw firstError;
      })().catch((error) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    },
  });
}

async function streamBrowserContextRequest(
  context: BrowserContext,
  url: string,
  signal: AbortSignal,
  maxResponseBytes: number,
  requestTimeoutMilliseconds: number,
): Promise<RoutedHttpsResponse> {
  if (signal.aborted) throw new Error("EXIT_IP_REQUEST_ABORTED");
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = (): void => rejectAbort?.(new Error("EXIT_IP_REQUEST_ABORTED"));
  signal.addEventListener("abort", abort, { once: true });
  try {
    const intercepted = new Promise<RoutedHttpsResponse>((resolveRequest, rejectRequest) => {
      session.on("Fetch.requestPaused", (event) => {
        void (async () => {
          if (event.responseStatusCode === undefined) {
            await session.send("Fetch.continueRequest", { requestId: event.requestId });
            return;
          }
          const { stream } = await session.send("Fetch.takeResponseBodyAsStream", {
            requestId: event.requestId,
          });
          const chunks: Buffer[] = [];
          let bytesRead = 0;
          try {
            for (;;) {
              const part = await session.send("IO.read", {
                handle: stream,
                size: Math.min(8_192, maxResponseBytes + 1 - bytesRead),
              });
              const decoded = part.base64Encoded
                ? Buffer.from(part.data, "base64")
                : Buffer.from(part.data, "utf8");
              const accepted = decoded.subarray(0, maxResponseBytes + 1 - bytesRead);
              chunks.push(accepted);
              bytesRead += accepted.byteLength;
              if (bytesRead > maxResponseBytes) {
                throw new ExitIpResponseTooLargeError(bytesRead);
              }
              if (part.eof) break;
            }
            resolveRequest({
              status: event.responseStatusCode,
              body: Buffer.concat(chunks, bytesRead).toString("utf8"),
            });
          } catch (error) {
            rejectRequest(error);
          } finally {
            await session.send("IO.close", { handle: stream }).catch(() => undefined);
            await session.send("Fetch.failRequest", {
              requestId: event.requestId,
              errorReason: "Aborted",
            }).catch(() => undefined);
          }
        })().catch(rejectRequest);
      });
    });
    await session.send("Network.enable");
    await session.send("Network.setCacheDisabled", { cacheDisabled: true });
    await session.send("Network.setBypassServiceWorker", { bypass: true });
    await session.send("Network.setExtraHTTPHeaders", {
      headers: {
        "Cache-Control": "no-cache, no-store, max-age=0",
        Pragma: "no-cache",
      },
    });
    await session.send("Fetch.enable", {
      patterns: [{ urlPattern: url, requestStage: "Response" }],
    });
    timer = setTimeout(
      () => rejectAbort?.(new Error("EXIT_IP_REQUEST_TIMEOUT")),
      requestTimeoutMilliseconds,
    );
    void page.goto(url, { waitUntil: "commit", timeout: requestTimeoutMilliseconds })
      .catch(() => undefined);
    return await Promise.race([intercepted, aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    await page.close().catch(() => undefined);
    await session.detach().catch(() => undefined);
  }
}

async function streamRoutedRequest(
  descriptor: PreparedLiveRouteDescriptor,
  rawUrl: string,
  signal: AbortSignal,
  maxResponseBytes: number,
  requestTimeoutMilliseconds: number,
  connectTls: PreparedTlsConnect,
  activeRequests: Set<ClientRequest | Socket>,
): Promise<RoutedHttpsResponse> {
  const target = new URL(rawUrl);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error("EXIT_IP_OBSERVER_URL_INVALID");
  }
  return new Promise((resolveResponse, rejectResponse) => {
    let settled = false;
    let request: ClientRequest | null = null;
    let connection: Socket | null = null;
    let tunnelAgent: HttpAgent | null = null;
    const finishError = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectResponse(error);
    };
    const finish = (response: RoutedHttpsResponse): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveResponse(response);
    };
    const abort = (): void => {
      request?.destroy(new Error("EXIT_IP_REQUEST_ABORTED"));
      finishError(new Error("EXIT_IP_REQUEST_ABORTED"));
    };
    const cleanup = (): void => {
      signal.removeEventListener("abort", abort);
      if (request !== null) {
        activeRequests.delete(request);
        request.destroy();
      }
      if (connection !== null) activeRequests.delete(connection);
      connection?.destroy();
      connection = null;
      tunnelAgent?.destroy();
      tunnelAgent = null;
    };
    const consume = (response: IncomingMessage): void => {
      const chunks: Buffer[] = [];
      let bytesRead = 0;
      response.on("data", (rawChunk: Buffer | string) => {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        const remaining = maxResponseBytes + 1 - bytesRead;
        if (remaining <= 0) return;
        const accepted = chunk.subarray(0, remaining);
        chunks.push(accepted);
        bytesRead += accepted.byteLength;
        if (bytesRead > maxResponseBytes) {
          const error = new ExitIpResponseTooLargeError(bytesRead);
          response.destroy(error);
          request?.destroy(error);
          finishError(error);
        }
      });
      response.once("end", () => {
        const result = {
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks, bytesRead).toString("utf8"),
        };
        response.destroy();
        finish(result);
      });
      response.once("error", finishError);
    };
    const register = (created: ClientRequest): void => {
      request = created;
      activeRequests.add(created);
      created.setTimeout(requestTimeoutMilliseconds, () =>
        created.destroy(new Error("EXIT_IP_REQUEST_TIMEOUT"))
      );
      created.once("error", finishError);
      created.end();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) return abort();
    if (descriptor.kind === "DIRECT") {
      register((target.protocol === "https:" ? httpsRequest : httpRequest)(target, consume));
      return;
    }
    const proxy = new URL(descriptor.proxy.server);
    if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
      return finishError(new Error("PREPARED_PROXY_INVALID"));
    }
    const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    const headers: Record<string, string> = { host: `${target.hostname}:${targetPort}` };
    if (descriptor.proxy.username !== undefined) {
      headers["proxy-authorization"] = `Basic ${Buffer.from(
        `${descriptor.proxy.username}:${descriptor.proxy.password ?? ""}`,
      ).toString("base64")}`;
    }
    const tunnel = (proxy.protocol === "https:" ? httpsRequest : httpRequest)({
      hostname: proxy.hostname,
      port: resolvePreparedProxyPort(proxy),
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers,
    });
    request = tunnel;
    activeRequests.add(tunnel);
    tunnel.setTimeout(requestTimeoutMilliseconds, () =>
      tunnel.destroy(new Error("EXIT_IP_REQUEST_TIMEOUT"))
    );
    tunnel.once("error", finishError);
    tunnel.once("connect", (response, socket, head) => {
      activeRequests.delete(tunnel);
      if (response.statusCode !== 200 || head.length > 0) {
        socket.destroy();
        finishError(new Error("EXIT_IP_PROXY_CONNECT_FAILED"));
        return;
      }
      if (target.protocol === "https:") {
        const host = normalizeTargetHost(target.hostname);
        const servername = isIP(host) === 0 ? host : undefined;
        connection = connectTls({
          socket,
          host,
          ...(servername === undefined ? {} : { servername }),
        });
        activeRequests.add(connection);
        connection.setTimeout(requestTimeoutMilliseconds, () =>
          connection?.destroy(new Error("EXIT_IP_REQUEST_TIMEOUT"))
        );
        connection.once("error", finishError);
        connection.once("secureConnect", () => {
          if (settled || connection === null) return;
          connection.setTimeout(0);
          const tunnelConnection = connection;
          tunnelAgent = new PreconnectedHttpAgent(tunnelConnection);
          const created = httpRequest({
            hostname: target.hostname,
            port: targetPort,
            method: "GET",
            path: `${target.pathname}${target.search}`,
            agent: tunnelAgent,
          }, consume);
          register(created);
        });
        return;
      }
      connection = socket;
      activeRequests.add(connection);
      connection.once("error", finishError);
      const tunnelConnection = connection;
      tunnelAgent = new PreconnectedHttpAgent(tunnelConnection);
      const created = httpRequest({
        hostname: target.hostname,
        port: targetPort,
        method: "GET",
        path: `${target.pathname}${target.search}`,
        agent: tunnelAgent,
      }, consume);
      register(created);
    });
    tunnel.end();
  });
}

export function resolvePreparedProxyPort(proxy: URL): number {
  if (proxy.port !== "") return Number(proxy.port);
  if (proxy.protocol === "http:") return 80;
  if (proxy.protocol === "https:") return 443;
  throw new Error("PREPARED_PROXY_INVALID");
}

class PreconnectedHttpAgent extends HttpAgent {
  public constructor(private readonly connection: Socket) {
    super({ keepAlive: false });
  }

  public override createConnection(): Socket {
    return this.connection;
  }
}

function normalizeTargetHost(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const unwrapped = hostname.slice(1, -1);
    if (isIP(unwrapped) === 6) return unwrapped;
  }
  return hostname;
}

export function parsePreparedRouteDescriptor(
  environment: NodeJS.ProcessEnv,
  expectedKind?: LiveNetworkRoute["kind"],
): PreparedLiveRouteDescriptor {
  const rawProxy = environment.CITA_PROXY_URL?.trim();
  const forceDirect = environment.CITA_FORCE_DIRECT === "1";
  const requireProxy = environment.CITA_REQUIRE_PROXY === "1";
  if (forceDirect) {
    if (rawProxy || requireProxy || expectedKind === "PROXY") {
      throw new Error("LIVE_NETWORK_ROUTE_CONFLICT");
    }
    return Object.freeze({ kind: "DIRECT" as const });
  }
  if (!rawProxy) {
    if (requireProxy || expectedKind === "PROXY") throw new Error("LIVE_PROXY_REQUIRED");
    return Object.freeze({ kind: "DIRECT" as const });
  }
  if (expectedKind === "DIRECT") throw new Error("LIVE_NETWORK_ROUTE_CONFLICT");
  let proxy: URL;
  try {
    proxy = new URL(rawProxy);
    if (
      !["http:", "https:", "socks5:"].includes(proxy.protocol) ||
      !proxy.hostname ||
      (proxy.pathname !== "" && proxy.pathname !== "/") ||
      proxy.search ||
      proxy.hash ||
      (proxy.protocol === "socks5:" && (proxy.username || proxy.password))
    ) throw new Error("invalid proxy URL");
  } catch {
    throw new Error("LIVE_PROXY_CONFIGURATION_INVALID");
  }
  let credentials: { readonly username?: string; readonly password?: string };
  try {
    credentials = proxy.protocol === "socks5:"
      ? {}
      : {
          username: decodeURIComponent(proxy.username),
          password: decodeURIComponent(proxy.password),
        };
  } catch {
    throw new Error("LIVE_PROXY_CONFIGURATION_INVALID");
  }
  return Object.freeze({
    kind: "PROXY" as const,
    proxy: Object.freeze({
      server: `${proxy.protocol}//${proxy.host}`,
      ...credentials,
    }),
  });
}

function defaultPreparedObserver(
  request: PreparedRoutedRequest,
): PreparedExitIpObserver {
  const routeToken = Object.freeze({});
  const observer = createCloudflareExitIpObserver(
    async (_route, url, options) => request(url, options),
    { maxResponseBytes: MAX_EXIT_RESPONSE_BYTES },
  );
  return async (_request, signal) => observer(routeToken, signal);
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("EXIT_IP_REQUEST_ABORTED"));
      return;
    }
    abort = () => reject(new Error("EXIT_IP_REQUEST_ABORTED"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (abort !== undefined) signal.removeEventListener("abort", abort);
  }
}
