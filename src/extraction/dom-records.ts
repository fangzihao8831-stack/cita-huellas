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
    "numero de justificante", "numero de justificante de cita",
    "n o de justificante de cita", "n de justificante de cita",
    "justificante", "locator",
  ],
  documentType: [
    "tipo de documento", "tipo documento", "documento tipo", "tipo doc",
  ],
  documentNumber: [
    "numero de documento", "numero documento", "n o documento", "n documento",
    "documento", "nie dni pasaporte", "titular", "titular de la cita",
  ],
  procedure: ["tramite", "procedimiento", "tipo de tramite"],
  office: ["oficina", "sede", "dependencia", "comisaria", "direccion", "direccion de la cita"],
  date: ["fecha", "fecha de cita", "dia", "dia de cita", "dia de la cita"],
  time: ["hora", "hora de cita", "hora cita"],
  status: ["estado", "estado de cita", "situacion", "situacion de cita", "cita confirmada"],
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
    // Object method syntax avoids the `__name` helper that esbuild injects for
    // named function-valued variables. Playwright serializes this callback
    // without its module closure, so every browser-realm dependency must stay
    // inside the serialized function.
    const dom = {
      isVisible(element: Element): element is HTMLElement {
        if (!(element instanceof HTMLElement)) return false;
        const style = getComputedStyle(element);
        return element.getClientRects().length > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.opacity !== "0";
      },
      visibleText(element: Element): string {
        if (!dom.isVisible(element)) return "";
        if (
          element instanceof HTMLInputElement ||
          element instanceof HTMLTextAreaElement ||
          element instanceof HTMLSelectElement
        ) {
          if (element instanceof HTMLInputElement && element.type === "hidden") return "";
          return element.value;
        }
        return element.innerText || element.textContent || "";
      },
      add(pairs: DomPair[], label: string, value: string): void {
        if (label.trim() && value.trim()) pairs.push({ label, value });
      },
      pairsIn(scope: Element): DomPair[] {
        const pairs: DomPair[] = [];

        for (const element of Array.from(scope.querySelectorAll("[data-field]"))) {
          if (!dom.isVisible(element)) continue;
          dom.add(
            pairs,
            element.getAttribute("data-field") ?? "",
            dom.visibleText(element),
          );
        }
        for (const term of Array.from(scope.querySelectorAll("dl dt"))) {
          if (!dom.isVisible(term)) continue;
          const value = term.nextElementSibling;
          if (!value || value.tagName !== "DD" || !dom.isVisible(value)) continue;
          dom.add(pairs, dom.visibleText(term), dom.visibleText(value));
        }
        for (const row of Array.from(scope.querySelectorAll("table tr"))) {
          if (!dom.isVisible(row)) continue;
          const cells = Array.from(row.children).filter((cell) =>
            (cell.tagName === "TH" || cell.tagName === "TD") &&
            dom.isVisible(cell)
          );
          if (cells.length === 2 && cells[0]!.tagName === "TH") {
            dom.add(
              pairs,
              dom.visibleText(cells[0]!),
              dom.visibleText(cells[1]!),
            );
          }
        }
        for (const label of Array.from(scope.querySelectorAll("label"))) {
          if (!dom.isVisible(label)) continue;
          const target = label.htmlFor
            ? document.getElementById(label.htmlFor)
            : label.querySelector("input, textarea, select");
          if (
            !target ||
            !scope.contains(target) ||
            !dom.isVisible(target)
          ) continue;
          dom.add(pairs, dom.visibleText(label), dom.visibleText(target));
        }
        for (const field of Array.from(scope.querySelectorAll(".fld"))) {
          if (!dom.isVisible(field)) continue;
          const children = Array.from(field.children).filter(dom.isVisible);
          const labels = children.filter((element) =>
            element.classList.contains("label")
          );
          const values = children.filter((element) =>
            element.classList.contains("mf-psdinput")
          );
          if (labels.length !== 1 || values.length !== 1) continue;
          dom.add(
            pairs,
            dom.visibleText(labels[0]!),
            dom.visibleText(values[0]!),
          );
        }
        if (document.querySelector("#descargarCodigo")) {
          const receiptLinePatterns: readonly (readonly [string, RegExp])[] = [
            [
              "numero de justificante de cita",
              /^(?:(?:n(?:[.\s]*[º°o])?|n[uú]mero)\s+de\s+)?justificante(?:\s+de\s+cita)?\s*:?\s*(.+?)\s*$/i,
            ],
            [
              "direccion",
              /^direcci[oó]n(?:\s+de\s+la\s+cita)?\s*:?\s*(.+?)\s*$/i,
            ],
            [
              "dia de la cita",
              /^d[ií]a(?:\s+de\s+la\s+cita)?\s*:?\s*(.+?)\s*$/i,
            ],
            [
              "hora cita",
              /^hora(?:\s+de\s+la\s+cita|\s+cita)?\s*:?\s*(.+?)\s*$/i,
            ],
          ];
          for (
            const receiptTable of Array.from(
              scope.querySelectorAll("table.fld"),
            )
          ) {
            if (!dom.isVisible(receiptTable)) continue;
            const lines = dom.visibleText(receiptTable).split(/\r?\n/);
            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line) continue;
              for (const [label, pattern] of receiptLinePatterns) {
                const match = line.match(pattern);
                if (!match) continue;
                dom.add(pairs, label, match[1] ?? "");
                break;
              }
            }
          }
        }
        const normalizedLabels = pairs.map(({ label }) => label
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .toLocaleLowerCase("es"));
        const hasStatus = normalizedLabels.some((label) =>
          /^(estado|estado de cita|situacion|situacion de cita)$/.test(label)
        );
        const hasProcedure = normalizedLabels.some((label) =>
          /^(tramite|procedimiento|tipo de tramite)$/.test(label)
        );
        for (
          const summaryElement of Array.from(
            scope.querySelectorAll("h1, h2, h3, .mf-app-subtitle"),
          )
        ) {
          if (!dom.isVisible(summaryElement)) continue;
          const value = dom.visibleText(summaryElement);
          const normalized = value
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/\s+/g, " ")
            .trim()
            .toLocaleLowerCase("es");
          if (!hasStatus && /\bcita confirmada\b/.test(normalized)) {
            dom.add(pairs, "estado", value);
          }
          if (!hasProcedure && /\btoma de huellas\b/.test(normalized)) {
            dom.add(pairs, "tramite", value);
          }
        }
        return pairs;
      },
    };

    const containers = Array.from(document.querySelectorAll(selector)).filter(
      dom.isVisible,
    );
    if (containers.length > 0) {
      return { source: "containers", records: containers.map(dom.pairsIn) };
    }

    const tableRecords: DomPair[][] = [];
    for (
      const table of Array.from(document.querySelectorAll("table")).filter(
        dom.isVisible,
      )
    ) {
      const rows = Array.from(table.querySelectorAll(":scope > thead > tr, :scope > tbody > tr, :scope > tr"))
        .filter(dom.isVisible);
      const header = rows.find((row) => {
        const cells = Array.from(row.children).filter(dom.isVisible);
        return cells.length >= 2 && cells.every((cell) => cell.tagName === "TH");
      });
      if (!header) continue;
      const labels = Array.from(header.children)
        .filter(dom.isVisible)
        .map(dom.visibleText);
      for (const row of rows) {
        if (row === header) continue;
        const cells = Array.from(row.children).filter((cell) =>
          cell.tagName === "TD" && dom.isVisible(cell)
        );
        if (cells.length !== labels.length) continue;
        tableRecords.push(labels.map((label, index) => ({
          label,
          value: dom.visibleText(cells[index]!),
        })));
      }
    }
    if (tableRecords.length > 0) return { source: "table", records: tableRecords };

    const root = document.querySelector("main") ?? document.body;
    return { source: "root", records: [dom.pairsIn(root)] };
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
