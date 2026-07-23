import type { Page } from "playwright";

import {
  ExistingAppointmentExtractor,
} from "../extraction/index.js";
import type { AppointmentCandidate } from "../booking/index.js";
import type {
  AuthoritativeLookupResult,
  ProductionRunCoordinatorDependencies,
} from "./production-runner.js";

export interface ExistingAppointmentDomExtractor {
  extract(page: Page): Promise<AppointmentCandidate[]>;
}

export interface DomAuthoritativeLookupOptions {
  readonly extractor?: ExistingAppointmentDomExtractor;
  readonly clock?: () => Date;
}

/** Uses the exact page owned by the current run's BrowserContext. */
export function createDomAuthoritativeLookup(
  options: DomAuthoritativeLookupOptions = {},
): ProductionRunCoordinatorDependencies["authoritativeLookup"] {
  const extractor = options.extractor ?? new ExistingAppointmentExtractor();
  const clock = options.clock ?? (() => new Date());
  return async (input): Promise<AuthoritativeLookupResult> => {
    const observedAt = clock();
    if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime())) {
      throw new TypeError("authoritative lookup clock returned an invalid Date");
    }
    const page = await input.session.page();
    return {
      checkedAt: observedAt.toISOString(),
      candidates: await extractor.extract(page),
    };
  };
}
