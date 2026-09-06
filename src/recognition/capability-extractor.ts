import type { Page } from "playwright";

import {
  emptyCapabilities,
  hasCapability,
  markCapability,
  type PageCapabilities,
} from "./capabilities.js";
import { normalizeText } from "./normalize.js";

interface SurfaceControl {
  readonly tag: string;
  readonly type?: string | undefined;
  readonly label?: string | undefined;
  readonly name?: string | undefined;
  readonly id?: string | undefined;
  readonly visible?: boolean | undefined;
}

export interface PageSurface {
  readonly title: string;
  readonly path: string;
  readonly headings: readonly string[];
  readonly labels: readonly string[];
  readonly buttons: readonly string[];
  readonly interactiveTexts: readonly string[];
  readonly selectOptions: readonly string[];
  readonly visibleStatusTexts: readonly string[];
  readonly controls: readonly SurfaceControl[];
  readonly bodyText: string;
}

type Marker = {
  readonly canonical: string;
  readonly patterns: readonly string[];
};

const SEMANTIC_MARKERS: readonly Marker[] = [
  { canonical: "no hay citas disponibles", patterns: ["no hay citas disponibles"] },
  { canonical: "cita confirmada", patterns: ["cita confirmada"] },
  { canonical: "justificante", patterns: ["justificante", "resguardo"] },
  { canonical: "localizador", patterns: ["localizador"] },
  { canonical: "información", patterns: ["informacion"] },
  { canonical: "solicitar cita", patterns: ["solicitar cita"] },
  {
    canonical: "interaction required",
    patterns: [
      "captcha",
      "verificacion humana",
      "codigo de verificacion",
      "introduzca el codigo",
    ],
  },
  {
    canonical: "servicio no disponible",
    patterns: ["servicio no disponible", "service unavailable", "error interno"],
  },
  {
    canonical: "request rejected",
    patterns: [
      "the requested url was rejected",
      "requested url was rejected",
      "request rejected",
    ],
  },
  // A support identifier can accompany a rejection page, but by itself it
  // is not proof that the proxy was rejected. Keep it as separate diagnostic
  // text so destructive Profile discard requires the explicit marker above.
  { canonical: "support id", patterns: ["support id"] },
];

const PUBLIC_PATH_SEGMENTS = new Set([
  "icpplus",
  "icpplustieb",
  "index",
  "index.html",
  "citar",
  "acentrada",
  "acinfo",
  "acvalidarentrada",
  "accitar",
  "acverformulario",
  "acofertarcita",
  "muestramensajestramite",
]);

export function templatePagePath(rawPath: string): string {
  const withoutSession = rawPath.split(/[?#]/, 1)[0]!.replace(/;[^/]+/g, "");
  const segments = withoutSession
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment).toLowerCase();
      } catch {
        return "{redacted}";
      }
      return PUBLIC_PATH_SEGMENTS.has(decoded) ? decoded : "{redacted}";
    });
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

function normalizedCorpus(surface: PageSurface): string {
  return normalizeText(
    [
      surface.title,
      ...surface.headings,
      ...surface.labels,
      ...surface.buttons,
      ...surface.selectOptions,
      surface.bodyText,
    ].join("\n"),
  );
}

function structuralCorpus(surface: PageSurface): string {
  return normalizeText(
    [
      surface.title,
      ...surface.headings,
      ...surface.labels,
      ...surface.buttons,
      ...surface.interactiveTexts,
      ...surface.selectOptions,
    ].join("\n"),
  );
}

function interactiveCorpus(surface: PageSurface): string {
  return normalizeText([...surface.buttons, ...surface.interactiveTexts].join("\n"));
}

function visibleStatusCorpus(surface: PageSurface): string {
  return normalizeText(surface.visibleStatusTexts.join("\n"));
}

function controlCorpus(control: SurfaceControl): string {
  return normalizeText(
    [
      control.tag,
      control.type ?? "",
      control.label ?? "",
      control.name ?? "",
      control.id ?? "",
    ].join(" "),
  );
}

function isContactEntryControl(control: SurfaceControl): boolean {
  if (control.tag === "textarea") return true;
  if (control.tag !== "input") return false;
  return ![
    "button",
    "checkbox",
    "hidden",
    "image",
    "radio",
    "reset",
    "submit",
  ].includes((control.type ?? "text").toLowerCase());
}

function add(
  current: PageCapabilities,
  name: Parameters<typeof markCapability>[1],
  source: string,
): PageCapabilities {
  return markCapability(current, name, source);
}

export function inferCapabilities(surface: PageSurface): PageCapabilities {
  const corpus = normalizedCorpus(surface);
  const structure = structuralCorpus(surface);
  const interactive = interactiveCorpus(surface);
  const visibleStatus = visibleStatusCorpus(surface);
  const blockedTemplateIdentity = [surface.title, ...surface.headings]
    .map((value) => normalizeText(value));
  const semanticText = SEMANTIC_MARKERS.filter((marker) =>
    marker.patterns.some((pattern) =>
      marker.canonical === "no hay citas disponibles"
        ? visibleStatus.includes(pattern)
        : corpus.includes(pattern)
    ),
  ).map(({ canonical }) => canonical);

  let result = emptyCapabilities({
    title: "",
    path: templatePagePath(surface.path),
    headings: [],
    semanticText,
  });

  for (const control of surface.controls) {
    const text = controlCorpus(control);
    if (
      control.tag === "select" &&
      /^(?:select\s+)?(?:(?:seleccione|seleccionar)\s+)?provincias?(?:\s+disponibles)?(?:\s|$)/.test(text) &&
      !/\b(tramite|oficina|sede)\b/.test(text)
    ) {
      result = add(result, "provinceSelection", "control:province-select");
    }
    if (control.tag === "select" && /\b(grupo|familia)\b/.test(text)) {
      result = add(result, "procedureGroup", "control:procedure-group-select");
    } else if (control.tag === "select" && /\btramite\b/.test(text)) {
      result = add(result, "subProcedure", "control:procedure-select");
    }
    if (
      /\b(tipo documento|nie|n i e|dni|d n i|pasaporte|documento|id citado|des citado|pais nacionalidad)\b/.test(text)
    ) {
      result = add(result, "identityFields", "control:identity-field");
    }
    if (/\boficina\b/.test(text) && control.tag === "select") {
      result = add(result, "officeSelection", "control:office-select");
    }
    if (
      isContactEntryControl(control) &&
      /\b(email|correo|telefono|movil)\b/.test(text)
    ) {
      result = add(result, "contactFields", "control:contact-field");
    }
    if (/\b(fecha|hora|horario|cita disponible)\b/.test(text)) {
      result = add(result, "slotList", "control:slot-control");
    }
    if (
      control.visible !== false &&
      (control.tag === "a" || control.tag === "button") &&
      /^hueco\d+$/i.test(control.id ?? "")
    ) {
      result = add(result, "slotList", "control:hueco-slot");
    }
  }

  const normalizedOptions = normalizeText(surface.selectOptions.join("\n"));
  const hasSelectControl = surface.controls.some(({ tag }) => tag === "select");
  // Some provinces render the office/procedure captions as plain text instead
  // of associating them with their <select>. Treat the surrounding wording as
  // structural evidence only when a real select is present.
  if (
    hasSelectControl &&
    /\b(?:selecciona|seleccione|seleccionar)\s+(?:una\s+)?oficina\b/.test(corpus)
  ) {
    result = add(result, "officeSelection", "text:office-select");
  }
  if (
    hasSelectControl &&
    /\b(?:selecciona|seleccione|seleccionar)\s+(?:un\s+)?tramite\b|\btramites\s+(?:oficinas\s+de\s+extranjeria|policia\s+nacional)\b/.test(
      corpus,
    )
  ) {
    result = add(result, "subProcedure", "text:procedure-select");
  }
  if (/\btoma de huellas\b/.test(normalizedOptions)) {
    result = add(result, "subProcedure", "option:toma de huellas");
  }
  const pageIdentity = normalizeText([surface.title, ...surface.headings].join("\n"));
  if (
    pageIdentity.includes("informacion") &&
    !hasCapability(result, "identityFields") &&
    !hasCapability(result, "contactFields") &&
    !hasCapability(result, "officeSelection") &&
    !hasCapability(result, "slotList")
  ) {
    result = add(result, "informationPage", "text:informacion");
  }
  if (
    /\b(sin certificado|acceso sin certificado|metodo de acceso|presentacion sin cl ve)\b/.test(
      `${interactive}\n${corpus}`,
    )
  ) {
    result = add(result, "accessMethod", "text:access-branch");
  }
  if (
    ["solicitar cita", "consultar cita", "anular cita"].some((text) =>
      interactive.includes(text),
    )
  ) {
    result = add(result, "actionMenu", "text:appointment-action");
  }
  const normalizedButtons = surface.buttons.map(normalizeText);
  if (
    ["resumen", "revise los datos", "confirmar cita", "confirmacion de cita"]
      .some((text) =>
        pageIdentity.includes(text) || interactive.includes(text)
      ) ||
    normalizedButtons.some((button) =>
      button === "confirmar" || button === "confirmar cita"
    )
  ) {
    result = add(result, "reviewSummary", "text:review");
  }
  if (
    /\b(citas? disponibles|horarios? disponibles?|seleccione fecha|seleccione hora)\b/
      .test(structure)
  ) {
    result = add(result, "slotList", "text:slot-list");
  }
  if (pageIdentity.includes("cita confirmada") || pageIdentity.includes("localizador")) {
    result = add(result, "successNumber", "text:confirmation");
  }
  const hasReceiptControl = surface.controls.some((control) => {
    const id = normalizeText(control.id ?? "").replace(/\s+/g, "");
    return control.visible !== false &&
      (id === "descargarcodigo" || id === "btnimprimir");
  });
  if (
    ["justificante", "resguardo"].some((text) =>
      pageIdentity.includes(text),
    ) ||
    (hasCapability(result, "successNumber") && hasReceiptControl)
  ) {
    result = add(
      result,
      "receiptEntry",
      hasReceiptControl ? "control:receipt-entry" : "text:receipt",
    );
  }
  if (visibleStatus.includes("no hay citas disponibles")) {
    result = add(result, "noSlotsBody", "text:no-slots");
  }
  if (
    /\b(captcha|verificacion humana|comprobacion de seguridad|codigo de verificacion|introduzca el codigo)\b/.test(
      corpus,
    )
  ) {
    result = add(result, "interactionGate", "text:interaction-gate");
  }
  if (
    /\b(request(?:ed)? url was rejected|request rejected|access denied|support id)\b/.test(
      corpus,
    )
  ) {
    result = add(result, "blockedPage", "text:request-rejected");
  if (
      [
        "request rejected",
        "the requested url was rejected",
        "access denied",
        "access blocked",
      ].some((marker) => blockedTemplateIdentity.includes(marker))
    ) {
      // Only title/heading text is retained as the stable template marker.
      // Applicant/help text in the body remains diagnostic and cannot satisfy
      // the destructive rejection boundary by itself.
      result = add(result, "blockedPage", "template:request-rejected");
    }
  }
  if (
    /\b(too many requests|sent too many requests|rate limit(?:ed)?)\b/.test(
      corpus,
    )
  ) {
    result = add(result, "rateLimitedPage", "text:rate-limited");
  }
  if (/\b(servicio no disponible|service unavailable|error interno)\b/.test(corpus)) {
    result = add(result, "errorPage", "text:error-page");
  }

  return result;
}

export class CapabilityExtractor {
  async extract(page: Page): Promise<PageCapabilities> {
    const surface: PageSurface = await page.evaluate(() => {
      const labels = Array.from(document.querySelectorAll("label"));
      const labelFor = new Map(
        labels
          .map((label) => [
            label.getAttribute("for") ?? "",
            (label.textContent ?? "").replace(/\s+/g, " ").trim(),
          ] as const)
          .filter(([key]) => key.length > 0),
      );
      const controls = Array.from(
        document.querySelectorAll(
          'input:not([type=hidden]), select, button, textarea, a#descargarCodigo, a[id^="HUECO" i]',
        ),
      ).map((element) => ({
        tag: element.tagName.toLowerCase(),
        type: element.getAttribute("type") ?? undefined,
        label:
          labelFor.get(element.id) ??
          ((element instanceof HTMLInputElement ||
            element instanceof HTMLSelectElement ||
            element instanceof HTMLTextAreaElement)
            ? element.labels?.[0]?.textContent?.replace(/\s+/g, " ").trim()
            : undefined) ??
          element.getAttribute("aria-label") ??
          element.getAttribute("placeholder") ??
          undefined,
        name: element.getAttribute("name") ?? undefined,
        id: element.id || undefined,
        visible: (() => {
          const html = element as HTMLElement;
          const style = getComputedStyle(html);
          return html.getClientRects().length > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0";
        })(),
      }));

      return {
        title: document.title,
        path: location.pathname,
        headings: Array.from(document.querySelectorAll("h1, h2, h3")).map(
          (element) => (element.textContent ?? "").replace(/\s+/g, " ").trim(),
        ),
        labels: labels.map(
          (element) => (element.textContent ?? "").replace(/\s+/g, " ").trim(),
        ),
        buttons: Array.from(
          document.querySelectorAll("button, input[type=button], input[type=submit]"),
        ).map((element) =>
          element instanceof HTMLInputElement
            ? element.value
            : (element.textContent ?? "").replace(/\s+/g, " ").trim(),
        ),
        interactiveTexts: Array.from(
          document.querySelectorAll(
            "a, button, input[type=button], input[type=submit], [role=button]",
          ),
        ).map((element) =>
          element instanceof HTMLInputElement
            ? element.value
            : (element.textContent ?? "").replace(/\s+/g, " ").trim(),
        ),
        selectOptions: Array.from(document.querySelectorAll("select option")).map(
          (element) => (element.textContent ?? "").replace(/\s+/g, " ").trim(),
        ),
        visibleStatusTexts: Array.from(document.querySelectorAll("body *"))
          .filter((element) => {
            if (
              element.matches(
                "select, option, script, style, template, noscript, input, textarea",
              ) ||
              element.closest("select")
            ) {
              return false;
            }
            const html = element as HTMLElement;
            const style = getComputedStyle(html);
            return html.getClientRects().length > 0 &&
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              style.opacity !== "0";
          })
          .map((element) =>
            Array.from(element.childNodes)
              .filter((node) => node.nodeType === Node.TEXT_NODE)
              .map((node) => node.textContent ?? "")
              .join(" ")
              .replace(/\s+/g, " ")
              .trim()
          )
          .filter((text) => text.length > 0),
        controls,
        bodyText: document.body?.innerText ?? "",
      };
    });
    return inferCapabilities(surface);
  }
}
