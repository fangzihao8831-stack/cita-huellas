import type { Page } from "playwright";

import type { AppointmentCandidate } from "../booking/index.js";
import { normalizeText } from "../recognition/normalize.js";
import {
  collectDomRecords,
  hasKnownFields,
  normalizedDate,
  normalizedTime,
  requiredField,
} from "./dom-records.js";
import { DomExtractionError } from "./types.js";

export class ExistingAppointmentExtractor {
  public async extract(page: Page): Promise<AppointmentCandidate[]> {
    const collection = await collectDomRecords(page, "[data-appointment-record]");
    if (
      collection.source === "root" &&
      collection.records.every((record) => !hasKnownFields(record))
    ) return [];

    const candidates = collection.records.map((record): AppointmentCandidate => ({
      locator: requiredField(record, "locator"),
      documentType: requiredField(record, "documentType"),
      documentNumber: requiredField(record, "documentNumber"),
      procedure: requiredField(record, "procedure"),
      office: requiredField(record, "office"),
      date: normalizedDate(requiredField(record, "date")),
      time: normalizedTime(requiredField(record, "time")),
    }));
    const locators = new Set<string>();
    for (const candidate of candidates) {
      const key = normalizeText(candidate.locator);
      if (locators.has(key)) throw new DomExtractionError("AMBIGUOUS_RECORD", "locator");
      locators.add(key);
    }
    return candidates;
  }
}
