import type { Page } from "playwright";

import { normalizeText } from "../recognition/normalize.js";
import { DomExtractionError, type ExtractedField } from "./types.js";

interface DomPair {
  readonly label: string;
  readonly value: string;
}

export interface DomRecordCollection {
  readonly source: "containers" | "table" | "root";
  readonly records: readonly (readonly DomPair[])[];
}

const FIELD_ALIASES: Readonly<Record<ExtractedField, readonly string[]>> = {
  locator: [
    "localizador", "codigo localizador", "codigo de cita", "codigo cita",
    "numero de justificante", "justificante", "locator",
  ],
  documentType: [
    "tipo de documento", "tipo documento", "documento tipo", "tipo doc",
  ],
  documentNumber: [
    "numero de documento", "numero documento", "n o documento", "n documento",
    "documento", "nie dni pasaporte",
  ],
  procedure: ["tramite", "procedimiento", "tipo de tramite"],
  office: ["oficina", "sede", "dependencia", "comisaria"],
  date: ["fecha", "fecha de cita", "dia", "dia de cita"],
  time: ["hora", "hora de cita"],
  status: ["estado", "estado de cita", "situacion", "situacion de cita"],
};

function aliasSets(compact: boolean): Record<ExtractedField, ReadonlySet<string>> {
  const result = {} as Record<ExtractedField, ReadonlySet<string>>;
  for (const field of Object.keys(FIELD_ALIASES) as ExtractedField[]) {
    result[field] = new Set(FIELD_ALIASES[field].map((alias) => {
      const normalized = normalizeText(alias);
      return compact ? normalized.replace(/\s+/g, "") : normalized;
    }));
  }
  return result;
}

const NORMALIZED_ALIASES = aliasSets(false);
const COMPACT_ALIASES = aliasSets(true);

function cleanVisibleValue(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[\s\u00a0]+/g, " ")
    .trim()
    .slice(0, 512);
}

export async function collectDomRecords(
  page: Page,
  containerSelector: string,
): Promise<DomRecordCollection> {
  /* v8 ignore start -- this callback executes and is covered in Playwright's browser realm. */
  return page.evaluate((selector): DomRecordCollection => {
    const isVisible = (element: Element): element is HTMLElement => {
      if (!(element instanceof HTMLElement)) return false;
      const style = getComputedStyle(element);
      return element.getClientRects().length > 0 &&
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0";
    };
    const visibleText = (element: Element): string => {
      if (!isVisible(element)) return "";
      if (
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement
      ) {
        if (element instanceof HTMLInputElement && element.type === "hidden") return "";
        return element.value;
      }
      return element.innerText || element.textContent || "";
    };
    const pairsIn = (scope: Element): DomPair[] => {
      const pairs: DomPair[] = [];
      const add = (label: string, value: string): void => {
        if (label.trim() && value.trim()) pairs.push({ label, value });
      };

      for (const element of Array.from(scope.querySelectorAll("[data-field]"))) {
        if (!isVisible(element)) continue;
        add(element.getAttribute("data-field") ?? "", visibleText(element));
      }
      for (const term of Array.from(scope.querySelectorAll("dl dt"))) {
        if (!isVisible(term)) continue;
        const value = term.nextElementSibling;
        if (!value || value.tagName !== "DD" || !isVisible(value)) continue;
        add(visibleText(term), visibleText(value));
      }
      for (const row of Array.from(scope.querySelectorAll("table tr"))) {
        if (!isVisible(row)) continue;
        const cells = Array.from(row.children).filter((cell) =>
          (cell.tagName === "TH" || cell.tagName === "TD") && isVisible(cell),
        );
        if (cells.length === 2 && cells[0]!.tagName === "TH") {
          add(visibleText(cells[0]!), visibleText(cells[1]!));
        }
      }
      for (const label of Array.from(scope.querySelectorAll("label"))) {
        if (!isVisible(label)) continue;
        const target = label.htmlFor
          ? document.getElementById(label.htmlFor)
          : label.querySelector("input, textarea, select");
        if (!target || !scope.contains(target) || !isVisible(target)) continue;
        add(visibleText(label), visibleText(target));
      }
      return pairs;
    };

    const containers = Array.from(document.querySelectorAll(selector)).filter(isVisible);
    if (containers.length > 0) {
      return { source: "containers", records: containers.map(pairsIn) };
    }

    const tableRecords: DomPair[][] = [];
    for (const table of Array.from(document.querySelectorAll("table")).filter(isVisible)) {
      const rows = Array.from(table.querySelectorAll(":scope > thead > tr, :scope > tbody > tr, :scope > tr"))
        .filter(isVisible);
      const header = rows.find((row) => {
        const cells = Array.from(row.children).filter(isVisible);
        return cells.length >= 2 && cells.every((cell) => cell.tagName === "TH");
      });
      if (!header) continue;
      const labels = Array.from(header.children).filter(isVisible).map(visibleText);
      for (const row of rows) {
        if (row === header) continue;
        const cells = Array.from(row.children).filter((cell) => cell.tagName === "TD" && isVisible(cell));
        if (cells.length !== labels.length) continue;
        tableRecords.push(labels.map((label, index) => ({
          label,
          value: visibleText(cells[index]!),
        })));
      }
    }
    if (tableRecords.length > 0) return { source: "table", records: tableRecords };

    const root = document.querySelector("main") ?? document.body;
    return { source: "root", records: [pairsIn(root)] };
  }, containerSelector);
  /* v8 ignore stop */
}

function fieldValues(record: readonly DomPair[], field: ExtractedField): string[] {
  const aliases = NORMALIZED_ALIASES[field];
  const compactAliases = COMPACT_ALIASES[field];
  const unique = new Map<string, string>();
  for (const pair of record) {
    const normalizedLabel = normalizeText(pair.label);
    if (
      !aliases.has(normalizedLabel) &&
      !compactAliases.has(normalizedLabel.replace(/\s+/g, ""))
    ) continue;
    const value = cleanVisibleValue(pair.value);
    if (!value) continue;
    unique.set(normalizeText(value), value);
  }
  return [...unique.values()];
}

export function hasKnownFields(record: readonly DomPair[]): boolean {
  return (Object.keys(FIELD_ALIASES) as ExtractedField[]).some(
    (field) => fieldValues(record, field).length > 0,
  );
}

export function requiredField(
  record: readonly DomPair[],
  field: ExtractedField,
): string {
  const values = fieldValues(record, field);
  if (values.length === 0) throw new DomExtractionError("MISSING_FIELD", field);
  if (values.length !== 1) throw new DomExtractionError("AMBIGUOUS_FIELD", field);
  return values[0]!;
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

export function normalizedDate(value: string): string {
  const clean = cleanVisibleValue(value);
  let year: number;
  let month: number;
  let day: number;
  let match = clean.match(/^(\d{4})[-/.](\d{2})[-/.](\d{2})$/);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    match = clean.match(/^(\d{2})[-/.](\d{2})[-/.](\d{4})$/);
    if (!match) throw new DomExtractionError("INVALID_FIELD", "date");
    day = Number(match[1]);
    month = Number(match[2]);
    year = Number(match[3]);
  }
  if (!validCalendarDate(year, month, day)) {
    throw new DomExtractionError("INVALID_FIELD", "date");
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function normalizedTime(value: string): string {
  const match = cleanVisibleValue(value).match(/^(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*h)?$/i);
  if (!match) throw new DomExtractionError("INVALID_FIELD", "time");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new DomExtractionError("INVALID_FIELD", "time");
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
