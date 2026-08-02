import type { Page } from "playwright";

import { appointmentApplicantHash } from "../booking/baseline-guard.js";
import type { ReviewSummaryObservation } from "../orchestration/types.js";
import {
  collectDomRecords,
  hasKnownFields,
  normalizedDate,
  normalizedTime,
  requiredField,
} from "./dom-records.js";
import { DomExtractionError } from "./types.js";

export class ReviewSummaryExtractor {
  public async extract(page: Page): Promise<ReviewSummaryObservation> {
    const collection = await collectDomRecords(page, "[data-review-summary]");
    if (collection.records.length !== 1) throw new DomExtractionError("AMBIGUOUS_RECORD");
    const record = collection.records[0]!;
    if (!hasKnownFields(record)) throw new DomExtractionError("MISSING_RECORD");
    const documentNumber = reviewDocumentNumber(
      requiredField(record, "documentNumber"),
    );
    const documentType = reviewDocumentType(record, documentNumber);
    return {
      applicantHash: appointmentApplicantHash({ documentType, documentNumber }),
      procedure: requiredField(record, "procedure"),
      office: requiredField(record, "office"),
      date: normalizedDate(requiredField(record, "date")),
      time: normalizedTime(requiredField(record, "time")),
    };
  }
}

function reviewDocumentNumber(value: string): string {
  const candidate = value.split(/\s+-\s+/).at(-1)?.trim() ?? value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9-]{3,31}$/.test(candidate)
    ? candidate
    : value.trim();
}

function reviewDocumentType(
  record: Parameters<typeof requiredField>[0],
  documentNumber: string,
): string {
  try {
    return requiredField(record, "documentType");
  } catch (error) {
    if (!(error instanceof DomExtractionError) || error.code !== "MISSING_FIELD") {
      throw error;
    }
  }
  if (/^[XYZ]\d{7}[A-Z]$/i.test(documentNumber)) return "NIE";
  if (/^\d{8}[A-Z]$/i.test(documentNumber)) return "DNI";
  throw new DomExtractionError("MISSING_FIELD", "documentType");
}
