import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";

export interface ProxyResponsivenessOptions {
  readonly timeoutMs?: number;
}

/**
 * Post-failure diagnostic only. It asks the configured HTTP(S) proxy itself
 * for an OPTIONS response and never contacts the appointment site.
 */
export async function proxyResponds(
  proxyUrl: string,
  options: ProxyResponsivenessOptions = {},
): Promise<boolean> {
  const proxy = parseProxyUrl(proxyUrl);
  const timeoutMs = options.timeoutMs ?? 2_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 10_000) {
    throw new Error("INVALID_PROXY_DIAGNOSTIC_TIMEOUT");
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let socket: Socket | TLSSocket;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const onConnected = () => {
      const authorization = proxy.username === ""
        ? ""
        : `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
            "utf8",
          ).toString("base64")}\r\n`;
      socket.write(
        `OPTIONS * HTTP/1.1\r\nHost: ${proxy.host}\r\n${authorization}Connection: close\r\n\r\n`,
        "ascii",
      );
    };
    socket = proxy.protocol === "https:"
      ? connectTls({
          host: proxy.hostname,
          port: proxyPort(proxy),
          servername: proxy.hostname,
          rejectUnauthorized: true,
        }, onConnected)
      : connectTcp({
          host: proxy.hostname,
          port: proxyPort(proxy),
        }, onConnected);
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("data", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("end", () => finish(false));
    socket.once("close", () => finish(false));
  });
}

function parseProxyUrl(value: string): URL {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("INVALID_PROXY_CONFIGURATION");
  }
  const proxy = new URL(value);
  if (
    !["http:", "https:"].includes(proxy.protocol) ||
    proxy.hostname === "" ||
    (proxy.pathname !== "" && proxy.pathname !== "/") ||
    proxy.search !== "" ||
    proxy.hash !== ""
  ) throw new Error("INVALID_PROXY_CONFIGURATION");
  return proxy;
}

function proxyPort(proxy: URL): number {
  if (proxy.port !== "") return Number.parseInt(proxy.port, 10);
  return proxy.protocol === "https:" ? 443 : 80;
}
