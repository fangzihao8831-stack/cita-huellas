import type { Page } from "playwright";

import { ConfirmationSource } from "../domain/index.js";
import type { DurableConfirmation } from "../orchestration/types.js";
import { normalizeText } from "../recognition/normalize.js";
import {
  collectDomRecords,
  hasKnownFields,
  normalizedDate,
  normalizedTime,
  requiredField,
} from "./dom-records.js";
import {
  DomExtractionError,
  type ConfirmationExtractionMetadata,
} from "./types.js";

const CONFIRMATION_SOURCES = new Set<string>(Object.values(ConfirmationSource));

export class ConfirmationExtractor {
  public async extract(
    page: Page,
    metadata: ConfirmationExtractionMetadata,
  ): Promise<DurableConfirmation> {
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      !CONFIRMATION_SOURCES.has(metadata.source) ||
      typeof metadata.confirmedAt !== "string"
    ) {
      throw new DomExtractionError("INVALID_METADATA");
    }
    const timestamp = new Date(metadata.confirmedAt);
    if (
      Number.isNaN(timestamp.getTime()) ||
      timestamp.toISOString() !== metadata.confirmedAt
    ) throw new DomExtractionError("INVALID_METADATA");

    const collection = await collectDomRecords(page, "[data-confirmation-record]");
    if (collection.records.length !== 1) throw new DomExtractionError("AMBIGUOUS_RECORD");
    const record = collection.records[0]!;
    if (!hasKnownFields(record)) throw new DomExtractionError("MISSING_RECORD");
    const status = normalizeText(requiredField(record, "status"));
    if (!/^(?:confirmada|confirmado|cita confirmada|cita confirmado)$/.test(status)) {
      throw new DomExtractionError("UNCONFIRMED_RECORD", "status");
    }
    return {
      locator: requiredField(record, "locator"),
      procedure: requiredField(record, "procedure"),
      office: requiredField(record, "office"),
      date: normalizedDate(requiredField(record, "date")),
      time: normalizedTime(requiredField(record, "time")),
      source: metadata.source,
      confirmedAt: metadata.confirmedAt,
    };
  }
}
