import { describe, expect, it } from "vitest";

import {
  inferCapabilities,
  type PageSurface,
} from "../../src/recognition/capability-extractor.js";
import { hasCapability } from "../../src/recognition/capabilities.js";
import { PageRecognizer } from "../../src/recognition/page-recognizer.js";
import { PageState } from "../../src/domain/index.js";

function surface(overrides: Partial<PageSurface>): PageSurface {
  return {
    title: "Cita previa",
    path: "/icpplus/index.html",
    headings: [],
    labels: [],
    buttons: [],
    interactiveTexts: [],
    selectOptions: [],
    visibleStatusTexts: [],
    controls: [],
    bodyText: "",
    ...overrides,
  };
}

describe("inferCapabilities", () => {
  it("finds province selection from semantic labels", () => {
    const result = inferCapabilities(
      surface({
        labels: ["Seleccione provincia"],
        controls: [{ tag: "select", label: "Seleccione provincia" }],
      }),
    );
    expect(hasCapability(result, "provinceSelection")).toBe(true);
  });

  it("handles accents and discovers the target procedure", () => {
    const result = inferCapabilities(
      surface({
        labels: ["Trámite"],
        selectOptions: ["POLICÍA – TOMA DE HUELLAS"],
        controls: [{ tag: "select", label: "Trámite", name: "tramite" }],
      }),
    );
    expect(hasCapability(result, "subProcedure")).toBe(true);
  });

  it("does not copy arbitrary body text into persisted semantic evidence", () => {
    const document = `X${"1234567"}Z`;
    const result = inferCapabilities(
      surface({
        bodyText: `Persona Privada ${document} correo@example.test no hay citas disponibles`,
        visibleStatusTexts: ["no hay citas disponibles"],
      }),
    );
    expect(result.semanticText).toEqual(["no hay citas disponibles"]);
    expect(JSON.stringify(result)).not.toContain("Persona Privada");
    expect(JSON.stringify(result)).not.toContain("correo@example.test");
  });

  it("does not treat a no-slots select option as a visible no-slots page", () => {
    const result = inferCapabilities(
      surface({
        bodyText: "Barcelona No hay citas disponibles Siguiente",
        selectOptions: ["Barcelona", "No hay citas disponibles"],
        controls: [{ tag: "select", label: "Provincia" }],
      }),
    );

    expect(hasCapability(result, "noSlotsBody")).toBe(false);
    expect(result.semanticText).not.toContain("no hay citas disponibles");
  });

  it("recognizes a visibly rendered no-slots message", () => {
    const result = inferCapabilities(
      surface({
        path: "/icpplustieb/accitar",
        bodyText: "En este momento no hay citas disponibles en esta sede.",
        visibleStatusTexts: [
          "En este momento no hay citas disponibles en esta sede.",
        ],
      }),
    );

    expect(hasCapability(result, "noSlotsBody")).toBe(true);
  });

  it("recognizes the visible no-slots message without changing behavior by path", () => {
    const result = inferCapabilities(surface({
      path: "/icpplustieb/citar",
      bodyText: "En este momento no hay citas disponibles en esta sede.",
      visibleStatusTexts: [
        "En este momento no hay citas disponibles en esta sede.",
      ],
    }));

    expect(hasCapability(result, "noSlotsBody")).toBe(true);
  });

  it("detects interaction gates without storing challenge payloads", () => {
    const result = inferCapabilities(
      surface({ bodyText: "Complete el CAPTCHA para continuar: secret-payload" }),
    );
    expect(hasCapability(result, "interactionGate")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret-payload");
  });

  it("recognizes a HUECO appointment button as an available slot", () => {
    const result = inferCapabilities(surface({
      path: "/icpplustieb/acofertarcita",
      bodyText: "Por favor, valida el CAPTCHA para poder continuar",
      interactiveTexts: ["LIBRE"],
      controls: [{ tag: "a", id: "HUECO17", visible: true }],
    }));

    expect(hasCapability(result, "slotList")).toBe(true);
    expect(hasCapability(result, "interactionGate")).toBe(true);
  });

  it("detects a rejected-request block page without storing its support id", () => {
    const supportId = "987654321012345678";
    const result = inferCapabilities(surface({
      title: "Request Rejected",
      bodyText:
        `The requested URL was rejected. Please consult with your administrator. Your support ID is ${supportId}`,
    }));

    expect(hasCapability(result, "blockedPage")).toBe(true);
    expect(JSON.stringify(result)).not.toContain(supportId);
  });

  it("marks a canonical rejection heading as stable template evidence", () => {
    const result = inferCapabilities(surface({
      title: "Request Rejected",
      bodyText: "The requested URL was rejected. Please consult with your administrator.",
    }));

    expect(hasCapability(result, "blockedPage")).toBe(true);
    expect(result.evidence.blockedPage).toContain("template:request-rejected");
  });

  it("detects a support ID even when the rejection heading is absent", () => {
    const result = inferCapabilities(surface({
      bodyText: "Please contact your administrator. Support ID: 987654321012345678",
    }));

    expect(hasCapability(result, "blockedPage")).toBe(true);
  });

  it("detects a too-many-requests page as rate limited", () => {
    const result = inferCapabilities(surface({
      title: "Too Many Requests",
      bodyText: "The user has sent too many requests in a given amount of time.",
    }));

    expect(hasCapability(result, "rateLimitedPage")).toBe(true);
  });

  it("persists only fixed semantic markers and a templated path", () => {
    const privateFragment = `private-${"12345678"}`;
    const result = inferCapabilities(
      surface({
        title: `Cita ${privateFragment}`,
        path: `/icpplus/citar/${privateFragment};jsessionid=${"a".repeat(32)}`,
        headings: [`Localizador ${privateFragment} 12:45`],
        labels: [`Provincia ${privateFragment}`],
        controls: [{
          tag: "select",
          label: `Provincia ${privateFragment}`,
          id: `province-${privateFragment}`,
        }],
      }),
    );

    const persisted = JSON.stringify(result);
    expect(result.title).toBe("");
    expect(result.headings).toEqual([]);
    expect(result.path).toBe("/icpplus/citar/{redacted}");
    expect(result.evidence.provinceSelection).toEqual(["control:province-select"]);
    expect(persisted).not.toContain(privateFragment);
    expect(persisted).not.toContain("12:45");
  });

  it("ignores explanatory footer words when recognizing the entry page", () => {
    const result = inferCapabilities(surface({
      title: "Cita previa",
      bodyText: "Información sobre Cl@ve, oficinas y cómo imprimir una cita",
      labels: ["PROVINCIAS DISPONIBLES"],
      controls: [{ tag: "select", label: "PROVINCIAS DISPONIBLES", name: "form" }],
    }));

    expect(hasCapability(result, "provinceSelection")).toBe(true);
    expect(hasCapability(result, "informationPage")).toBe(false);
    expect(hasCapability(result, "accessMethod")).toBe(false);
    expect(hasCapability(result, "receiptEntry")).toBe(false);
  });

  it("does not mistake a procedure label mentioning province for the province selector", () => {
    const result = inferCapabilities(surface({
      title: "Selección de trámite",
      labels: ["MÁS TRÁMITES EN LA PROVINCIA"],
      selectOptions: ["POLICÍA-TOMA DE HUELLAS"],
      controls: [{
        tag: "select",
        label: "MÁS TRÁMITES EN LA PROVINCIA",
        name: "subtramite",
      }],
    }));

    expect(hasCapability(result, "provinceSelection")).toBe(false);
    expect(hasCapability(result, "subProcedure")).toBe(true);
  });

  it("recognizes an unlabeled combined office/procedure surface", () => {
    const result = inferCapabilities(surface({
      bodyText: "Selecciona Oficina: Selecciona tramite TRAMITES POLICIA NACIONAL",
      controls: [
        { tag: "select", id: "opaque-a" },
        { tag: "select", id: "opaque-b" },
      ],
    }));

    expect(hasCapability(result, "officeSelection")).toBe(true);
    expect(hasCapability(result, "subProcedure")).toBe(true);
  });

  it("uses actionable text instead of instructions to recognize menu and receipt states", () => {
    const result = inferCapabilities(surface({
      title: "Información del trámite",
      bodyText: "Después podrá solicitar cita e imprimir cita. Presentación sin Cl@ve",
      interactiveTexts: ["Inicio"],
    }));

    expect(hasCapability(result, "informationPage")).toBe(true);
    expect(hasCapability(result, "accessMethod")).toBe(true);
    expect(hasCapability(result, "actionMenu")).toBe(false);
    expect(hasCapability(result, "receiptEntry")).toBe(false);
  });

  it("recognizes ICP review and confirmed pages from the visible action and headings", () => {
    const recognizer = new PageRecognizer();
    const review = inferCapabilities(surface({
      headings: [
        "CITA PREVIA EXTRANJERIA",
        "POLICIA - TOMA DE HUELLAS (EXPEDICION DE TARJETA)",
      ],
      buttons: ["CONFIRMAR"],
      controls: [{
        tag: "input",
        type: "checkbox",
        id: "enviarCorreo",
        name: "enviarCorreo",
        label: "Deseo recibir un correo electrónico",
      }],
    }));
    const confirmed = inferCapabilities(surface({
      headings: [
        "CITA CONFIRMADA",
        "POLICIA - TOMA DE HUELLAS (EXPEDICION DE TARJETA)",
      ],
    }));

    expect(hasCapability(review, "reviewSummary")).toBe(true);
    expect(hasCapability(review, "contactFields")).toBe(false);
    expect(recognizer.recognize(review)).toBe(PageState.REVIEW);
    expect(hasCapability(confirmed, "successNumber")).toBe(true);
    expect(recognizer.recognize(confirmed)).toBe(PageState.CONFIRMED);
  });

  it("recognizes the real ICP confirmed receipt controls as RECEIPT", () => {
    const capabilities = inferCapabilities(surface({
      headings: [
        "CITA CONFIRMADA",
        "POLICIA - TOMA DE HUELLAS (EXPEDICION DE TARJETA)",
      ],
      buttons: ["Imprimir", "Salir"],
      controls: [
        { tag: "a", id: "descargarCodigo" },
        { tag: "input", type: "button", id: "btnImprimir" },
      ],
      bodyText: "Nº de Justificante de cita: SYNTHETIC-LOCATOR",
    }));

    expect(hasCapability(capabilities, "successNumber")).toBe(true);
    expect(hasCapability(capabilities, "receiptEntry")).toBe(true);
    expect(new PageRecognizer().recognize(capabilities)).toBe(PageState.RECEIPT);
  });

  it("does not treat pre-rendered hidden receipt controls as a receipt page", () => {
    const capabilities = inferCapabilities(surface({
      headings: ["CITA CONFIRMADA"],
      buttons: ["Imprimir", "Continuar"],
      controls: [{
        tag: "input",
        type: "button",
        id: "btnImprimir",
        visible: false,
      }],
    }));

    expect(hasCapability(capabilities, "successNumber")).toBe(true);
    expect(hasCapability(capabilities, "receiptEntry")).toBe(false);
    expect(new PageRecognizer().recognize(capabilities)).toBe(PageState.CONFIRMED);
  });
});
