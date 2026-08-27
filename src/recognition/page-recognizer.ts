import { PageState } from "../domain/index.js";
import {
  hasCapability,
  type PageCapabilities,
} from "./capabilities.js";

type StateRule = {
  readonly state: PageState;
  readonly matches: (capabilities: PageCapabilities) => boolean;
};

const RULES: readonly StateRule[] = [
  {
    state: PageState.NO_SLOTS,
    matches: (c) => hasCapability(c, "noSlotsBody"),
  },
  {
    state: PageState.INTERACTION_GATE,
    matches: (c) => hasCapability(c, "interactionGate"),
  },
  {
    state: PageState.RECEIPT,
    matches: (c) => hasCapability(c, "receiptEntry"),
  },
  {
    state: PageState.CONFIRMED,
    matches: (c) =>
      hasCapability(c, "successNumber") && !hasCapability(c, "receiptEntry"),
  },
  {
    state: PageState.REVIEW,
    matches: (c) => hasCapability(c, "reviewSummary"),
  },
  { state: PageState.SLOT, matches: (c) => hasCapability(c, "slotList") },
  {
    state: PageState.CONTACT,
    matches: (c) => hasCapability(c, "contactFields"),
  },
  {
    state: PageState.OFFICE,
    matches: (c) =>
      hasCapability(c, "upstreamOfficeCondition") ||
      hasCapability(c, "officeSelection"),
  },
  {
    state: PageState.OPTIONS,
    matches: (c) => hasCapability(c, "actionMenu"),
  },
  {
    state: PageState.IDENTITY,
    matches: (c) => hasCapability(c, "identityFields"),
  },
  {
    state: PageState.ACCESS_BRANCH,
    matches: (c) => hasCapability(c, "accessMethod"),
  },
  {
    state: PageState.INFORMATION,
    matches: (c) =>
      hasCapability(c, "informationPage") &&
      !hasCapability(c, "noSlotsBody"),
  },
  {
    state: PageState.PROCEDURE,
    matches: (c) =>
      hasCapability(c, "procedureGroup") || hasCapability(c, "subProcedure"),
  },
  {
    state: PageState.PROVINCE,
    matches: (c) => hasCapability(c, "provinceSelection"),
  },
];

export class PageRecognizer {
  recognize(capabilities: PageCapabilities): PageState {
    if (
      hasCapability(capabilities, "rateLimitedPage") ||
      hasCapability(capabilities, "blockedPage")
    ) {
      return PageState.BLOCKED;
    }
    if (hasCapability(capabilities, "errorPage")) {
      return PageState.UNKNOWN_PAGE;
    }

    if (
      hasCapability(capabilities, "interactionGate") &&
      hasCapability(capabilities, "slotList")
    ) {
      return PageState.INTERACTION_GATE;
    }

    const decisive = [
      hasCapability(capabilities, "noSlotsBody") ? PageState.NO_SLOTS : null,
      hasCapability(capabilities, "interactionGate")
        ? PageState.INTERACTION_GATE
        : null,
      hasCapability(capabilities, "receiptEntry") ? PageState.RECEIPT : null,
    ].filter((state): state is PageState => state !== null);
    if (decisive.length === 1) return decisive[0]!;
    if (decisive.length > 1) return PageState.AMBIGUOUS_PAGE;

    if (
      hasCapability(capabilities, "provinceSelection") &&
      (hasCapability(capabilities, "procedureGroup") ||
        hasCapability(capabilities, "subProcedure"))
    ) {
      return PageState.PROVINCE;
    }

    if (
      hasCapability(capabilities, "accessMethod") &&
      hasCapability(capabilities, "informationPage") &&
      !hasCapability(capabilities, "identityFields")
    ) {
      return PageState.ACCESS_BRANCH;
    }

    if (
      (hasCapability(capabilities, "procedureGroup") ||
        hasCapability(capabilities, "subProcedure")) &&
      !hasCapability(capabilities, "provinceSelection") &&
      !hasCapability(capabilities, "identityFields") &&
      !hasCapability(capabilities, "contactFields") &&
      !hasCapability(capabilities, "slotList") &&
      !hasCapability(capabilities, "reviewSummary")
    ) {
      return PageState.PROCEDURE;
    }

    const matches = RULES.filter(
      (rule) =>
        ![
          PageState.NO_SLOTS,
          PageState.INTERACTION_GATE,
          PageState.RECEIPT,
        ].includes(rule.state) && rule.matches(capabilities),
    );
    if (matches.length === 0) return PageState.UNKNOWN_PAGE;
    if (matches.length > 1) return PageState.AMBIGUOUS_PAGE;
    return matches[0]!.state;
  }
}
