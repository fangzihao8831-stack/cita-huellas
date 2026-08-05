import type { Page } from "playwright";

import type { BrowserActionSequence } from "../runtime/browser-action-sequence.js";

export const PROVINCE_SCOUT_TARGET = "PROVINCE_PROCEDURE_AVAILABILITY" as const;
export const PROVINCE_SCOUT_PROCEDURE = "TOMA_DE_HUELLAS" as const;
export const PROVINCE_NAVIGATION_CATEGORIES = [
  "SAME_ORIGIN_PUBLIC_REDIRECT",
  "TSPD_BOOT",
  "FINAL_ENDPOINT",
  "OTHER",
] as const;
export type ProvinceNavigationCategory =
  (typeof PROVINCE_NAVIGATION_CATEGORIES)[number];
export const PUBLIC_PROVINCE_CODES = Object.freeze(
  Array.from({ length: 52 }, (_, index) => String(index + 1).padStart(2, "0")),
);

export const PROVINCE_SCOUT_STATUSES = [
  "SUPPORTED",
  "PROCEDURE_UNAVAILABLE",
  "PAGE_CHANGED",
  "AMBIGUOUS_PAGE",
  "INTERACTION_REQUIRED",
  "BLOCKED",
  "RATE_LIMITED",
  "ORIGIN_ERROR",
  "PROXY_TRANSPORT_ERROR",
  "NETWORK_ERROR",
] as const;

export type ProvinceScoutStatus = (typeof PROVINCE_SCOUT_STATUSES)[number];

export const PROVINCE_SCOUT_COMPLETED_STATUSES = [
  "SUPPORTED",
  "PROCEDURE_UNAVAILABLE",
] as const satisfies readonly ProvinceScoutStatus[];

export interface ProvinceDescriptor {
  name: string;
  value: string;
}

export interface PublicControlSnapshot {
  tag: string;
  type: string;
  name: string;
  text: string;
}

export interface PublicPageSnapshot {
  httpStatus: number | null;
  title: string;
  bodyText: string;
  controls: PublicControlSnapshot[];
}

export type PublicPageClassification =
  | { kind: "blocked"; reasonCode: "HTTP_BLOCKED" | "BLOCK_PAGE_MARKER" }
  | { kind: "interaction"; reasonCode: "CAPTCHA_PRESENT" | "INTERACTION_GATE_PRESENT" }
  | { kind: "procedure-unavailable"; reasonCode: "NO_PROCEDURES_FOR_PROVINCE" }
  | { kind: "procedure-list"; reasonCode: "PROCEDURE_LIST_RECOGNIZED" }
  | { kind: "province-entry"; reasonCode: "PROVINCE_ENTRY_RECOGNIZED" }
  | { kind: "http-error"; reasonCode: "HTTP_ERROR" }
  | { kind: "rate-limited"; reasonCode: "RATE_LIMITED" }
  | { kind: "origin-error"; reasonCode: "ORIGIN_ERROR" }
  | { kind: "unknown"; reasonCode: "UNRECOGNIZED_PUBLIC_PAGE" };

export interface ProvinceScoutResult {
  province: string;
  provinceCode?: string;
  status: ProvinceScoutStatus;
  reasonCode: string;
  httpStatus: number | null;
  pagePath: string;
  procedureMatches: string[];
  retryAfterMs?: number;
  navigationCategory?: ProvinceNavigationCategory;
  navigationHash?: string;
}

interface ProvinceResumeCursor {
  completedProvinceCodes: string[];
  remainingProvinceCodes: string[];
  nextProvinceCode?: string;
  retryAfterMs?: number;
}

export interface ProvinceScoutMatrix {
  schemaVersion: "1.0";
  mode: "public-read-only";
  target?: typeof PROVINCE_SCOUT_TARGET;
  procedure?: typeof PROVINCE_SCOUT_PROCEDURE;
  sourceUrl: string;
  generatedAt: string;
  stoppedEarly: boolean;
  stopReason?: ProvinceScoutStatus | "ENTRY_UNRECOGNIZED";
  entryStatus?: string;
  retryAfterMs?: number;
  resumeCursor?: ProvinceResumeCursor;
  results: ProvinceScoutResult[];
  summary: Partial<Record<ProvinceScoutStatus, number>>;
}

export type ProvinceDiscovery =
  | { kind: "ready"; provinces: ProvinceDescriptor[] }
  | { kind: "missing" }
  | { kind: "ambiguous" };

export interface OpenEntryResult {
  httpStatus: number | null;
  retryAfterMs?: number;
}

export interface InspectProvinceOptions {
  timeoutMs: number;
  settleMs: number;
  httpStatus?: number | null;
  retryAfterMs?: number;
  monotonicNow?: () => number;
  actionSequence?: BrowserActionSequence;
}

type InspectProvince = (
  page: Page,
  province: ProvinceDescriptor,
  options: InspectProvinceOptions,
) => Promise<ProvinceScoutResult>;

export interface RunProvinceScoutOptions {
  sourceUrl: string;
  delayMs?: number;
  timeoutMs?: number;
  settleMs?: number;
  now?: () => Date;
  monotonicNow?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  openEntry?: (page: Page, sourceUrl: string, timeoutMs: number) => Promise<OpenEntryResult>;
  inspect?: InspectProvince;
  skipProvinceCodes?: readonly string[];
  jitterMs?: number;
  random?: () => number;
  maxProvinces?: number;
  actionSequence?: BrowserActionSequence;
}
