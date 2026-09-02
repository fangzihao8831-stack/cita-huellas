import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const ADSPOWER_LOCAL_API_RELATIVE_PATH = join(
  "adspower_global",
  "cwd_global",
  "source",
  "local_api",
);

export interface AdsPowerEndpointDiscoveryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly localApiPath?: string;
  readonly readText?: (path: string, encoding: "utf8") => Promise<string>;
}

/** Resolve the installed AdsPower marker file without assuming a port. */
export function resolveAdsPowerLocalApiPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const appData = env.APPDATA?.trim();
  if (!appData || /[\0\r\n]/.test(appData)) {
    throw new Error("ADSPOWER_ENDPOINT_UNAVAILABLE");
  }
  return join(appData, ADSPOWER_LOCAL_API_RELATIVE_PATH);
}

/**
 * Read the current endpoint on every call. AdsPower can change its local API
 * port when it restarts, so the port must never be compiled into the client.
 */
export async function discoverAdsPowerEndpoint(
  options: AdsPowerEndpointDiscoveryOptions = {},
): Promise<string> {
  const path = options.localApiPath ?? resolveAdsPowerLocalApiPath(options.env);
  let source: string;
  try {
    source = await (options.readText ?? readFile)(path, "utf8");
  } catch {
    throw new Error("ADSPOWER_ENDPOINT_UNAVAILABLE");
  }
  try {
    return validateAdsPowerEndpoint(source);
  } catch {
    throw new Error("ADSPOWER_ENDPOINT_INVALID");
  }
}

/** Validate and normalize the URL stored in AdsPower's local_api file. */
export function validateAdsPowerEndpoint(value: string): string {
  if (typeof value !== "string") {
    throw new Error("ADSPOWER_ENDPOINT_INVALID");
  }
  const source = value.trim();
  if (source === "" || /[\0\r\n]/.test(source)) {
    throw new Error("ADSPOWER_ENDPOINT_INVALID");
  }
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new Error("ADSPOWER_ENDPOINT_INVALID");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("ADSPOWER_ENDPOINT_INVALID");
  }
  return url.href.replace(/\/+$/, "");
}
