import { readFile } from "node:fs/promises";

import { scanText } from "../privacy/sensitive-scanner.js";
import { canonicalPublicProvince, sanitizeMatrix } from "./reporter.js";
import {
  PROVINCE_SCOUT_PROCEDURE,
  PROVINCE_NAVIGATION_CATEGORIES,
  PROVINCE_SCOUT_COMPLETED_STATUSES,
  PROVINCE_SCOUT_STATUSES,
  PROVINCE_SCOUT_TARGET,
  PUBLIC_PROVINCE_CODES,
  type ProvinceScoutMatrix,
  type ProvinceScoutResult,
  type ProvinceScoutStatus,
  type ProvinceNavigationCategory,
} from "./types.js";

const STATUS_SET = new Set<string>(PROVINCE_SCOUT_STATUSES);
const NAVIGATION_CATEGORY_SET = new Set<string>(PROVINCE_NAVIGATION_CATEGORIES);
const COMPLETED_STATUSES = new Set<ProvinceScoutStatus>(
  PROVINCE_SCOUT_COMPLETED_STATUSES,
);
const ROOT_KEYS = new Set([
  "schemaVersion", "mode", "target", "procedure", "sourceUrl", "generatedAt",
  "stoppedEarly", "stopReason", "entryStatus", "retryAfterMs", "resumeCursor",
  "results", "summary",
]);
const RESULT_KEYS = new Set([
  "province", "provinceCode", "status", "reasonCode", "httpStatus", "pagePath",
  "procedureMatches", "retryAfterMs", "navigationCategory", "navigationHash",
]);

export interface ProvinceResumeState {
  matrix: ProvinceScoutMatrix;
  skipProvinceCodes: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key));
}

function sourceIdentity(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function validRetryAfter(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 &&
    value <= 7 * 24 * 60 * 60 * 1_000;
}

function parsedResult(value: unknown): ProvinceScoutResult | null {
  if (!isRecord(value) || !hasOnlyKeys(value, RESULT_KEYS)) return null;
  if (
    typeof value.province !== "string" ||
    typeof value.status !== "string" ||
    !STATUS_SET.has(value.status) ||
    typeof value.reasonCode !== "string" ||
    !/^[A-Z][A-Z0-9_]{0,79}$/.test(value.reasonCode) ||
    !(value.httpStatus === null || (
      typeof value.httpStatus === "number" &&
      Number.isInteger(value.httpStatus) &&
      value.httpStatus >= 100 &&
      value.httpStatus <= 599
    )) ||
    typeof value.pagePath !== "string" ||
    !Array.isArray(value.procedureMatches) ||
    !value.procedureMatches.every((item) => typeof item === "string") ||
    (value.retryAfterMs !== undefined && !validRetryAfter(value.retryAfterMs)) ||
    ((value.navigationCategory === undefined) !== (value.navigationHash === undefined)) ||
    (value.navigationCategory !== undefined && (
      typeof value.navigationCategory !== "string" ||
      !NAVIGATION_CATEGORY_SET.has(value.navigationCategory) ||
      typeof value.navigationHash !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(value.navigationHash)
    ))
  ) {
    return null;
  }

  const province = canonicalPublicProvince(value.province);
  if (province.code === undefined) return null;
  if (value.provinceCode !== undefined && value.provinceCode !== province.code) return null;
  return {
    province: province.name,
    provinceCode: province.code,
    status: value.status as ProvinceScoutStatus,
    reasonCode: value.reasonCode,
    httpStatus: value.httpStatus,
    pagePath: value.pagePath,
    procedureMatches: value.procedureMatches,
    ...(value.retryAfterMs === undefined ? {} : { retryAfterMs: value.retryAfterMs }),
    ...(value.navigationCategory === undefined
      ? {}
      : {
          navigationCategory: value.navigationCategory as ProvinceNavigationCategory,
          navigationHash: value.navigationHash as string,
        }),
  };
}

function completedProvinceCodes(results: readonly ProvinceScoutResult[]): string[] {
  return results.flatMap((item) =>
    item.provinceCode !== undefined && COMPLETED_STATUSES.has(item.status)
      ? [item.provinceCode]
      : [],
  );
}

export async function loadProvinceResumeReport(
  path: string,
  expectedSourceUrl: string,
): Promise<ProvinceResumeState> {
  let rawText: string;
  let raw: unknown;
  try {
    rawText = await readFile(path, "utf8");
    raw = JSON.parse(rawText) as unknown;
  } catch {
    throw new Error("INVALID_RESUME_REPORT");
  }
  if (scanText(rawText, "resume-report").length > 0 || !isRecord(raw) ||
      !hasOnlyKeys(raw, ROOT_KEYS)) {
    throw new Error("INVALID_RESUME_REPORT");
  }
  if (raw.schemaVersion !== "1.0" || raw.mode !== "public-read-only") {
    throw new Error("INVALID_RESUME_REPORT");
  }
  if (raw.target !== undefined && raw.target !== PROVINCE_SCOUT_TARGET) {
    throw new Error("RESUME_TARGET_MISMATCH");
  }
  if (raw.procedure !== undefined && raw.procedure !== PROVINCE_SCOUT_PROCEDURE) {
    throw new Error("RESUME_PROCEDURE_MISMATCH");
  }
  const actualSource = sourceIdentity(raw.sourceUrl);
  const expectedSource = sourceIdentity(expectedSourceUrl);
  if (actualSource === null || expectedSource === null || actualSource !== expectedSource) {
    throw new Error("RESUME_SOURCE_MISMATCH");
  }
  if (!validTimestamp(raw.generatedAt) || typeof raw.stoppedEarly !== "boolean" ||
      !Array.isArray(raw.results) || !isRecord(raw.summary)) {
    throw new Error("INVALID_RESUME_REPORT");
  }

  const seen = new Set<string>();
  const results: ProvinceScoutResult[] = [];
  for (const value of raw.results) {
    const item = parsedResult(value);
    if (item?.provinceCode === undefined || seen.has(item.provinceCode)) continue;
    seen.add(item.provinceCode);
    results.push(item);
  }

  const stopReason = typeof raw.stopReason === "string" &&
    (raw.stopReason === "ENTRY_UNRECOGNIZED" || STATUS_SET.has(raw.stopReason))
    ? raw.stopReason as NonNullable<ProvinceScoutMatrix["stopReason"]>
    : undefined;
  const derivedCompletedCodes = [...new Set(completedProvinceCodes(results))];
  const derivedCompletedSet = new Set(derivedCompletedCodes);
  const derivedRemainingCodes = PUBLIC_PROVINCE_CODES.filter(
    (code) => !derivedCompletedSet.has(code),
  );
  const resumeRetryAfterMs = isRecord(raw.resumeCursor) &&
    validRetryAfter(raw.resumeCursor.retryAfterMs)
    ? raw.resumeCursor.retryAfterMs
    : validRetryAfter(raw.retryAfterMs)
      ? raw.retryAfterMs
      : undefined;

  const candidate: ProvinceScoutMatrix = {
    schemaVersion: "1.0",
    mode: "public-read-only",
    target: PROVINCE_SCOUT_TARGET,
    procedure: PROVINCE_SCOUT_PROCEDURE,
    sourceUrl: actualSource,
    generatedAt: raw.generatedAt,
    stoppedEarly: raw.stoppedEarly,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(typeof raw.entryStatus === "string" ? { entryStatus: raw.entryStatus } : {}),
    ...(validRetryAfter(raw.retryAfterMs) ? { retryAfterMs: raw.retryAfterMs } : {}),
    resumeCursor: {
      completedProvinceCodes: derivedCompletedCodes,
      remainingProvinceCodes: derivedRemainingCodes,
      ...(derivedRemainingCodes[0] === undefined
        ? {}
        : { nextProvinceCode: derivedRemainingCodes[0] }),
      ...(resumeRetryAfterMs === undefined ? {} : { retryAfterMs: resumeRetryAfterMs }),
    },
    results,
    summary: {},
  };
  const matrix = sanitizeMatrix(candidate);
  return {
    matrix,
    skipProvinceCodes: [...new Set(completedProvinceCodes(matrix.results))],
  };
}

function summarize(results: readonly ProvinceScoutResult[]): ProvinceScoutMatrix["summary"] {
  const summary: ProvinceScoutMatrix["summary"] = {};
  for (const item of results) summary[item.status] = (summary[item.status] ?? 0) + 1;
  return summary;
}

export function mergeProvinceScoutMatrices(
  previous: ProvinceScoutMatrix,
  current: ProvinceScoutMatrix,
): ProvinceScoutMatrix {
  if (sourceIdentity(previous.sourceUrl) !== sourceIdentity(current.sourceUrl)) {
    throw new Error("RESUME_SOURCE_MISMATCH");
  }
  const safePrevious = sanitizeMatrix(previous);
  const safeCurrent = sanitizeMatrix(current);
  const byCode = new Map<string, ProvinceScoutResult>();
  for (const item of [...safePrevious.results, ...safeCurrent.results]) {
    if (item.provinceCode !== undefined) byCode.set(item.provinceCode, item);
  }
  const results = [...byCode.values()].sort((left, right) =>
    Number(left.provinceCode) - Number(right.provinceCode),
  );

  const cursorOrder = [...new Set([
    ...(safeCurrent.resumeCursor?.completedProvinceCodes ?? []),
    ...(safeCurrent.resumeCursor?.remainingProvinceCodes ?? []),
    ...(safePrevious.resumeCursor?.completedProvinceCodes ?? []),
    ...(safePrevious.resumeCursor?.remainingProvinceCodes ?? []),
    ...results.flatMap((item) => item.provinceCode === undefined ? [] : [item.provinceCode]),
  ])];
  const completedSet = new Set([
    ...(safeCurrent.resumeCursor?.completedProvinceCodes ?? []),
    ...completedProvinceCodes(results),
  ]);
  const completedCodes = cursorOrder.filter((code) => completedSet.has(code));
  const remainingCodes = cursorOrder.filter((code) => !completedSet.has(code));
  const nextCode = remainingCodes[0];
  const retryAfterMs = safeCurrent.retryAfterMs ?? safeCurrent.resumeCursor?.retryAfterMs;

  return {
    schemaVersion: "1.0",
    mode: "public-read-only",
    target: PROVINCE_SCOUT_TARGET,
    procedure: PROVINCE_SCOUT_PROCEDURE,
    sourceUrl: safeCurrent.sourceUrl,
    generatedAt: safeCurrent.generatedAt,
    stoppedEarly: safeCurrent.stoppedEarly,
    ...(safeCurrent.stopReason === undefined ? {} : { stopReason: safeCurrent.stopReason }),
    ...(safeCurrent.entryStatus === undefined ? {} : { entryStatus: safeCurrent.entryStatus }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    resumeCursor: {
      completedProvinceCodes: completedCodes,
      remainingProvinceCodes: remainingCodes,
      ...(nextCode === undefined ? {} : { nextProvinceCode: nextCode }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    },
    results,
    summary: summarize(results),
  };
}
