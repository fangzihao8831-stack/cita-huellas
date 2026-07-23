import type { Page } from "playwright";

import { appointmentApplicantHash } from "../booking/index.js";
import type { ReviewSummaryObservation } from "../orchestration/index.js";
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
    const documentType = requiredField(record, "documentType");
    const documentNumber = requiredField(record, "documentNumber");
    return {
      applicantHash: appointmentApplicantHash({ documentType, documentNumber }),
      procedure: requiredField(record, "procedure"),
      office: requiredField(record, "office"),
      date: normalizedDate(requiredField(record, "date")),
      time: normalizedTime(requiredField(record, "time")),
    };
  }
}
