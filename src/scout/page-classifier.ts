import type {
  PublicPageClassification,
  PublicPageSnapshot,
} from "./types.js";

const BLOCK_MARKERS = [
  "intrusion prevention",
  "access denied",
  "access blocked",
  "request rejected",
  "temporarily blocked",
  "acceso denegado",
  "ip bloqueada",
];

const RATE_LIMIT_MARKERS = [
  "too many requests",
  "rate limit",
  "demasiadas solicitudes",
];

const CAPTCHA_MARKERS = [
  "captcha",
  "recaptcha",
  "hcaptcha",
  "verifique que es humano",
  "verifica que eres humano",
  "verify you are human",
  "security challenge",
];

const INTERACTION_MARKERS = [
  "consentimiento requerido",
  "interaccion requerida",
  "confirme para continuar",
  "pulse para continuar",
  "enable javascript",
];

export function normalizeVisibleText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("es")
    .replace(/\s+/g, " ")
    .trim();
}

function containsAny(text: string, markers: readonly string[]): boolean {
  return markers.some((marker) => text.includes(marker));
}

function explicitlyHasNoProcedures(text: string): boolean {
  return [
    "no hay tramites disponibles para la provincia",
    "no existen tramites disponibles para la provincia",
    "ningun tramite disponible para la provincia",
    "no se han encontrado tramites disponibles para la provincia",
  ].some((marker) => text.includes(marker));
}

export function classifyPublicPage(snapshot: PublicPageSnapshot): PublicPageClassification {
  const controlText = snapshot.controls
    .filter((control) => control.type.toLowerCase() !== "hidden")
    .map((control) => `${control.tag} ${control.type} ${control.name} ${control.text}`)
    .join(" ");
  const text = normalizeVisibleText(`${snapshot.title}\n${snapshot.bodyText}\n${controlText}`);

  if (
    snapshot.httpStatus === 401 ||
    snapshot.httpStatus === 403
  ) {
    return { kind: "blocked", reasonCode: "HTTP_BLOCKED" };
  }

  if (containsAny(text, BLOCK_MARKERS)) {
    return { kind: "blocked", reasonCode: "BLOCK_PAGE_MARKER" };
  }

  if (snapshot.httpStatus === 429 || containsAny(text, RATE_LIMIT_MARKERS)) {
    return { kind: "rate-limited", reasonCode: "RATE_LIMITED" };
  }

  if (containsAny(text, CAPTCHA_MARKERS)) {
    return { kind: "interaction", reasonCode: "CAPTCHA_PRESENT" };
  }

  if (containsAny(text, INTERACTION_MARKERS)) {
    return { kind: "interaction", reasonCode: "INTERACTION_GATE_PRESENT" };
  }

  if (snapshot.httpStatus !== null && snapshot.httpStatus >= 500) {
    return { kind: "origin-error", reasonCode: "ORIGIN_ERROR" };
  }
  if (
    snapshot.httpStatus !== null &&
    (snapshot.httpStatus < 200 || snapshot.httpStatus >= 300)
  ) {
    return { kind: "http-error", reasonCode: "HTTP_ERROR" };
  }

  if (explicitlyHasNoProcedures(text)) {
    return { kind: "procedure-unavailable", reasonCode: "NO_PROCEDURES_FOR_PROVINCE" };
  }

  const hasProcedureControl = snapshot.controls.some((control) => {
    const identity = normalizeVisibleText(`${control.name} ${control.text}`);
    return (control.tag === "select" || control.type.toLowerCase() === "radio") && (
      identity.includes("tramite") ||
      identity.includes("toma de huella")
    );
  });
  if (hasProcedureControl) {
    return { kind: "procedure-list", reasonCode: "PROCEDURE_LIST_RECOGNIZED" };
  }

  const hasProvinceControl = snapshot.controls.some((control) => {
    const identity = normalizeVisibleText(`${control.name} ${control.text}`);
    return control.tag === "select" && identity.includes("provincia");
  });
  if (
    hasProvinceControl ||
    (text.includes("provincias disponibles") && text.includes("seleccione provincia"))
  ) {
    return { kind: "province-entry", reasonCode: "PROVINCE_ENTRY_RECOGNIZED" };
  }

  return { kind: "unknown", reasonCode: "UNRECOGNIZED_PUBLIC_PAGE" };
}
