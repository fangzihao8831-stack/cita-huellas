import assert from "node:assert/strict";
import { test } from "vitest";

import {
  classifyPublicPage,
  normalizeVisibleText,
} from "../../src/scout/page-classifier.js";

test("normalizes case, accents and whitespace for semantic matching", () => {
  assert.equal(normalizeVisibleText("  TOMA\nDE  HUELLAS  "), "toma de huellas");
  assert.equal(normalizeVisibleText("EXPEDICIÓN"), "expedicion");
});

test("classifies intrusion prevention as blocked", () => {
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 403,
      title: "Intrusion Prevention Violation",
      bodyText: "Your attempt is blocked",
      controls: [],
    }),
    { kind: "blocked", reasonCode: "HTTP_BLOCKED" },
  );
});

test("classifies captcha as an interaction gate before generic page changes", () => {
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 200,
      title: "Verificación",
      bodyText: "Verifique que es humano",
      controls: [{ tag: "iframe", type: "", name: "recaptcha", text: "" }],
    }),
    { kind: "interaction", reasonCode: "CAPTCHA_PRESENT" },
  );
});

test("ignores a dormant hidden captcha field on the public province page", () => {
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 200,
      title: "Cita previa",
      bodyText: "PROVINCIAS DISPONIBLES Seleccione provincia",
      controls: [
        { tag: "input", type: "hidden", name: "idCaptcha", text: "" },
        { tag: "select", type: "", name: "provincia", text: "Asturias" },
      ],
    }),
    { kind: "province-entry", reasonCode: "PROVINCE_ENTRY_RECOGNIZED" },
  );
});

test("recognizes a public procedure list only from public controls/text", () => {
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 200,
      title: "Cita previa",
      bodyText: "TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA",
      controls: [
        { tag: "select", type: "", name: "tramite", text: "POLICIA - TOMA DE HUELLAS" },
      ],
    }),
    { kind: "procedure-list", reasonCode: "PROCEDURE_LIST_RECOGNIZED" },
  );
});

test("recognizes only an explicit public no-procedures notice as unavailable", () => {
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 200,
      title: "Cita previa",
      bodyText: "No hay trámites disponibles para la provincia seleccionada.",
      controls: [],
    }),
    { kind: "procedure-unavailable", reasonCode: "NO_PROCEDURES_FOR_PROVINCE" },
  );

  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 200,
      title: "Cita previa",
      bodyText: "Seleccione una provincia para consultar los trámites disponibles.",
      controls: [],
    }),
    { kind: "unknown", reasonCode: "UNRECOGNIZED_PUBLIC_PAGE" },
  );
});

test("does not accept a procedure-shaped 404 page as supported", () => {
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 404,
      title: "Cita previa",
      bodyText: "TRÁMITES DISPONIBLES PARA LA PROVINCIA SELECCIONADA",
      controls: [
        { tag: "select", type: "", name: "tramite", text: "POLICIA - TOMA DE HUELLAS" },
      ],
    }),
    { kind: "http-error", reasonCode: "HTTP_ERROR" },
  );
});

test("uses blocked, rate-limited, then origin-error priority", () => {
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 429,
      title: "Access denied",
      bodyText: "Too many requests",
      controls: [],
    }),
    { kind: "blocked", reasonCode: "BLOCK_PAGE_MARKER" },
  );
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 429,
      title: "Rate limit",
      bodyText: "Too many requests",
      controls: [],
    }),
    { kind: "rate-limited", reasonCode: "RATE_LIMITED" },
  );
  assert.deepEqual(
    classifyPublicPage({
      httpStatus: 503,
      title: "Unavailable",
      bodyText: "",
      controls: [],
    }),
    { kind: "origin-error", reasonCode: "ORIGIN_ERROR" },
  );
});
