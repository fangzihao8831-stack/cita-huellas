import { lookup } from "node:dns/promises";

import {
  anonymizeProxy as anonymizeProxyChain,
  closeAnonymizedProxy as closeAnonymizedProxyChain,
  Server,
} from "proxy-chain";

const PROXY_URL_ENVIRONMENT_KEYS = [
  "CITA_PROXY_URL",
  "ALL_PROXY",
  "all_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
] as const;

export interface PreparedLiveProxyEnvironment {
  readonly environment: NodeJS.ProcessEnv;
  close(): Promise<void>;
}

export interface LiveProxyBridgeDependencies {
  readonly anonymizeProxy?: (proxyUrl: string) => Promise<string>;
  readonly closeAnonymizedProxy?: (
    proxyUrl: string,
    closeConnections: boolean,
  ) => Promise<boolean>;
}

export async function prepareLiveProxyEnvironment(
  source: NodeJS.ProcessEnv,
  dependencies: LiveProxyBridgeDependencies = {},
): Promise<PreparedLiveProxyEnvironment> {
  const environment = { ...source };
  const rawProxy = environment.CITA_PROXY_URL?.trim();
  if (!rawProxy) return prepared(environment);

  let upstream: URL;
  try {
    upstream = new URL(rawProxy);
  } catch {
    throw new Error("LIVE_PROXY_CONFIGURATION_INVALID");
  }
  try {
    if (
      !["http:", "https:", "socks5:"].includes(upstream.protocol) ||
      !upstream.hostname ||
      (upstream.protocol === "socks5:" && !isUsableProxyPort(upstream.port)) ||
      (upstream.pathname !== "" && upstream.pathname !== "/") ||
      upstream.search ||
      upstream.hash
    ) throw new Error("invalid SOCKS5 URL");
    decodeURIComponent(upstream.username);
    decodeURIComponent(upstream.password);
  } catch {
    throw new Error("LIVE_PROXY_CONFIGURATION_INVALID");
  }
  if (!upstream.username && !upstream.password) return prepared(environment);
  if (!upstream.username || !upstream.password) {
    throw new Error("LIVE_PROXY_CONFIGURATION_INVALID");
  }
  if (
    (dependencies.anonymizeProxy === undefined) !==
      (dependencies.closeAnonymizedProxy === undefined)
  ) throw new Error("PROXY_BRIDGE_DEPENDENCIES_INVALID");

  let localProxy: string;
  let closeBridge: (() => Promise<void>) | null = null;
  try {
    if (dependencies.anonymizeProxy !== undefined) {
      localProxy = await dependencies.anonymizeProxy(rawProxy);
      closeBridge = async () => {
        await dependencies.closeAnonymizedProxy?.(localProxy, true);
      };
    } else if (upstream.protocol !== "socks5:") {
      localProxy = await anonymizeProxyChain(rawProxy);
      closeBridge = async () => {
        await closeAnonymizedProxyChain(localProxy, true);
      };
    } else {
      const bridge = await startLocallyResolvedSocks5Bridge(rawProxy);
      localProxy = bridge.url;
      closeBridge = bridge.close;
    }
    validateLocalProxy(localProxy);
  } catch {
    await closeBridge?.().catch(() => undefined);
    throw new Error(
      upstream.protocol === "socks5:"
        ? "SOCKS5_BRIDGE_START_FAILED"
        : "PROXY_BRIDGE_START_FAILED",
    );
  }

  for (const key of PROXY_URL_ENVIRONMENT_KEYS) environment[key] = localProxy;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  return Object.freeze({
    environment,
    close: (): Promise<void> => {
      if (closed) return Promise.resolve();
      closePromise ??= (async () => {
        try {
          await closeBridge!();
          closed = true;
        } catch {
          throw new Error(
            upstream.protocol === "socks5:"
              ? "SOCKS5_BRIDGE_CLOSE_FAILED"
              : "PROXY_BRIDGE_CLOSE_FAILED",
          );
        } finally {
          if (!closed) closePromise = null;
        }
      })();
      return closePromise;
    },
  });
}

function isUsableProxyPort(value: string): boolean {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65_535;
}

async function startLocallyResolvedSocks5Bridge(
  upstreamProxyUrl: string,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = new Server({
    host: "127.0.0.1",
    port: 0,
    prepareRequestFunction: async ({ request, hostname, port, isHttp }) => {
      const { address } = await lookup(hostname, { family: 4 });
      if (isHttp) {
        if (!request.url) throw new Error("TARGET_URL_REQUIRED");
        const target = new URL(request.url);
        target.hostname = address;
        request.url = target.href;
      } else {
        request.url = `${address}:${port}`;
      }
      return { upstreamProxyUrl };
    },
  });
  await server.listen();
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: async () => server.close(true),
  };
}

function prepared(environment: NodeJS.ProcessEnv): PreparedLiveProxyEnvironment {
  return Object.freeze({
    environment,
    close: async () => undefined,
  });
}

function validateLocalProxy(value: string): void {
  const proxy = new URL(value);
  if (
    proxy.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(proxy.hostname) ||
    proxy.username ||
    proxy.password ||
    !/^\d+$/.test(proxy.port) ||
    Number(proxy.port) < 1 ||
    Number(proxy.port) > 65_535 ||
    (proxy.pathname !== "" && proxy.pathname !== "/") ||
    proxy.search ||
    proxy.hash
  ) throw new Error("INVALID_LOCAL_PROXY");
}
