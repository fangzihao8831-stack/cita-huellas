import type { AdsPowerApiOperation } from "./adspower-errors.js";

/** The proxy values accepted by AdsPower's V2 user_proxy_config field. */
export type AdsPowerProxyProtocol = "http" | "https" | "socks5";

export interface AdsPowerProxyDescriptor {
  readonly protocol: AdsPowerProxyProtocol;
  readonly host: string;
  readonly port: number;
  readonly username: string | null;
  readonly password: string | null;
}

export interface AdsPowerNoProxyConfig {
  readonly proxy_soft: "no_proxy";
}

export interface AdsPowerRemoteProxyConfig {
  readonly proxy_soft: "other";
  readonly proxy_type: AdsPowerProxyProtocol;
  readonly proxy_host: string;
  readonly proxy_port: string;
  readonly proxy_user: string;
  readonly proxy_password: string;
}

export interface AdsPowerNamedProxyConfig {
  readonly proxy_soft: string;
}

export type AdsPowerUserProxyConfig =
  | AdsPowerNoProxyConfig
  | AdsPowerRemoteProxyConfig
  | AdsPowerNamedProxyConfig;

export type AdsPowerProxyInput =
  | AdsPowerProxyDescriptor
  | string
  | null
  | undefined;

/** Desktop operating systems supported by AdsPower's random UA selector. */
export type AdsPowerBrowserSystem = "windows" | "macos" | "linux";

export interface AdsPowerProfile {
  readonly profileId: string;
  readonly profileNo: string;
  readonly name: string;
  readonly remark: string;
  readonly groupId: string;
  readonly createdTime?: number;
  readonly lastOpenTime?: number;
  readonly userProxyConfig: AdsPowerUserProxyConfig;
}

export interface AdsPowerProfilePage {
  readonly profiles: readonly AdsPowerProfile[];
  readonly page: number;
  readonly limit: number;
  readonly total?: number;
  readonly hasMore: boolean;
}

export interface AdsPowerCreatedProfile {
  readonly profileId: string;
  readonly profileNo: string;
}

export interface AdsPowerStartResult {
  readonly profileId: string;
  readonly cdpUrl: string;
  readonly debugPort?: string;
}

export type AdsPowerProfileStatusValue = "ACTIVE" | "INACTIVE";

export interface AdsPowerProfileStatus {
  readonly profileId: string;
  readonly status: AdsPowerProfileStatusValue;
  readonly cdpUrl?: string;
  readonly debugPort?: string;
}

export interface AdsPowerCreateProfileInput {
  readonly proxy?: AdsPowerProxyInput;
  readonly fingerprintConfig?: Readonly<Record<string, unknown>>;
  /** Desktop systems eligible for a newly-generated random fingerprint. */
  readonly browserSystems?: readonly AdsPowerBrowserSystem[];
  /** Optional non-secret ownership marker. One is generated when omitted. */
  readonly marker?: string;
}

export interface AdsPowerListProfilesOptions {
  readonly profileIds?: readonly string[];
  readonly profileNos?: readonly string[];
  readonly page?: number;
  readonly limit?: number;
}

export interface AdsPowerStartOptions {
  readonly headless?: boolean;
  readonly cdpMask?: boolean;
  readonly deleteCache?: boolean;
  readonly launchArgs?: readonly string[];
}

export interface AdsPowerApiClientOptions {
  /** Explicit endpoint is useful for tests; production discovers local_api. */
  readonly endpoint?: string;
  readonly endpointFile?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxRateLimitRetries?: number;
  readonly retryDelayMs?: number;
  /** Test injection; production uses a real timer. */
  readonly delay?: (milliseconds: number) => Promise<void>;
  /** Production spacing between the start of two list requests. */
  readonly listIntervalMs?: number;
  /** Test injection for deterministic ownership markers. */
  readonly marker?: () => string;
  /** Test injection for deterministic list-spacing assertions. */
  readonly now?: () => number;
  /** Optional request scheduler; production defaults to the process scheduler. */
  readonly scheduler?: AdsPowerRequestScheduler;
}

/** Coordinates Local API requests shared by production AdsPower consumers. */
export interface AdsPowerRequestScheduler {
  schedule<T>(
    operation: AdsPowerApiOperation,
    listIntervalMs: number,
    now: () => number,
    delay: (milliseconds: number) => Promise<void>,
    task: () => Promise<T>,
  ): Promise<T>;
}

export interface AdsPowerListProfilesRequest {
  readonly profile_id?: readonly string[];
  readonly profile_no?: readonly string[];
  readonly page: number;
  readonly limit: number;
}

export interface AdsPowerCreateProfileRequest {
  readonly group_id: "0";
  readonly remark: string;
  readonly user_proxy_config: AdsPowerUserProxyConfig;
  readonly fingerprint_config: Readonly<Record<string, unknown>>;
}

export interface AdsPowerUpdateProfileRequest {
  readonly profile_id: string;
  readonly user_proxy_config: AdsPowerUserProxyConfig;
}

export interface AdsPowerStartProfileRequest {
  readonly profile_id: string;
  readonly last_opened_tabs: "0";
  readonly proxy_detection: "0";
  readonly headless?: "0" | "1";
  readonly cdp_mask?: "0" | "1";
  readonly delete_cache?: "0" | "1";
  readonly launch_args?: readonly string[];
}
