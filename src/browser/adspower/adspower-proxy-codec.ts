import type {
  AdsPowerProxyDescriptor,
  AdsPowerProxyInput,
  AdsPowerUserProxyConfig,
} from "./adspower-types.js";

export function parseAdsPowerProxyUrl(value: string): AdsPowerProxyDescriptor {
  if (typeof value !== "string" || /[\0\r\n]/.test(value)) {
    throw new Error("ADSPOWER_PROXY_INVALID");
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("ADSPOWER_PROXY_INVALID");
  }
  const protocol = url.protocol.slice(0, -1);
  if (!isProxyProtocol(protocol) || !url.hostname || !isUsablePort(url.port, protocol)) {
    throw new Error("ADSPOWER_PROXY_INVALID");
  }
  if (
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search !== "" ||
    url.hash !== ""
  ) throw new Error("ADSPOWER_PROXY_INVALID");
  try {
    // URL exposes escaped credentials; decode them exactly once here. The
    // resulting values are copied into the request body only by the client.
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if ((username === "") !== (password === "") || /[\0\r\n]/.test(username) ||
      /[\0\r\n]/.test(password)) {
      throw new Error("invalid credentials");
    }
    return {
      protocol,
      host: url.hostname.startsWith("[") && url.hostname.endsWith("]")
        ? url.hostname.slice(1, -1)
        : url.hostname,
      port: url.port === "" ? defaultProxyPort(protocol) : Number(url.port),
      username: username === "" ? null : username,
      password: password === "" ? null : password,
    };
  } catch {
    throw new Error("ADSPOWER_PROXY_INVALID");
  }
}

export function toAdsPowerUserProxyConfig(
  input: AdsPowerProxyInput,
): AdsPowerUserProxyConfig {
  if (input === undefined || input === null) return { proxy_soft: "no_proxy" };
  const descriptor = typeof input === "string" ? parseAdsPowerProxyUrl(input) : input;
  if (!isProxyDescriptor(descriptor)) throw new Error("ADSPOWER_PROXY_INVALID");
  if (
    !isProxyProtocol(descriptor.protocol) ||
    !descriptor.host ||
    /[\0\r\n]/.test(descriptor.host) ||
    !Number.isSafeInteger(descriptor.port) ||
    descriptor.port < 1 ||
    descriptor.port > 65_535 ||
    (descriptor.username === null) !== (descriptor.password === null) ||
    (descriptor.username !== null && /[\0\r\n]/.test(descriptor.username)) ||
    (descriptor.password !== null && /[\0\r\n]/.test(descriptor.password))
  ) throw new Error("ADSPOWER_PROXY_INVALID");
  return {
    proxy_soft: "other",
    proxy_type: descriptor.protocol,
    proxy_host: descriptor.host,
    proxy_port: String(descriptor.port),
    proxy_user: descriptor.username ?? "",
    proxy_password: descriptor.password ?? "",
  };
}

function isProxyDescriptor(value: unknown): value is AdsPowerProxyDescriptor {
  return isRecord(value) &&
    typeof value.protocol === "string" &&
    typeof value.host === "string" &&
    typeof value.port === "number" &&
    (value.username === null || typeof value.username === "string") &&
    (value.password === null || typeof value.password === "string");
}

function isProxyProtocol(value: unknown): value is "http" | "https" | "socks5" {
  return value === "http" || value === "https" || value === "socks5";
}

function isUsablePort(value: string, protocol: string): boolean {
  if (value === "") return protocol === "http" || protocol === "https" || protocol === "socks5";
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65_535;
}

function defaultProxyPort(protocol: string): number {
  return protocol === "http" ? 80 : protocol === "https" ? 443 : 1080;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
