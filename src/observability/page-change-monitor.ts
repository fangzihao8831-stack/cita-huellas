import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import type { Page } from "playwright";

import type { PageState } from "../domain/index.js";
import { templatePagePath, type PageCapabilities } from "../recognition/index.js";

export interface PageChangeObservation {
  readonly phase: "BEFORE" | "AFTER";
  readonly transition: number;
  readonly state: PageState;
  readonly page: Page;
  readonly capabilities: PageCapabilities;
}

export interface PageChangeObserver {
  observe(input: PageChangeObservation): Promise<void>;
}

interface PageStructure {
  readonly path: string;
  readonly elements: readonly string[];
  readonly capabilities: Readonly<Record<string, readonly string[]>>;
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function safeToken(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.trim();
  if (!normalized || normalized.length > 80) return "{dynamic}";
  if (/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/i.test(normalized)) return "{dynamic}";
  if (/[A-Za-z0-9+/=_-]{32,}/.test(normalized)) return "{dynamic}";
  return normalized.replace(/\d{4,}/g, "{number}");
}

async function captureStructure(
  page: Page,
  capabilities: PageCapabilities,
): Promise<PageStructure> {
  const raw = await page.evaluate(() => {
    const elements = Array.from(
      document.querySelectorAll(
        "html, body, main, header, footer, nav, section, form, fieldset, legend, h1, h2, h3, label, input, select, option, textarea, button, a, table, thead, tbody, tr, th, td",
      ),
    ).slice(0, 2_000);
    return {
      path: location.pathname,
      elements: elements.map((element) => ({
        tag: element.tagName.toLowerCase(),
        id: element.getAttribute("id"),
        name: element.getAttribute("name"),
        type: element.getAttribute("type"),
        role: element.getAttribute("role"),
        classes: Array.from(element.classList).slice(0, 12),
        attributes: element
          .getAttributeNames()
          .filter((name) => !["value", "href", "action", "style"].includes(name))
          .sort(),
      })),
    };
  });

  const elements = raw.elements.map((element) =>
    JSON.stringify({
      tag: element.tag,
      id: safeToken(element.id),
      name: safeToken(element.name),
      type: safeToken(element.type),
      role: safeToken(element.role),
      classes: element.classes.map((value) => safeToken(value)).filter(Boolean),
      attributes: element.attributes,
    }),
  );
  return {
    path: templatePagePath(raw.path),
    elements,
    capabilities: capabilities.evidence,
  };
}

/**
 * Saves a value-free DOM skeleton after every observed page state. It records
 * element names and attributes, never field values, cookies, URLs or body text.
 */
export class JsonlPageChangeMonitor implements PageChangeObserver {
  readonly #outputPath: string;
  #previous: PageStructure | null = null;
  #write = Promise.resolve();

  public constructor(options: {
    readonly outputDirectory: string;
    readonly caseId: string;
    readonly runId: string;
  }) {
    const runRef = digest(`${options.caseId}\u0000${options.runId}`).slice(7);
    this.#outputPath = resolve(options.outputDirectory, `${runRef}.jsonl`);
  }

  public async observe(input: PageChangeObservation): Promise<void> {
    try {
      const current = await captureStructure(input.page, input.capabilities);
      const previousElements = new Set(this.#previous?.elements ?? []);
      const currentElements = new Set(current.elements);
      const record = {
        schemaVersion: 1,
        capturedAt: new Date().toISOString(),
        phase: input.phase,
        transition: input.transition,
        state: input.state,
        path: current.path,
        structureHash: digest(JSON.stringify(current)),
        changed: this.#previous === null ||
          JSON.stringify(this.#previous) !== JSON.stringify(current),
        added: current.elements.filter((value) => !previousElements.has(value)),
        removed: (this.#previous?.elements ?? []).filter(
          (value) => !currentElements.has(value),
        ),
        elementCount: current.elements.length,
        capabilities: current.capabilities,
      };
      this.#previous = current;
      this.#write = this.#write.then(async () => {
        await mkdir(resolve(this.#outputPath, ".."), { recursive: true });
        await appendFile(this.#outputPath, `${JSON.stringify(record)}\n`, "utf8");
      });
      await this.#write;
    } catch {
      // Observability must never change the appointment outcome.
    }
  }
}
