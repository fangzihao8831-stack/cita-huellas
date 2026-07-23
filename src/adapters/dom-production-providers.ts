import type { Page } from "playwright";

import {
  ConfirmationExtractor,
  ReviewSummaryExtractor,
  type ConfirmationExtractionMetadata,
} from "../extraction/index.js";
import type {
  CommitConfirmationInput,
  ConfirmedCommitProof,
  DurableConfirmation,
  ReviewSummaryObservation,
} from "../orchestration/index.js";
import type { BookingCase } from "../domain/index.js";

export interface ReviewSummaryDomExtractor {
  extract(page: Page): Promise<ReviewSummaryObservation>;
}

export function createDomReviewSummaryProvider(
  extractor: ReviewSummaryDomExtractor = new ReviewSummaryExtractor(),
): (page: Page, bookingCase: BookingCase) => Promise<ReviewSummaryObservation> {
  return async (page, _bookingCase) => extractor.extract(page);
}

interface ConfirmationDomExtractor {
  extract(
    page: Page,
    metadata: ConfirmationExtractionMetadata,
  ): Promise<DurableConfirmation>;
}

export interface DomConfirmationProviderOptions {
  readonly extractor?: ConfirmationDomExtractor;
  readonly metadata: (
    observedPage: Page,
  ) => ConfirmationExtractionMetadata | Promise<ConfirmationExtractionMetadata>;
  readonly proof: (input: {
    readonly confirmation: DurableConfirmation;
    readonly observedPage: Page;
  }) => ConfirmedCommitProof | Promise<ConfirmedCommitProof>;
}

/**
 * Builds submit evidence from the currently rendered confirmation DOM. The
 * BookingCase argument is intentionally ignored so missing observations can
 * never be backfilled from requested input.
 */
export function createDomConfirmationProvider(
  options: DomConfirmationProviderOptions,
): (page: Page, bookingCase: BookingCase) => Promise<CommitConfirmationInput> {
  const extractor = options.extractor ?? new ConfirmationExtractor();
  return async (page, _bookingCase) => {
    const metadata = await options.metadata(page);
    const confirmation = await extractor.extract(page, metadata);
    const proof = await options.proof({ confirmation, observedPage: page });
    return { confirmation, proof };
  };
}
