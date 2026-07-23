export type ExtractedField =
  | "locator"
  | "documentType"
  | "documentNumber"
  | "procedure"
  | "office"
  | "date"
  | "time"
  | "status";

export type DomExtractionErrorCode =
  | "MISSING_RECORD"
  | "AMBIGUOUS_RECORD"
  | "MISSING_FIELD"
  | "AMBIGUOUS_FIELD"
  | "INVALID_FIELD"
  | "UNCONFIRMED_RECORD"
  | "INVALID_METADATA";

export class DomExtractionError extends Error {
  public constructor(
    public readonly code: DomExtractionErrorCode,
    public readonly field?: ExtractedField,
  ) {
    super(field === undefined ? code : `${code}:${field}`);
    this.name = "DomExtractionError";
  }
}

export interface ConfirmationExtractionMetadata {
  readonly source: import("../domain/index.js").ConfirmationSource;
  readonly confirmedAt: string;
}
