import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { redactText, scanText } from "../privacy/sensitive-scanner.js";
import type {
  ProvinceNavigationCategory,
  ProvinceScoutMatrix,
  ProvinceScoutResult,
} from "./types.js";
import {
  PROVINCE_NAVIGATION_CATEGORIES,
  PROVINCE_SCOUT_STATUSES,
} from "./types.js";
import { PROVINCE_SCOUT_PROCEDURE, PROVINCE_SCOUT_TARGET } from "./types.js";

const PUBLIC_PATH_SEGMENT = /^(?:icpplus(?:tie)?b?|index(?:\.html)?|citar)$/i;
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const SCOUT_STATUS_SET = new Set<string>(PROVINCE_SCOUT_STATUSES);
const NAVIGATION_CATEGORY_SET = new Set<string>(PROVINCE_NAVIGATION_CATEGORIES);

const CANONICAL_PROVINCES = [
  "Araba/Álava", "Albacete", "Alicante/Alacant", "Almería", "Ávila",
  "Badajoz", "Illes Balears", "Barcelona", "Burgos", "Cáceres", "Cádiz",
  "Castellón/Castelló", "Ciudad Real", "Córdoba", "A Coruña", "Cuenca",
  "Girona", "Granada", "Guadalajara", "Gipuzkoa", "Huelva", "Huesca",
  "Jaén", "León", "Lleida", "La Rioja", "Lugo", "Madrid", "Málaga",
  "Murcia", "Navarra", "Ourense", "Asturias", "Palencia", "Las Palmas",
  "Pontevedra", "Salamanca", "Santa Cruz de Tenerife", "Cantabria", "Segovia",
  "Sevilla", "Soria", "Tarragona", "Teruel", "Toledo", "Valencia/València",
  "Valladolid", "Bizkaia", "Zamora", "Zaragoza", "Ceuta", "Melilla",
] as const;

const PROVINCE_ALIASES: Readonly<Record<string, string>> = {
  alava: "Araba/Álava",
  araba: "Araba/Álava",
  "araba alava": "Araba/Álava",
  alicante: "Alicante/Alacant",
  alacant: "Alicante/Alacant",
  baleares: "Illes Balears",
  castellon: "Castellón/Castelló",
  castello: "Castellón/Castelló",
  coruna: "A Coruña",
  "la coruna": "A Coruña",
  gerona: "Girona",
  guipuzcoa: "Gipuzkoa",
  lerida: "Lleida",
  orense: "Ourense",
  rioja: "La Rioja",
  "s cruz tenerife": "Santa Cruz de Tenerife",
  valencia: "Valencia/València",
  vizcaya: "Bizkaia",
};

function normalizedPublicName(value: string): string {
  return value
    .replace(BIDI_CONTROLS, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim();
}

const provinceByNormalizedName = new Map<string, { name: string; code: string }>();
for (const [index, name] of CANONICAL_PROVINCES.entries()) {
  provinceByNormalizedName.set(normalizedPublicName(name), {
    name,
    code: String(index + 1).padStart(2, "0"),
  });
}
for (const [alias, name] of Object.entries(PROVINCE_ALIASES)) {
  const canonical = provinceByNormalizedName.get(normalizedPublicName(name));
  if (canonical) provinceByNormalizedName.set(alias, canonical);
}

export function canonicalPublicProvince(value: string): { name: string; code?: string } {
  return provinceByNormalizedName.get(normalizedPublicName(value)) ?? {
    name: "UNRECOGNIZED_PUBLIC_PROVINCE",
  };
}

function cleanText(value: string, maximumLength: number): string {
  return redactText(value.replace(BIDI_CONTROLS, ""))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maximumLength);
}

function safeReasonCode(value: string): string {
  const clean = cleanText(value, 80);
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(clean) ? clean : "REDACTED_REASON";
}

function semanticProcedure(value: string): string {
  const normalized = normalizedPublicName(value);
  if (normalized.includes("toma de huellas")) return "TOMA_DE_HUELLAS";
  return `sha256:${createHash("sha256").update(normalized).digest("hex")}`;
}

function safeMilliseconds(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.trunc(value), 7 * 24 * 60 * 60 * 1_000);
}

function isPublicProvinceCode(value: unknown): value is string {
  return typeof value === "string" && /^(?:0[1-9]|[1-4][0-9]|5[0-2])$/.test(value);
}

function publicUrlWithoutSecrets(raw: string): string {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return `${url.origin}${pathWithoutSecrets(url.pathname)}`;
  } catch {
    return "";
  }
}

function pathWithoutSecrets(raw: string): string {
  try {
    const url = new URL(raw, "https://report.invalid");
    if (!url.pathname.startsWith("/")) return "";
    return url.pathname.split("/").map((segment) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment).replace(BIDI_CONTROLS, "");
      } catch {
        return "[redacted]";
      }
      if (!decoded) return "";
      return PUBLIC_PATH_SEGMENT.test(decoded) ? segment : "[redacted]";
    }).join("/");
  } catch {
    return "";
  }
}

function sanitizeResult(item: ProvinceScoutResult): ProvinceScoutResult {
  const province = canonicalPublicProvince(item.province);
  const retryAfterMs = safeMilliseconds(item.retryAfterMs);
  const navigationCategory = typeof item.navigationCategory === "string" &&
      NAVIGATION_CATEGORY_SET.has(item.navigationCategory)
    ? item.navigationCategory as ProvinceNavigationCategory
    : undefined;
  const navigationHash = typeof item.navigationHash === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(item.navigationHash)
    ? item.navigationHash
    : undefined;
  const hasNavigationDiagnostic = navigationCategory !== undefined && navigationHash !== undefined;
  return {
    province: province.name,
    ...(province.code === undefined ? {} : { provinceCode: province.code }),
    status: SCOUT_STATUS_SET.has(item.status) ? item.status : "PAGE_CHANGED",
    reasonCode: safeReasonCode(item.reasonCode),
    httpStatus: item.httpStatus,
    pagePath: pathWithoutSecrets(item.pagePath),
    procedureMatches: [...new Set(item.procedureMatches.map(semanticProcedure))].slice(0, 10),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(hasNavigationDiagnostic
      ? { navigationCategory, navigationHash }
      : {}),
  };
}

export function sanitizeMatrix(matrix: ProvinceScoutMatrix): ProvinceScoutMatrix {
  const results = matrix.results.map(sanitizeResult);
  const summary: ProvinceScoutMatrix["summary"] = {};
  for (const item of results) summary[item.status] = (summary[item.status] ?? 0) + 1;
  const stopReason = matrix.stopReason === "ENTRY_UNRECOGNIZED" ||
    (matrix.stopReason !== undefined && SCOUT_STATUS_SET.has(matrix.stopReason))
    ? matrix.stopReason
    : undefined;
  const parsedGeneratedAt = new Date(matrix.generatedAt);
  const generatedAt = !Number.isNaN(parsedGeneratedAt.getTime()) &&
    parsedGeneratedAt.toISOString() === matrix.generatedAt
    ? matrix.generatedAt
    : "";
  const retryAfterMs = safeMilliseconds(matrix.retryAfterMs);
  const rawCursor = matrix.resumeCursor;
  const completedProvinceCodes = rawCursor === undefined ||
      !Array.isArray(rawCursor.completedProvinceCodes)
    ? []
    : [...new Set(rawCursor.completedProvinceCodes.filter(isPublicProvinceCode))];
  const completedCodeSet = new Set(completedProvinceCodes);
  const remainingProvinceCodes = rawCursor === undefined ||
      !Array.isArray(rawCursor.remainingProvinceCodes)
    ? []
    : [...new Set(rawCursor.remainingProvinceCodes.filter(isPublicProvinceCode))]
        .filter((code) => !completedCodeSet.has(code));
  const cursorRetryAfterMs = safeMilliseconds(rawCursor?.retryAfterMs);
  const nextProvinceCode = remainingProvinceCodes[0];
  return {
    schemaVersion: "1.0",
    mode: "public-read-only",
    target: PROVINCE_SCOUT_TARGET,
    procedure: PROVINCE_SCOUT_PROCEDURE,
    sourceUrl: publicUrlWithoutSecrets(matrix.sourceUrl),
    generatedAt,
    stoppedEarly: matrix.stoppedEarly,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(matrix.entryStatus === undefined ? {} : { entryStatus: safeReasonCode(matrix.entryStatus) }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(rawCursor === undefined
      ? {}
      : {
          resumeCursor: {
            completedProvinceCodes,
            remainingProvinceCodes,
            ...(nextProvinceCode === undefined ? {} : { nextProvinceCode }),
            ...(cursorRetryAfterMs === undefined ? {} : { retryAfterMs: cursorRetryAfterMs }),
          },
        }),
    results,
    summary,
  };
}

function markdownCell(value: string | number | null | undefined): string {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/[\r\n]+/g, " ")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([`\[\]()!])/g, "\\$1");
}

export function buildMarkdownMatrix(matrix: ProvinceScoutMatrix): string {
  const safe = sanitizeMatrix(matrix);
  const lines = [
    "# Province compatibility matrix",
    "",
    `- Mode: \`${safe.mode}\``,
    `- Target: \`${safe.target ?? PROVINCE_SCOUT_TARGET}\``,
    `- Procedure: \`${safe.procedure ?? PROVINCE_SCOUT_PROCEDURE}\``,
    `- Source: \`${safe.sourceUrl}\``,
    `- Generated: \`${safe.generatedAt}\``,
    `- Stopped early: \`${safe.stoppedEarly}\``,
  ];
  if (safe.stopReason) lines.push(`- Stop reason: \`${safe.stopReason}\``);
  if (safe.entryStatus) lines.push(`- Entry status: \`${safe.entryStatus}\``);
  if (safe.retryAfterMs !== undefined) {
    lines.push(`- Retry after (ms): \`${safe.retryAfterMs}\``);
  }
  if (safe.resumeCursor !== undefined) {
    lines.push(
      `- Completed province codes: \`${safe.resumeCursor.completedProvinceCodes.join(",")}\``,
      `- Remaining province codes: \`${safe.resumeCursor.remainingProvinceCodes.join(",")}\``,
    );
    if (safe.resumeCursor.nextProvinceCode !== undefined) {
      lines.push(`- Next province code: \`${safe.resumeCursor.nextProvinceCode}\``);
    }
  }

  lines.push(
    "",
    "| Province | Status | Reason | HTTP | Public path | Navigation category | Navigation hash |",
    "| --- | --- | --- | ---: | --- | --- | --- |",
  );
  if (safe.results.length === 0) {
    lines.push("| — | — | No province result available |  |  |  |  |");
  } else {
    for (const item of safe.results) {
      lines.push(
        `| ${markdownCell(item.province)} | ${markdownCell(item.status)} | ${markdownCell(item.reasonCode)} | ${markdownCell(item.httpStatus)} | ${markdownCell(item.pagePath)} | ${markdownCell(item.navigationCategory)} | ${markdownCell(item.navigationHash)} |`,
      );
    }
  }

  lines.push("", "## Summary", "");
  const summary = Object.entries(safe.summary).sort(([left], [right]) => left.localeCompare(right));
  if (summary.length === 0) lines.push("No province statuses were collected.");
  for (const [status, count] of summary) lines.push(`- ${status}: ${count}`);
  lines.push("");
  return lines.join("\n");
}

export function buildJsonMatrix(matrix: ProvinceScoutMatrix): string {
  return `${JSON.stringify(sanitizeMatrix(matrix), null, 2)}\n`;
}

export interface MatrixReportPaths {
  jsonPath: string;
  markdownPath: string;
}

export async function writeMatrixReports(
  matrix: ProvinceScoutMatrix,
  outputDirectory: string,
): Promise<MatrixReportPaths> {
  const directory = resolve(outputDirectory);
  const parsedTimestamp = new Date(matrix.generatedAt);
  if (Number.isNaN(parsedTimestamp.getTime())) throw new Error("INVALID_MATRIX_TIMESTAMP");
  const timestamp = parsedTimestamp.toISOString().replace(/[:.]/g, "-");
  const jsonPath = resolve(directory, `provinces-${timestamp}.json`);
  const markdownPath = resolve(directory, `provinces-${timestamp}.md`);
  const jsonOutput = buildJsonMatrix(matrix);
  const markdownOutput = buildMarkdownMatrix(matrix);
  if (scanText(`${jsonOutput}\n${markdownOutput}`, "province-matrix").length > 0) {
    throw new Error("SENSITIVE_MATRIX_REPORT");
  }
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(jsonPath, jsonOutput, { encoding: "utf8", flag: "wx" }),
    writeFile(markdownPath, markdownOutput, { encoding: "utf8", flag: "wx" }),
  ]);

  const [jsonCheck, markdownCheck] = await Promise.all([
    readFile(jsonPath, "utf8"),
    readFile(markdownPath, "utf8"),
  ]);
  JSON.parse(jsonCheck);
  if (!markdownCheck.includes("Province compatibility matrix")) {
    throw new Error("MATRIX_REPORT_VERIFICATION_FAILED");
  }
  return { jsonPath, markdownPath };
}
