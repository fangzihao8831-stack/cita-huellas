import { isIP } from "node:net";

export type ExitAddressObserver<Route> = (
  route: Route,
  signal: AbortSignal,
) => Promise<string>;

export interface ExitIpResolutionOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMilliseconds?: number;
}

export interface ExitIpSampleResolution {
  /** The only address observed by every sample. */
  readonly address: string;
  /** Canonical public addresses, in the order they were observed. */
  readonly samples: readonly string[];
  readonly stable: true;
}

export interface ExitIpSamplingOptions extends ExitIpResolutionOptions {
  /** Number of sequential observations; production uses the default of three. */
  readonly sampleCount?: number;
}

export interface RoutedHttpsResponse {
  readonly status: number;
  readonly body: string;
}

export type RoutedHttpsRequest<Route> = (
  route: Route,
  url: string,
  options: {
    readonly signal: AbortSignal;
    readonly maxResponseBytes: number;
  },
) => Promise<RoutedHttpsResponse>;

export interface DefaultExitIpObserverOptions {
  readonly maxResponseBytes?: number;
}

const CLOUDFLARE_TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";

export async function resolveExitIdentity<Route>(
  route: Route,
  observer: ExitAddressObserver<Route>,
  options: ExitIpResolutionOptions = {},
): Promise<{ readonly address: string }> {
  const timeoutMilliseconds = options.timeoutMilliseconds ?? 15_000;
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds < 1 ||
    timeoutMilliseconds > 60_000) {
    throw new Error("INVALID_EXIT_IP_OBSERVATION_TIMEOUT");
  }
  const controller = new AbortController();
  const abortFromCaller = (): void => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMilliseconds);
  try {
    if (controller.signal.aborted) throw new Error("observation aborted");
    const address = await Promise.race([
      observer(route, controller.signal),
      rejectWhenAborted(controller.signal),
    ]);
    if (typeof address !== "string") throw new Error("invalid observation");
    const canonical = canonicalizePublicIpAddress(address);
    return Object.freeze({ address: canonical });
  } catch (error) {
    if (error instanceof Error && error.message === "EXIT_IP_NOT_PUBLIC") throw error;
    throw new Error("EXIT_IP_OBSERVATION_FAILED");
  } finally {
    controller.abort();
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}

/**
 * Resolve an exit address repeatedly through one supplied transport.  The
 * caller decides what "one transport" means (for example one AdsPower
 * BrowserContext); this helper deliberately does not run samples in
 * parallel, because parallel proxy connections may hide rotation.
 */
export async function resolveExitIdentitySamples<Route>(
  route: Route,
  observer: ExitAddressObserver<Route>,
  options: ExitIpSamplingOptions = {},
): Promise<ExitIpSampleResolution> {
  const sampleCount = options.sampleCount ?? 3;
  if (!Number.isSafeInteger(sampleCount) || sampleCount < 3 || sampleCount > 5) {
    throw new Error("INVALID_EXIT_IP_SAMPLE_COUNT");
  }
  const samples: string[] = [];
  for (let index = 0; index < sampleCount; index += 1) {
    const { address } = await resolveExitIdentity(route, observer, options);
    samples.push(address);
  }
  if (new Set(samples).size !== 1) throw new Error("EXIT_IP_UNSTABLE");
  return Object.freeze({
    address: samples[0]!,
    samples: Object.freeze(samples),
    stable: true as const,
  });
}

export function createCloudflareExitIpObserver<Route>(
  request: RoutedHttpsRequest<Route>,
  options: DefaultExitIpObserverOptions = {},
): ExitAddressObserver<Route> {
  const maxResponseBytes = options.maxResponseBytes ?? 65_536;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 ||
    maxResponseBytes > 1_048_576) {
    throw new Error("INVALID_EXIT_IP_RESPONSE_BUDGET");
  }
  return async (route: Route, signal: AbortSignal): Promise<string> => {
    const response = await request(route, CLOUDFLARE_TRACE_URL, {
      signal,
      maxResponseBytes,
    });
    requireSuccessfulResponse(response, maxResponseBytes);
    const fields = new Map(response.body
      .split(/\r?\n/)
      .map((line) => line.split("=", 2) as [string, string])
      .filter(([key, value]) => Boolean(key && value)));
    const address = fields.get("ip");
    if (!address) throw new Error("INVALID_EXIT_IP_RESPONSE");
    return address;
  };
}


export function canonicalizeIpAddress(value: string): string {
  const trimmed = value.trim();
  const ipv4 = canonicalizeIpv4(trimmed);
  if (ipv4 !== null) return ipv4;
  if (isIP(trimmed) !== 6) throw new Error("INVALID_EXIT_IP_ADDRESS");

  const hostname = new URL(`http://[${trimmed}]/`).hostname;
  const canonical = hostname.slice(1, -1).toLowerCase();
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(canonical);
  if (mapped) {
    const high = Number.parseInt(mapped[1]!, 16);
    const low = Number.parseInt(mapped[2]!, 16);
    return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
  }
  return canonical;
}

export function canonicalizePublicIpAddress(value: string): string {
  const canonical = canonicalizeIpAddress(value);
  if (!isPublicIpAddress(canonical)) throw new Error("EXIT_IP_NOT_PUBLIC");
  return canonical;
}

function canonicalizeIpv4(value: string): string | null {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return null;
  }
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return octets.join(".");
}

function isPublicIpAddress(address: string): boolean {
  if (isIP(address) === 4) return isPublicIpv4(address);
  if (isIP(address) !== 6) return false;
  const words = expandIpv6(address);
  const first = words[0]!;
  if (!matchesIpv6Prefix(words, expandIpv6("2000::"), 3) ||
    words.every((word) => word === 0) ||
    words.slice(0, 7).every((word) => word === 0) && words[7] === 1 ||
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 ||
    (first & 0xff00) === 0xff00 ||
    IANA_SPECIAL_IPV6_PREFIXES.some(([prefix, length]) =>
      matchesIpv6Prefix(words, expandIpv6(prefix), length))) {
    return false;
  }
  return true;
}

function isPublicIpv4(address: string): boolean {
  const [a, b, c] = address.split(".").map(Number) as [number, number, number];
  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function expandIpv6(address: string): readonly number[] {
  const [left = "", right = ""] = address.split("::", 2);
  const leftWords = left ? left.split(":").map((word) => Number.parseInt(word, 16)) : [];
  const rightWords = right ? right.split(":").map((word) => Number.parseInt(word, 16)) : [];
  return [...leftWords, ...Array(8 - leftWords.length - rightWords.length).fill(0), ...rightWords];
}

// IANA IPv6 Special-Purpose Address Registry reviewed 2026-08-25. Unknown
// space is denied by the 2000::/3 global-unicast allowlist above; this list
// removes special sub-ranges from that allowlist conservatively.
const IANA_SPECIAL_IPV6_PREFIXES = [
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["100:0:0:1::", 64],
  ["2001::", 23],
  ["2001:1::1", 128],
  ["2001:1::2", 128],
  ["2001:1::3", 128],
  ["2001:2::", 48],
  ["2001:3::", 32],
  ["2001:4:112::", 48],
  ["2001:10::", 28],
  ["2001:20::", 28],
  ["2001:30::", 28],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
  ["5f00::", 16],
] as const;

function matchesIpv6Prefix(
  address: readonly number[],
  prefix: readonly number[],
  prefixLength: number,
): boolean {
  const wholeWords = Math.floor(prefixLength / 16);
  for (let index = 0; index < wholeWords; index += 1) {
    if (address[index] !== prefix[index]) return false;
  }
  const remainingBits = prefixLength % 16;
  if (remainingBits === 0) return true;
  const mask = (0xffff << (16 - remainingBits)) & 0xffff;
  return (address[wholeWords]! & mask) === (prefix[wholeWords]! & mask);
}

function requireSuccessfulResponse(
  response: RoutedHttpsResponse,
  maxResponseBytes: number,
): void {
  if (!Number.isSafeInteger(response.status) || response.status < 200 ||
    response.status >= 300 || typeof response.body !== "string" ||
    Buffer.byteLength(response.body, "utf8") > maxResponseBytes) {
    throw new Error("INVALID_EXIT_IP_RESPONSE");
  }
}

function rejectWhenAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("observation aborted"));
      return;
    }
    signal.addEventListener(
      "abort",
      () => reject(new Error("observation aborted")),
      { once: true },
    );
  });
}
