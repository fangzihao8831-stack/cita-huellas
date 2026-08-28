export interface AutoFicationsConfig {
  readonly username: string;
  readonly apiKey: string;
  readonly country: string;
  readonly website: string;
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly minimumBalance: number;
}

export interface UnifiedAutoFicationsCredentials {
  readonly username: string;
  readonly apiKey: string;
}

export function autoFicationsConfigFromUnifiedSettings(
  credentials: UnifiedAutoFicationsCredentials,
): AutoFicationsConfig | null {
  const username = credentials.username.trim();
  const apiKey = credentials.apiKey.trim();
  if (username === "" && apiKey === "") return null;
  if (username === "" || apiKey === "") {
    throw new Error("INVALID_UNIFIED_SETTINGS:autoVerification credentials");
  }
  return Object.freeze({
    username,
    apiKey,
    country: "ES",
    website: "4146",
    pollIntervalMs: 20_000,
    timeoutMs: 180_000,
    minimumBalance: 2,
  });
}

export function autoFicationsConfigForProvince(
  province: string,
  config: AutoFicationsConfig | null,
): AutoFicationsConfig | null {
  if (resolveProvinceAlias(province) !== "BARCELONA") return null;
  return config;
}

export function loadAutoFicationsConfig(
  environment: NodeJS.ProcessEnv = process.env,
): AutoFicationsConfig | null {
  const username = optionalValue(environment, "AUTOFICATIONS_USERNAME");
  const apiKey = optionalValue(environment, "AUTOFICATIONS_API_KEY");
  if (username === undefined && apiKey === undefined) return null;
  if (username === undefined) throw new Error("AUTOFICATIONS_USERNAME_REQUIRED");
  if (apiKey === undefined) throw new Error("AUTOFICATIONS_API_KEY_REQUIRED");

  return {
    username,
    apiKey,
    country: identifierValue(environment, "AUTOFICATIONS_COUNTRY", "ES"),
    website: identifierValue(environment, "AUTOFICATIONS_WEBSITE_ID", "4146"),
    pollIntervalMs: integerValue(
      environment,
      "AUTOFICATIONS_POLL_SECONDS",
      20,
      20,
      300,
    ) * 1_000,
    timeoutMs: integerValue(
      environment,
      "AUTOFICATIONS_TIMEOUT_SECONDS",
      180,
      20,
      900,
    ) * 1_000,
    minimumBalance: 2,
  };
}

export function loadBarcelonaAutoFicationsConfig(
  province: string,
  environment: NodeJS.ProcessEnv = process.env,
): AutoFicationsConfig | null {
  if (resolveProvinceAlias(province) !== "BARCELONA") return null;
  const config = loadAutoFicationsConfig(environment);
  if (config === null) throw new Error("AUTOFICATIONS_CONFIG_REQUIRED");
  return config;
}

function optionalValue(
  environment: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const value = environment[name];
  if (value === undefined || value.trim() === "") return undefined;
  return value.trim();
}

function identifierValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
): string {
  const value = optionalValue(environment, name) ?? fallback;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`INVALID_${name}`);
  return value;
}

function integerValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = optionalValue(environment, name);
  if (raw === undefined) return fallback;
  if (!/^(?:0|[1-9]\d*)$/.test(raw)) throw new Error(`INVALID_${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`INVALID_${name}`);
  }
  return value;
}
import { resolveProvinceAlias } from "../config/province-profiles.js";
