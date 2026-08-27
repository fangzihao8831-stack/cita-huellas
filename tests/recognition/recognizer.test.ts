import { describe, expect, it } from "vitest";

import { PageState } from "../../src/domain/index.js";
import {
  emptyCapabilities,
  markCapability,
} from "../../src/recognition/capabilities.js";
import { PageRecognizer } from "../../src/recognition/page-recognizer.js";

describe("PageRecognizer", () => {
  const recognizer = new PageRecognizer();

  it("returns UNKNOWN_PAGE for no state evidence", () => {
    expect(recognizer.recognize(emptyCapabilities())).toBe(
      PageState.UNKNOWN_PAGE,
    );
  });

  it("recognizes a unique province page", () => {
    const capabilities = markCapability(
      emptyCapabilities(),
      "provinceSelection",
      "label:provincia",
    );
    expect(recognizer.recognize(capabilities)).toBe(PageState.PROVINCE);
  });

  it("recognizes the real composite entry form without treating province, procedure and office controls as three pages", () => {
    let capabilities = markCapability(
      emptyCapabilities(),
      "provinceSelection",
      "label:provincia",
    );
    capabilities = markCapability(
      capabilities,
      "subProcedure",
      "label:tramite",
    );
    capabilities = markCapability(
      capabilities,
      "officeSelection",
      "label:oficina",
    );
    expect(recognizer.recognize(capabilities)).toBe(PageState.PROVINCE);
  });

  it("returns AMBIGUOUS_PAGE when two states are equally supported", () => {
    let capabilities = markCapability(
      emptyCapabilities(),
      "identityFields",
      "label:NIE",
    );
    capabilities = markCapability(
      capabilities,
      "contactFields",
      "label:email",
    );
    expect(recognizer.recognize(capabilities)).toBe(
      PageState.AMBIGUOUS_PAGE,
    );
  });

  it("recognizes no-slots instead of the surrounding information page", () => {
    let capabilities = markCapability(
      emptyCapabilities(),
      "informationPage",
      "heading:información",
    );
    capabilities = markCapability(
      capabilities,
      "noSlotsBody",
      "text:no hay citas disponibles",
    );
    expect(recognizer.recognize(capabilities)).toBe(PageState.NO_SLOTS);
  });

  it("keeps an actionable CAPTCHA slot page in the interaction workflow when a stale no-slots notice is also visible", () => {
    let capabilities = markCapability(
      emptyCapabilities(),
      "slotList",
      "control:slot-control",
    );
    capabilities = markCapability(
      capabilities,
      "interactionGate",
      "text:interaction-gate",
    );
    capabilities = markCapability(
      capabilities,
      "noSlotsBody",
      "text:no-slots",
    );

    expect(recognizer.recognize(capabilities)).toBe(
      PageState.INTERACTION_GATE,
    );
  });

  it("recognizes a receipt page separately from confirmation", () => {
    let capabilities = markCapability(
      emptyCapabilities(),
      "successNumber",
      "text:localizador",
    );
    capabilities = markCapability(
      capabilities,
      "receiptEntry",
      "button:imprimir justificante",
    );
    expect(recognizer.recognize(capabilities)).toBe(PageState.RECEIPT);
  });

  it("recognizes a rejected-request page as BLOCKED", () => {
    const capabilities = markCapability(
      emptyCapabilities(),
      "blockedPage",
      "text:request-rejected",
    );
    expect(recognizer.recognize(capabilities)).toBe(PageState.BLOCKED);
  });

  it("maps a rate-limit page to the blocked terminal state", () => {
    const capabilities = markCapability(
      emptyCapabilities(),
      "rateLimitedPage",
      "text:rate-limited",
    );
    expect(recognizer.recognize(capabilities)).toBe(PageState.BLOCKED);
  });
});
